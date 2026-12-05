import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { after, beforeEach, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const registry = join(root, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const assembledRoot = mkdtempSync(join(tmpdir(), "gb-outbox-dlq-"));
const libDir = join(assembledRoot, "lib");
mkdirSync(libDir, { recursive: true });
for (const [blockId, fileName] of [
  ["outbox-lease", "outbox-lease.js"],
  ["outbox-lease", "outbox-lease-schema.js"],
  ["outbox-dlq", "outbox-dlq.js"],
  ["outbox-dlq", "outbox-dlq-schema.js"],
]) {
  copyFileSync(
    join(registry, blockId, "files", "tgcloud", "lib", "gramblocks", fileName),
    join(libDir, fileName),
  );
}

after(() => {
  rmSync(assembledRoot, { recursive: true, force: true });
});

const {
  enqueueOutbox,
  claimOutbox,
  completeOutbox,
} = await import(pathToFileURL(join(libDir, "outbox-lease.js")).href);
const {
  claimOutboxWithDlq,
  failOrQuarantineOutbox,
  quarantineOutbox,
  sweepOutboxDlq,
  requeueOutboxDlq,
  discardOutboxDlq,
  listOutboxDlq,
  getOutboxDlq,
} = await import(pathToFileURL(join(libDir, "outbox-dlq.js")).href);
const { gbOutboxDlq } = await import(pathToFileURL(join(libDir, "outbox-dlq-schema.js")).href);

const OUTBOX_AND_DLQ_DDL = `
CREATE TABLE gb_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fence INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_outbox_claim ON gb_outbox (status, available_at, id);

CREATE TABLE gb_outbox_dlq (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id INTEGER NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  fence INTEGER NOT NULL,
  reason TEXT NOT NULL,
  last_error TEXT,
  quarantined_by TEXT,
  quarantined_at INTEGER NOT NULL,
  requeued_at INTEGER,
  requeued_by TEXT,
  discarded_at INTEGER,
  discarded_by TEXT,
  outbox_created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_outbox_dlq_outbox_fence ON gb_outbox_dlq (outbox_id, fence);
CREATE INDEX idx_gb_outbox_dlq_status ON gb_outbox_dlq (status, topic, quarantined_at, id);
CREATE INDEX idx_gb_outbox_dlq_outbox_id ON gb_outbox_dlq (outbox_id, id);
`;

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(OUTBOX_AND_DLQ_DDL);
});

describe("outbox-dlq schema", () => {
  it("loads via sdk/db without foreign keys and exports gb_outbox_dlq", async () => {
    assert.ok(gbOutboxDlq);
    assert.equal(gbOutboxDlq.__table, "gb_outbox_dlq");
  });
});

