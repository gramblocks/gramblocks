import assert from "node:assert/strict";
import { register } from "node:module";
import { beforeEach, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";
import {
  advanceWatermark,
  claimUpdate,
  completeUpdate,
  getUpdateStatus,
  getWatermark,
  guardUpdate,
  releaseUpdate,
  renewUpdateLease,
} from "../registry/update-dedup-guard/files/tgcloud/lib/gramblocks/update-dedup-guard.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const UPDATE_DEDUP_DDL = `
CREATE TABLE gb_update_dedup (
  scope TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  update_type TEXT,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fence INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, update_id)
);
CREATE INDEX idx_gb_update_dedup_prune ON gb_update_dedup (scope, status, update_id);

CREATE TABLE gb_update_dedup_watermarks (
  scope TEXT PRIMARY KEY NOT NULL,
  watermark_update_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(UPDATE_DEDUP_DDL);
});

describe("update-dedup-guard schema", () => {
  it("exports gb_ tables via sdk/db without foreign keys", async () => {
    const mod = await import(
      "../registry/update-dedup-guard/files/tgcloud/lib/gramblocks/update-dedup-guard-schema.js"
    );
    assert.ok(mod.gbUpdateDedup);
    assert.equal(mod.gbUpdateDedup.__table, "gb_update_dedup");
    assert.ok(mod.gbUpdateDedupWatermarks);
    assert.equal(mod.gbUpdateDedupWatermarks.__table, "gb_update_dedup_watermarks");
  });
});

describe("update-dedup-guard deduplication and concurrency", () => {
  it("prevents concurrent work for a repeated update_id and rejects post-completion replays", async () => {
    const first = await claimUpdate({
      db,
      update: { update_id: 1001, message: { message_id: 1, text: "hi" } },
      owner: "worker-a",
      leaseMs: 5_000,
      now: 1_000,
    });
    assert.equal(first.outcome, "acquired");
    assert.equal(first.claimed, true);
    assert.equal(first.recovered, false);
    assert.equal(first.updateType, "message");
    assert.equal(first.fence, 1);
    assert.equal(first.leaseExpiresAt, 6_000);

    let duplicateHandlerCalls = 0;
    const repeatedWhileActive = await guardUpdate({
      db,
      update: { update_id: 1001, message: { message_id: 1, text: "hi" } },
      owner: "worker-b",
      leaseMs: 5_000,
      now: 2_000,
      handler: async () => {
        duplicateHandlerCalls += 1;
        return "should-not-run";
      },
    });
    assert.equal(repeatedWhileActive.executed, false);
    assert.equal(repeatedWhileActive.outcome, "in_flight");
    assert.equal(repeatedWhileActive.owner, "worker-a");
    assert.equal(duplicateHandlerCalls, 0);

    const completed = await completeUpdate({
      db,
      updateId: 1001,
      owner: "worker-a",
      fence: first.fence,
      now: 2_500,
    });
    assert.equal(completed.outcome, "completed");
    assert.equal(completed.completed, true);

    const replayAfterDone = await guardUpdate({
      db,
      updateId: 1001,
      owner: "worker-c",
      leaseMs: 5_000,
      now: 3_000,
      handler: async () => {
        duplicateHandlerCalls += 1;
        return "should-not-run";
      },
    });
    assert.equal(replayAfterDone.executed, false);
    assert.equal(replayAfterDone.outcome, "duplicate");
    assert.equal(replayAfterDone.reason, "already_processed");
    assert.equal(duplicateHandlerCalls, 0);
  });

  it("produces exactly one winner per update_id under concurrent claims and guardUpdate calls", async () => {
    let executions = 0;
    const contenders = Array.from({ length: 12 }, (_, idx) =>
      guardUpdate({
        db,
        update: { update_id: 2002, callback_query: { id: "cb1", data: "ok" } },
        owner: `worker-${idx}`,
        leaseMs: 10_000,
        now: 5_000,
        handler: async (claim) => {
          executions += 1;
          return { winner: claim.owner, fence: claim.fence };
        },
      }),
    );

    const results = await Promise.all(contenders);
    const winners = results.filter((r) => r.executed);
    const nonWinners = results.filter((r) => !r.executed);

    assert.equal(winners.length, 1);
    assert.equal(nonWinners.length, 11);
    assert.equal(executions, 1);
    assert.equal(winners[0].completed, true);
    assert.equal(winners[0].fence, 1);
    assert.ok(
      nonWinners.every((r) => r.outcome === "in_flight" || r.outcome === "duplicate"),
    );

    // Concurrent completeUpdate calls on a claimed row also yield one completion.
    const claimed = await claimUpdate({
      db,
      updateId: 2003,
      owner: "w1",
      leaseMs: 10_000,
      now: 6_000,
    });
    assert.equal(claimed.outcome, "acquired");
    const completions = await Promise.all([
      completeUpdate({ db, updateId: 2003, owner: "w1", fence: claimed.fence, now: 6_100 }),
      completeUpdate({ db, updateId: 2003, owner: "w1", fence: claimed.fence, now: 6_100 }),
      completeUpdate({ db, updateId: 2003, owner: "w2", fence: claimed.fence, now: 6_100 }),
    ]);
    assert.equal(completions.filter((c) => c.completed).length, 1);
  });
});

describe("update-dedup-guard interrupted claim recovery", () => {
  it("recovers an expired claim with one winner and fences out the stale owner", async () => {
    const initial = await claimUpdate({
      db,
      updateId: 3001,
      owner: "crashed-worker",
      leaseMs: 1_000,
      now: 10_000,
    });
    assert.equal(initial.outcome, "acquired");
    assert.equal(initial.fence, 1);

    // Before expiry: still active, cannot be reclaimed.
    const tooEarly = await claimUpdate({
      db,
      updateId: 3001,
      owner: "recovery-a",
      leaseMs: 1_000,
      now: 10_999,
    });
    assert.equal(tooEarly.outcome, "in_flight");

    // Stale owner arriving at expiry (even before another worker reclaims) is rejected.
    const staleBeforeReclaim = await completeUpdate({
      db,
      updateId: 3001,
      owner: "crashed-worker",
      fence: 1,
      now: 11_000,
    });
    assert.deepEqual(staleBeforeReclaim, {
      outcome: "rejected",
      completed: false,
      reason: "lease_expired",
      scope: "default",
      updateId: 3001,
    });

    // At expiry: concurrent recovery attempts yield exactly one winner with fence 2.
    const recoveryRace = await Promise.all(
      ["recovery-a", "recovery-b", "recovery-c"].map((owner) =>
        claimUpdate({
          db,
          updateId: 3001,
          owner,
          leaseMs: 5_000,
          now: 11_000,
        }),
      ),
    );
    const recoveryWinners = recoveryRace.filter((r) => r.outcome === "acquired");
    assert.equal(recoveryWinners.length, 1);
    const winner = recoveryWinners[0];
    assert.equal(winner.recovered, true);
    assert.equal(winner.fence, 2);

    // Stale owner (or same owner string with old fence 1) cannot complete or release.
    const staleComplete = await completeUpdate({
      db,
      updateId: 3001,
      owner: "crashed-worker",
      fence: 1,
      now: 11_100,
    });
    assert.equal(staleComplete.outcome, "rejected");
    const staleFenceSameOwner = await completeUpdate({
      db,
      updateId: 3001,
      owner: winner.owner,
      fence: 1,
      now: 11_100,
    });
    assert.equal(staleFenceSameOwner.outcome, "rejected");
    const staleRelease = await releaseUpdate({
      db,
      updateId: 3001,
      owner: winner.owner,
      fence: 1,
      now: 11_100,
    });
    assert.equal(staleRelease.released, false);

    // Winner completes cleanly.
    const done = await completeUpdate({
      db,
      updateId: 3001,
      owner: winner.owner,
      fence: winner.fence,
      now: 11_200,
    });
    assert.equal(done.outcome, "completed");
    assert.equal(done.fence, 2);
  });

  it("recovers immediately after explicit release or guardUpdate handler error", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        guardUpdate({
          db,
          updateId: 3002,
          owner: "flaky-1",
          leaseMs: 30_000,
          now: 1_000,
          handler: async () => {
            attempts += 1;
            throw new Error("transient downstream error");
          },
        }),
      /transient downstream error/,
    );
    assert.equal(attempts, 1);

    const statusAfterRelease = await getUpdateStatus({ db, updateId: 3002 });
    assert.equal(statusAfterRelease.state, "released");

    // Immediate redelivery at now=1_001 recovers without waiting 30_000ms.
    const recovered = await guardUpdate({
      db,
      updateId: 3002,
      owner: "retry-2",
      leaseMs: 30_000,
      now: 1_001,
      handler: async (claim) => {
        attempts += 1;
        return { recovered: claim.recovered, fence: claim.fence };
      },
    });
    assert.equal(recovered.executed, true);
    assert.equal(recovered.completed, true);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.fence, 2);
    assert.deepEqual(recovered.result, { recovered: true, fence: 2 });
    assert.equal(attempts, 2);
  });

  it("supports releaseOnError: false for simulated crash and lease renewal for long work", async () => {
    await assert.rejects(
      () =>
        guardUpdate({
          db,
          updateId: 3003,
          owner: "crashed",
          leaseMs: 500,
          now: 100,
          releaseOnError: false,
          handler: async () => {
            throw new Error("process killed");
          },
        }),
      /process killed/,
    );

    const blocked = await claimUpdate({
      db,
      updateId: 3003,
      owner: "next",
      leaseMs: 500,
      now: 400,
    });
    assert.equal(blocked.outcome, "in_flight");

    const reclaimed = await claimUpdate({
      db,
      updateId: 3003,
      owner: "next",
      leaseMs: 500,
      now: 600,
    });
    assert.equal(reclaimed.outcome, "acquired");
    assert.equal(reclaimed.recovered, true);
    assert.equal(reclaimed.fence, 2);

    const renewed = await renewUpdateLease({
      db,
      updateId: 3003,
      owner: "next",
      fence: 2,
      leaseMs: 1_000,
      now: 900,
    });
    assert.deepEqual(renewed, {
      renewed: true,
      scope: "default",
      updateId: 3003,
      fence: 2,
      leaseExpiresAt: 1_900,
    });

    // Still protected at 1_500 because lease was renewed to 1_900.
    const stillActive = await claimUpdate({
      db,
      updateId: 3003,
      owner: "intruder",
      leaseMs: 500,
      now: 1_500,
    });
    assert.equal(stillActive.outcome, "in_flight");

    const done = await completeUpdate({
      db,
      updateId: 3003,
      owner: "next",
      fence: 2,
      now: 1_600,
    });
    assert.equal(done.completed, true);
  });
});