describe("outbox-dlq quarantine logic", () => {
  it("retries under cap then quarantines once attempts reach maxAttempts", async () => {
    const enqueued = await enqueueOutbox({
      db,
      topic: "notify",
      payload: { chatId: 101, text: "hello" },
      now: 100,
    });

    // Attempt 1 fails -> requeued to pending.
    const a1 = await claimOutboxWithDlq({
      db,
      owner: "w1",
      leaseMs: 1000,
      maxAttempts: 3,
      topic: "notify",
      now: 100,
    });
    assert.equal(a1.id, enqueued.id);
    assert.equal(a1.attempts, 1);

    const f1 = await failOrQuarantineOutbox({
      db,
      id: a1.id,
      owner: "w1",
      fence: a1.fence,
      maxAttempts: 3,
      error: new Error("502 bad gateway"),
      availableAt: 200,
      now: 110,
    });
    assert.equal(f1.outcome, "requeued");
    assert.equal(f1.requeued, true);
    assert.equal(f1.quarantined, false);
    assert.equal((await listOutboxDlq({ db })).length, 0);

    // Attempt 2 fails -> still under cap (2 < 3).
    const a2 = await claimOutboxWithDlq({
      db,
      owner: "w1",
      leaseMs: 1000,
      maxAttempts: 3,
      topic: "notify",
      now: 200,
    });
    assert.equal(a2.attempts, 2);
    const f2 = await failOrQuarantineOutbox({
      db,
      id: a2.id,
      owner: "w1",
      fence: a2.fence,
      maxAttempts: 3,
      error: "timeout",
      availableAt: 300,
      now: 210,
    });
    assert.equal(f2.outcome, "requeued");
    assert.equal((await listOutboxDlq({ db })).length, 0);

    // Attempt 3 fails -> reaches cap (3 >= 3) -> quarantined.
    const a3 = await claimOutboxWithDlq({
      db,
      owner: "w2",
      leaseMs: 1000,
      maxAttempts: 3,
      topic: "notify",
      now: 300,
    });
    assert.equal(a3.attempts, 3);
    const f3 = await failOrQuarantineOutbox({
      db,
      id: a3.id,
      owner: "w2",
      fence: a3.fence,
      maxAttempts: 3,
      error: { code: 500, description: "Internal Server Error" },
      now: 310,
    });
    assert.equal(f3.outcome, "quarantined");
    assert.equal(f3.requeued, false);
    assert.equal(f3.quarantined, true);
    assert.equal(f3.outboxId, enqueued.id);
    assert.equal(f3.attempts, 3);

    // Quarantined row is never claimed by outbox-lease or outbox-dlq.
    assert.equal(await claimOutbox({ db, owner: "w3", leaseMs: 1000, topic: "notify", now: 10_000 }), null);
    assert.equal(
      await claimOutboxWithDlq({ db, owner: "w3", leaseMs: 1000, maxAttempts: 3, topic: "notify", now: 10_000 }),
      null,
    );

    const dlq = await listOutboxDlq({ db, topic: "notify" });
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].id, f3.dlqId);
    assert.equal(dlq[0].outboxId, enqueued.id);
    assert.deepEqual(dlq[0].payload, { chatId: 101, text: "hello" });
    assert.equal(dlq[0].status, "quarantined");
    assert.equal(dlq[0].attempts, 3);
    assert.equal(dlq[0].quarantinedBy, "w2");
    assert.equal(dlq[0].quarantinedAt, 310);
    assert.match(dlq[0].lastError, /Internal Server Error/);
  });

  it("supports maxRetries (0 retries = 1 attempt allowed)", async () => {
    await enqueueOutbox({ db, topic: "once", payload: { n: 1 }, now: 0 });
    const job = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 500, maxRetries: 0, topic: "once", now: 1 });
    assert.equal(job.attempts, 1);

    const res = await failOrQuarantineOutbox({
      db,
      id: job.id,
      owner: "w1",
      fence: job.fence,
      maxRetries: 0,
      error: "boom",
      now: 2,
    });
    assert.equal(res.outcome, "quarantined");
    assert.equal((await listOutboxDlq({ db, topic: "once" })).length, 1);
  });

  it("quarantines an expired lease that exhausted its retry cap instead of reclaiming a 4th attempt", async () => {
    const dead = await enqueueOutbox({ db, topic: "mail", payload: { id: "dead" }, now: 0 });
    const healthy = await enqueueOutbox({ db, topic: "mail", payload: { id: "ok" }, now: 1 });

    // Exhaust dead row up to attempt 2 and simulate worker crash on attempt 2 (maxAttempts = 2).
    const c1 = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 2, topic: "mail", now: 10 });
    assert.equal(c1.id, dead.id);
    await failOrQuarantineOutbox({ db, id: c1.id, owner: "w1", fence: c1.fence, maxAttempts: 2, availableAt: 20, now: 15 });

    const c2 = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 2, topic: "mail", now: 20 });
    assert.equal(c2.id, dead.id);
    assert.equal(c2.attempts, 2);
    // Worker w1 crashes before calling fail or complete.

    // While c2's lease is active (now = 50 < 120), sweep must NOT touch it.
    const activeSweep = await sweepOutboxDlq({ db, maxAttempts: 2, topic: "mail", now: 50 });
    assert.equal(activeSweep.quarantinedCount, 0);

    // After lease expires (now = 120), claimOutboxWithDlq quarantines `dead` and hands out `healthy`.
    const next = await claimOutboxWithDlq({ db, owner: "w2", leaseMs: 100, maxAttempts: 2, topic: "mail", now: 120 });
    assert.equal(next.id, healthy.id);
    assert.equal(next.attempts, 1);

    const dlq = await listOutboxDlq({ db, topic: "mail" });
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].outboxId, dead.id);
    assert.equal(dlq[0].attempts, 2);
  });

  it("rejects stale workers after lease reclaim on failOrQuarantineOutbox and quarantineOutbox", async () => {
    const job = await enqueueOutbox({ db, topic: "t", payload: { x: 1 }, now: 0 });
    const first = await claimOutbox({ db, owner: "w1", leaseMs: 100, topic: "t", now: 1 });
    const second = await claimOutbox({ db, owner: "w2", leaseMs: 100, topic: "t", now: 200 });
    assert.equal(second.fence, 2);

    const staleFail = await failOrQuarantineOutbox({
      db,
      id: job.id,
      owner: "w1",
      fence: first.fence,
      maxAttempts: 1,
      now: 210,
    });
    assert.equal(staleFail.outcome, "stale");
    assert.equal(staleFail.quarantined, false);

    const staleQuarantine = await quarantineOutbox({
      db,
      id: job.id,
      owner: "w1",
      fence: first.fence,
      now: 210,
    });
    assert.equal(staleQuarantine.quarantined, false);
    assert.equal((await listOutboxDlq({ db })).length, 0);

    const done = await completeOutbox({ db, id: job.id, owner: "w2", fence: second.fence });
    assert.equal(done.completed, true);
  });

  it("supports unconditional quarantineOutbox for terminal errors", async () => {
    await enqueueOutbox({ db, topic: "dm", payload: { chatId: 99 }, now: 0 });
    const job = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 500, maxAttempts: 5, topic: "dm", now: 1 });
    const q = await quarantineOutbox({
      db,
      id: job.id,
      owner: "w1",
      fence: job.fence,
      error: { code: 403, description: "Forbidden: bot was blocked by the user" },
      reason: "terminal_bot_error",
      now: 2,
    });
    assert.equal(q.quarantined, true);
    const entry = await getOutboxDlq({ db, id: q.dlqId });
    assert.equal(entry.reason, "terminal_bot_error");
    assert.equal(entry.attempts, 1);
    assert.match(entry.lastError, /403/);
  });

  it("concurrent sweeps quarantine an exhausted row exactly once and repair orphaned rows", async () => {
    const job = await enqueueOutbox({ db, topic: "race", payload: {}, now: 0 });
    await claimOutbox({ db, owner: "w1", leaseMs: 50, topic: "race", now: 1 });

    const sweeps = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        sweepOutboxDlq({ db, maxAttempts: 1, topic: "race", quarantinedBy: `sweeper-${i}`, now: 100 }),
      ),
    );
    const totalQuarantined = sweeps.reduce((sum, s) => sum + s.quarantinedCount, 0);
    assert.equal(totalQuarantined, 1);
    assert.equal((await listOutboxDlq({ db, topic: "race" })).length, 1);

    // Simulate an orphaned quarantined row in gb_outbox missing its gb_outbox_dlq entry.
    const orphan = await enqueueOutbox({ db, topic: "orphan", payload: { ok: true }, now: 0 });
    await db.run(`UPDATE gb_outbox SET status = 'quarantined', attempts = 3, fence = 4 WHERE id = :id`, {
      ":id": orphan.id,
    });
    const repaired = await sweepOutboxDlq({ db, maxAttempts: 3, topic: "orphan", now: 200 });
    assert.equal(repaired.repairedCount, 1);
    const secondRepair = await sweepOutboxDlq({ db, maxAttempts: 3, topic: "orphan", now: 201 });
    assert.equal(secondRepair.repairedCount, 0);
    const found = await getOutboxDlq({ db, outboxId: orphan.id });
    assert.equal(found.reason, "orphaned_quarantine");
    assert.equal(found.status, "quarantined");
  });
});