describe("update-dedup-guard out-of-order updates and watermarks", () => {
  it("accepts distinct out-of-order updates while still blocking replays", async () => {
    const handled = [];
    for (const id of [505, 501, 503, 502, 504]) {
      const res = await guardUpdate({
        db,
        update: { update_id: id, message: { text: `m-${id}` } },
        owner: `w-${id}`,
        now: 1_000 + id,
        handler: async (claim) => {
          handled.push(claim.updateId);
          return id;
        },
      });
      assert.equal(res.executed, true);
      assert.equal(res.completed, true);
    }
    assert.deepEqual(handled, [505, 501, 503, 502, 504]);

    // Replay of out-of-order update 501 is still rejected.
    const replay = await guardUpdate({
      db,
      updateId: 501,
      owner: "replay",
      now: 2_000,
      handler: async () => {
        handled.push(999);
      },
    });
    assert.equal(replay.executed, false);
    assert.equal(replay.outcome, "duplicate");
    assert.deepEqual(handled, [505, 501, 503, 502, 504]);
  });

  it("ensures an older watermark does not lower the floor or revive duplicate deliveries", async () => {
    for (const id of [100, 101, 102, 105]) {
      const res = await guardUpdate({
        db,
        updateId: id,
        owner: `w-${id}`,
        now: 1_000,
        handler: async () => id,
      });
      assert.equal(res.completed, true);
    }

    // Advance watermark to 102: prunes 100, 101, 102 while leaving 105 intact.
    const wm1 = await advanceWatermark({ db, watermark: 102, now: 2_000 });
    assert.deepEqual(wm1, {
      advanced: true,
      scope: "default",
      watermark: 102,
      pruned: 3,
    });
    assert.equal((await getUpdateStatus({ db, updateId: 100 })).state, "retired");
    assert.equal((await getUpdateStatus({ db, updateId: 105 })).state, "done");

    // Attempt to regress watermark with an older value (80 < 102): ignored.
    const wmOlder = await advanceWatermark({ db, watermark: 80, now: 2_100 });
    assert.deepEqual(wmOlder, {
      advanced: false,
      scope: "default",
      watermark: 102,
      pruned: 0,
    });
    assert.equal((await getWatermark({ db })).watermark, 102);

    // Duplicate delivery of pruned update 100 (and 101, 102) is NOT revived.
    for (const dupId of [99, 100, 101, 102]) {
      let ran = false;
      const res = await guardUpdate({
        db,
        updateId: dupId,
        owner: "dup",
        now: 2_200,
        handler: async () => {
          ran = true;
        },
      });
      assert.equal(ran, false);
      assert.equal(res.executed, false);
      assert.equal(res.outcome, "duplicate");
      assert.equal(res.reason, "below_watermark");
    }

    // Duplicate delivery of 105 (above watermark 102) is ALSO not revived because its row stays 'done'.
    const dup105 = await claimUpdate({ db, updateId: 105, owner: "dup", now: 2_200 });
    assert.equal(dup105.outcome, "duplicate");
    assert.equal(dup105.reason, "already_processed");

    // Distinct out-of-order update 104 (> 102, arrived after 105) still reaches its handler.
    let ran104 = false;
    const res104 = await guardUpdate({
      db,
      updateId: 104,
      owner: "w-104",
      now: 2_300,
      handler: async () => {
        ran104 = true;
      },
    });
    assert.equal(ran104, true);
    assert.equal(res104.executed, true);
    assert.equal(res104.completed, true);
  });

  it("keeps watermark monotonic under concurrent updates and preserves interrupted claims for recovery", async () => {
    // Update 110 is claimed and interrupted (not done).
    const claim110 = await claimUpdate({
      db,
      updateId: 110,
      owner: "crashed",
      leaseMs: 1_000,
      now: 1_000,
    });
    assert.equal(claim110.outcome, "acquired");

    // Update 112 completes.
    await guardUpdate({ db, updateId: 112, owner: "ok", now: 1_100, handler: async () => {} });

    // Concurrent watermark advances including older values always converge to the highest watermark (120).
    await Promise.all([
      advanceWatermark({ db, watermark: 120, now: 1_200 }),
      advanceWatermark({ db, watermark: 90, now: 1_200 }),
      advanceWatermark({ db, watermark: 115, now: 1_200 }),
    ]);
    assert.equal((await getWatermark({ db })).watermark, 120);

    // 112 ('done') was pruned and cannot be revived.
    const dup112 = await claimUpdate({ db, updateId: 112, owner: "dup", now: 2_500 });
    assert.equal(dup112.outcome, "duplicate");

    // 110 was 'claimed' (never 'done'), so it stayed recoverable and recovers after lease expiry.
    const recover110 = await guardUpdate({
      db,
      updateId: 110,
      owner: "recoverer",
      leaseMs: 5_000,
      now: 2_500,
      handler: async (claim) => ({ recovered: claim.recovered, fence: claim.fence }),
    });
    assert.equal(recover110.executed, true);
    assert.equal(recover110.completed, true);
    assert.equal(recover110.recovered, true);
    assert.equal(recover110.fence, 2);

    // Once 110 is done, re-running advanceWatermark(120) prunes it and blocks future replays.
    const cleanup = await advanceWatermark({ db, watermark: 120, now: 2_600 });
    assert.equal(cleanup.advanced, false);
    assert.equal(cleanup.pruned, 1);
    const dup110 = await claimUpdate({ db, updateId: 110, owner: "dup", now: 2_700 });
    assert.equal(dup110.outcome, "duplicate");
    assert.equal(dup110.reason, "below_watermark");
  });

  it("isolates scopes and validates inputs", async () => {
    const a = await claimUpdate({ db, scope: "bot-a", updateId: 1, owner: "w", now: 100 });
    const b = await claimUpdate({ db, scope: "bot-b", updateId: 1, owner: "w", now: 100 });
    assert.equal(a.outcome, "acquired");
    assert.equal(b.outcome, "acquired");

    await assert.rejects(() => claimUpdate({ db, updateId: -1, owner: "w" }), /non-negative/);
    await assert.rejects(
      () => claimUpdate({ db, updateId: 1, update: { update_id: 2 }, owner: "w" }),
      /does not match/,
    );
    await assert.rejects(() => claimUpdate({ db, updateId: 1, owner: "" }), /owner/);
    await assert.rejects(
      () => claimUpdate({ db, updateId: 1, owner: "w", leaseMs: 0 }),
      /leaseMs/,
    );
    await assert.rejects(
      () => guardUpdate({ db, updateId: 1, handler: null }),
      /handler/,
    );
  });
});