describe("outbox-dlq explicit requeue & operator actions", () => {
  it("never auto-requeues; explicit requeue resets attempts and honors availableAt", async () => {
    const job = await enqueueOutbox({ db, topic: "notify", payload: { msg: "retry-me" }, now: 0 });
    const c1 = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 1, topic: "notify", now: 1 });
    const q = await failOrQuarantineOutbox({
      db,
      id: c1.id,
      owner: "w1",
      fence: c1.fence,
      maxAttempts: 1,
      error: "down",
      now: 2,
    });
    assert.equal(q.quarantined, true);

    // Sweeps and claims over time do NOT auto-requeue.
    await sweepOutboxDlq({ db, maxAttempts: 1, topic: "notify", now: 10_000 });
    assert.equal(
      await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 1, topic: "notify", now: 10_000 }),
      null,
    );

    // Explicit requeue with future availableAt.
    const req = await requeueOutboxDlq({
      db,
      id: q.dlqId,
      operatorId: "ops-alice",
      availableAt: 15_000,
      now: 12_000,
    });
    assert.equal(req.requeued, true);
    assert.equal(req.dlqId, q.dlqId);
    assert.equal(req.outboxId, job.id);
    assert.equal(req.attempts, 0);
    assert.equal(req.requeuedBy, "ops-alice");
    assert.equal(req.requeuedAt, 12_000);

    // Active DLQ list is now empty; historical requeued view shows it.
    assert.equal((await listOutboxDlq({ db, status: "quarantined" })).length, 0);
    const history = await listOutboxDlq({ db, status: "requeued" });
    assert.equal(history.length, 1);
    assert.equal(history[0].requeuedBy, "ops-alice");

    // Not claimable before availableAt.
    assert.equal(
      await claimOutboxWithDlq({ db, owner: "w2", leaseMs: 100, maxAttempts: 1, topic: "notify", now: 14_999 }),
      null,
    );

    // Claimable at availableAt with fresh attempts = 1.
    const reclaimed = await claimOutboxWithDlq({
      db,
      owner: "w2",
      leaseMs: 100,
      maxAttempts: 1,
      topic: "notify",
      now: 15_000,
    });
    assert.equal(reclaimed.id, job.id);
    assert.equal(reclaimed.attempts, 1);
    assert.deepEqual(reclaimed.payload, { msg: "retry-me" });
    const done = await completeOutbox({ db, id: reclaimed.id, owner: "w2", fence: reclaimed.fence });
    assert.equal(done.completed, true);
  });

  it("enforces single-winner concurrent requeue and rejects replay", async () => {
    await enqueueOutbox({ db, topic: "t", payload: {}, now: 0 });
    const c = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 1, now: 1 });
    const q = await quarantineOutbox({ db, id: c.id, owner: "w1", fence: c.fence, now: 2 });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        requeueOutboxDlq({ db, id: q.dlqId, operatorId: `op-${i}`, now: 10 }),
      ),
    );
    const winners = results.filter((r) => r.requeued);
    const losers = results.filter((r) => !r.requeued);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 4);

    const replay = await requeueOutboxDlq({ db, id: q.dlqId, operatorId: "op-late", now: 20 });
    assert.equal(replay.requeued, false);
    assert.equal(replay.reason, "already_requeued");
  });

  it("preserves prior DLQ history if a requeued job is quarantined a second time", async () => {
    const job = await enqueueOutbox({ db, topic: "flaky", payload: { step: 1 }, now: 0 });
    const c1 = await claimOutboxWithDlq({ db, owner: "w1", leaseMs: 100, maxAttempts: 1, topic: "flaky", now: 1 });
    const q1 = await failOrQuarantineOutbox({ db, id: c1.id, owner: "w1", fence: c1.fence, maxAttempts: 1, now: 2 });

    await requeueOutboxDlq({ db, id: q1.dlqId, operatorId: "ops-1", now: 10 });

    const c2 = await claimOutboxWithDlq({ db, owner: "w2", leaseMs: 100, maxAttempts: 1, topic: "flaky", now: 11 });
    const q2 = await failOrQuarantineOutbox({ db, id: c2.id, owner: "w2", fence: c2.fence, maxAttempts: 1, now: 12 });
    assert.equal(q2.quarantined, true);
    assert.notEqual(q2.dlqId, q1.dlqId);

    const active = await listOutboxDlq({ db, topic: "flaky", status: "quarantined" });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, q2.dlqId);

    const all = await listOutboxDlq({ db, topic: "flaky", status: "all" });
    assert.equal(all.length, 2);
    assert.deepEqual(all.map((r) => r.status), ["requeued", "quarantined"]);

    // Requeuing by outboxId targets the active quarantined entry.
    const r2 = await requeueOutboxDlq({ db, outboxId: job.id, operatorId: "ops-2", now: 20 });
    assert.equal(r2.requeued, true);
    assert.equal(r2.dlqId, q2.dlqId);
  });

  it("supports discardOutboxDlq and pagination in listOutboxDlq", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const enq = await enqueueOutbox({ db, topic: i < 2 ? "a" : "b", payload: { i }, now: i });
      const claimed = await claimOutboxWithDlq({ db, owner: "w", leaseMs: 100, maxAttempts: 1, now: 10 + i });
      const q = await quarantineOutbox({ db, id: claimed.id, owner: "w", fence: claimed.fence, now: 20 + i });
      ids.push({ outboxId: enq.id, dlqId: q.dlqId });
    }

    const page1 = await listOutboxDlq({ db, limit: 2 });
    assert.equal(page1.length, 2);
    const page2 = await listOutboxDlq({ db, limit: 2, afterId: page1[1].id });
    assert.equal(page2.length, 1);
    assert.equal(page2[0].topic, "b");

    const discarded = await discardOutboxDlq({
      db,
      id: ids[0].dlqId,
      operatorId: "ops-bob",
      now: 100,
    });
    assert.equal(discarded.discarded, true);

    const requeueDiscarded = await requeueOutboxDlq({ db, id: ids[0].dlqId, now: 101 });
    assert.equal(requeueDiscarded.requeued, false);
    assert.equal(requeueDiscarded.reason, "already_discarded");
    assert.equal(await claimOutbox({ db, owner: "w", leaseMs: 100, topic: "a", now: 200 }), null);
  });

  it("validates bad inputs", async () => {
    await assert.rejects(() => claimOutboxWithDlq({ db, owner: "w", leaseMs: 100, maxAttempts: 0 }), /positive/);
    await assert.rejects(() => claimOutboxWithDlq({ db, owner: "w", leaseMs: 100, maxRetries: -1 }), /non-negative/);
    await assert.rejects(
      () => claimOutboxWithDlq({ db, owner: "w", leaseMs: 100, maxAttempts: 3, maxRetries: 2 }),
      /not both/,
    );
    await assert.rejects(() => requeueOutboxDlq({ db }), /id or outboxId/);
    await assert.rejects(() => listOutboxDlq({ db, status: "bogus" }), /status/);
    const missing = await requeueOutboxDlq({ db, id: 9999, now: 1 });
    assert.equal(missing.requeued, false);
    assert.equal(missing.reason, "not_found");
  });
});
