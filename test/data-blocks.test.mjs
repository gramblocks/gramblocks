import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { describe, it, beforeEach } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";
import { takeRateLimitToken, getRateLimitState } from "../registry/persistent-rate-limit/files/tgcloud/lib/gramblocks/persistent-rate-limit.js";
import {
  beginIdempotencyLease,
  commitIdempotencyLease,
  abortIdempotencyLease,
} from "../registry/idempotency-lease/files/tgcloud/lib/gramblocks/idempotency-lease.js";
import {
  createSession,
  loadSession,
  saveSession,
  clearSession,
} from "../registry/optimistic-session/files/tgcloud/lib/gramblocks/optimistic-session.js";
import {
  consumeUsageQuota,
  getUsageQuota,
  utcDayKey,
} from "../registry/usage-quota/files/tgcloud/lib/gramblocks/usage-quota.js";
import {
  enqueueOutbox,
  claimOutbox,
  completeOutbox,
  failOutbox,
} from "../registry/outbox-lease/files/tgcloud/lib/gramblocks/outbox-lease.js";
import {
  classifyBotApiError,
  recordBotApiRetry,
  listDueBotApiRetries,
  deleteBotApiRetry,
} from "../registry/bot-api-retry/files/tgcloud/lib/gramblocks/bot-api-retry.js";
import {
  appendOperation,
  listOperations,
  pruneOperationJournal,
} from "../registry/operation-journal/files/tgcloud/lib/gramblocks/operation-journal.js";
import {
  upsertUserProfile,
  exportUserData,
  deleteUserData,
  DEFAULT_USER_PROFILE_SOURCE,
} from "../registry/user-data-retention/files/tgcloud/lib/gramblocks/user-data-retention.js";
import {
  setKvTtl,
  getKvTtl,
  deleteKvTtl,
} from "../registry/kv-ttl-store/files/tgcloud/lib/gramblocks/kv-ttl-store.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(async () => {
  db = createSdkStyleDb();
  await installBlockSchemas(db,
    "persistent-rate-limit", "idempotency-lease", "optimistic-session", "usage-quota", "outbox-lease",
    "bot-api-retry", "operation-journal", "user-data-retention", "kv-ttl-store",
  );
});

describe("sdk-style raw SQL API", () => {
  it("supports named placeholders and RETURNING like Telegram Serverless", async () => {
    const inserted = await db.run(
      `INSERT INTO gb_op_journal (actor_id, action, payload_json, created_at)
       VALUES (:actor_id, :action, :payload, :now)
       RETURNING id, action`,
      { ":actor_id": 1, ":action": "probe", ":payload": "{}", ":now": 1 },
    );
    assert.equal(inserted.rowsAffected, 1);
    assert.equal(inserted.rows[0].action, "probe");
    const row = await db.get(`SELECT action FROM gb_op_journal WHERE id = :id`, {
      ":id": inserted.rows[0].id,
    });
    assert.equal(row.action, "probe");
    const all = await db.all(`SELECT id FROM gb_op_journal WHERE actor_id = :actor`, {
      ":actor": 1,
    });
    assert.equal(all.length, 1);
  });
});

describe("schema fragments", () => {
  it("load via sdk/db without foreign keys and export gb_ tables", async () => {
    const schemas = [
      [
        "persistent-rate-limit",
        "../registry/persistent-rate-limit/files/tgcloud/lib/gramblocks/persistent-rate-limit-schema.js",
        ["gbRateLimits"],
      ],
      [
        "idempotency-lease",
        "../registry/idempotency-lease/files/tgcloud/lib/gramblocks/idempotency-lease-schema.js",
        ["gbIdempotency"],
      ],
      [
        "optimistic-session",
        "../registry/optimistic-session/files/tgcloud/lib/gramblocks/optimistic-session-schema.js",
        ["gbSessions"],
      ],
      [
        "usage-quota",
        "../registry/usage-quota/files/tgcloud/lib/gramblocks/usage-quota-schema.js",
        ["gbUsageQuotas"],
      ],
      [
        "outbox-lease",
        "../registry/outbox-lease/files/tgcloud/lib/gramblocks/outbox-lease-schema.js",
        ["gbOutbox"],
      ],
      [
        "bot-api-retry",
        "../registry/bot-api-retry/files/tgcloud/lib/gramblocks/bot-api-retry-schema.js",
        ["gbBotApiRetries"],
      ],
      [
        "operation-journal",
        "../registry/operation-journal/files/tgcloud/lib/gramblocks/operation-journal-schema.js",
        ["gbOpJournal"],
      ],
      [
        "user-data-retention",
        "../registry/user-data-retention/files/tgcloud/lib/gramblocks/user-data-retention-schema.js",
        ["gbUserProfiles", "gbUserRetentionLog"],
      ],
      [
        "kv-ttl-store",
        "../registry/kv-ttl-store/files/tgcloud/lib/gramblocks/kv-ttl-store-schema.js",
        ["gbKvTtl"],
      ],
    ];

    for (const [, rel, exports] of schemas) {
      const mod = await import(rel);
      for (const name of exports) {
        assert.ok(mod[name], `missing export ${name}`);
        assert.equal(typeof mod[name].__table, "string");
        assert.match(mod[name].__table, /^gb_/);
      }
    }

    const { integer } = await import("./helpers/sdk-db-mock.mjs");
    const col = integer("x");
    assert.throws(() => col.references(), /Foreign keys/);
  });
});

describe("persistent-rate-limit", () => {
  it("does not consume a newer window's allowance for stale events", async () => {
    const options = { db, key: "ordered", limit: 3, windowMs: 1000 };
    await takeRateLimitToken({ ...options, now: 1150 });
    const stale = await takeRateLimitToken({ ...options, now: 900 });
    assert.equal(stale.allowed, false);
    assert.equal(stale.count, 1);
    await takeRateLimitToken({ ...options, now: 1100 });
    assert.equal((await getRateLimitState(options)).updated_at, 1150);
  });

  it("allows up to limit then denies within the window", async () => {
    const now = 1_700_000_000_000;
    const key = "cmd:user:1";
    for (let i = 1; i <= 3; i++) {
      const r = await takeRateLimitToken({ db, key, limit: 3, windowMs: 60_000, now });
      assert.equal(r.allowed, true);
      assert.equal(r.count, i);
    }
    const denied = await takeRateLimitToken({ db, key, limit: 3, windowMs: 60_000, now: now + 1000 });
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterMs > 0);
  });

  it("resets on a new window", async () => {
    const now = 1_700_000_000_000;
    await takeRateLimitToken({ db, key: "k", limit: 1, windowMs: 1000, now });
    const next = await takeRateLimitToken({ db, key: "k", limit: 1, windowMs: 1000, now: now + 1000 });
    assert.equal(next.allowed, true);
    assert.equal(next.count, 1);
  });

  it("isolates buckets by key", async () => {
    const now = 10;
    await takeRateLimitToken({ db, key: "a", limit: 1, windowMs: 1000, now });
    const other = await takeRateLimitToken({ db, key: "b", limit: 1, windowMs: 1000, now });
    assert.equal(other.allowed, true);
    const state = await getRateLimitState({ db, key: "a" });
    assert.equal(Number(state.count), 1);
  });

  it("handles concurrent interleaving without exceeding the limit", async () => {
    const now = 50;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        takeRateLimitToken({ db, key: "burst", limit: 5, windowMs: 10_000, now }),
      ),
    );
    const allowed = results.filter((r) => r.allowed).length;
    assert.equal(allowed, 5);
    const state = await getRateLimitState({ db, key: "burst" });
    assert.equal(Number(state.count), 5);
  });
});

describe("idempotency-lease", () => {
  it("rejects expired owners even before reclaim and admits one fresh worker", async () => {
    const options = { db, scope: "test", key: "expiring", leaseMs: 10 };
    await beginIdempotencyLease({ ...options, owner: "first", now: 20 });
    assert.deepEqual(await commitIdempotencyLease({ ...options, owner: "first", now: 30 }),
      { outcome: "rejected", reason: "lease_expired" });
    const results = await Promise.all(["second", "third"].map((owner) =>
      beginIdempotencyLease({ ...options, owner, now: 30 })));
    assert.equal(results.filter(({ outcome }) => outcome === "acquired").length, 1);
  });

  it("returns committed receipt on duplicate begin after commit", async () => {
    const begin = await beginIdempotencyLease({
      db,
      scope: "payment",
      key: "charge-1",
      owner: "w1",
      leaseMs: 5000,
      now: 1000,
    });
    assert.equal(begin.outcome, "acquired");
    const committed = await commitIdempotencyLease({
      db,
      scope: "payment",
      key: "charge-1",
      owner: "w1",
      result: { ok: true },
      now: 1100,
    });
    assert.equal(committed.outcome, "committed");
    const replay = await beginIdempotencyLease({
      db,
      scope: "payment",
      key: "charge-1",
      owner: "w2",
      leaseMs: 5000,
      now: 1200,
    });
    assert.equal(replay.outcome, "committed");
    assert.deepEqual(replay.result, { ok: true });
  });

  it("reports in_flight for an active lease and allows reclaim after expiry", async () => {
    await beginIdempotencyLease({
      db,
      scope: "rpc",
      key: "req-9",
      owner: "a",
      leaseMs: 100,
      now: 0,
    });
    const blocked = await beginIdempotencyLease({
      db,
      scope: "rpc",
      key: "req-9",
      owner: "b",
      leaseMs: 100,
      now: 50,
    });
    assert.equal(blocked.outcome, "in_flight");
    const reclaimed = await beginIdempotencyLease({
      db,
      scope: "rpc",
      key: "req-9",
      owner: "b",
      leaseMs: 100,
      now: 200,
    });
    assert.equal(reclaimed.outcome, "acquired");
  });

  it("rejects commit from a non-owner (honest boundary)", async () => {
    await beginIdempotencyLease({
      db,
      scope: "s",
      key: "k",
      owner: "owner",
      leaseMs: 1000,
      now: 1,
    });
    const rejected = await commitIdempotencyLease({
      db,
      scope: "s",
      key: "k",
      owner: "intruder",
      result: { x: 1 },
      now: 2,
    });
    assert.equal(rejected.outcome, "rejected");
    await abortIdempotencyLease({ db, scope: "s", key: "k", owner: "owner", now: 3 });
  });
});

describe("kv-ttl-store", () => {
  it("returns a value before TTL and removes expired keys on read", async () => {
    const common = { db, key: "handoff", value: { nonce: "abc" }, ttlMs: 100 };
    await setKvTtl({ ...common, scope: "flow", now: 1000 });
    assert.deepEqual(await getKvTtl({ db, scope: "flow", key: "handoff", now: 1050 }), {
      value: { nonce: "abc" },
      expiresAt: 1100,
    });
    assert.equal(await getKvTtl({ db, scope: "flow", key: "handoff", now: 1100 }), null);
    const row = await db.get(
      `SELECT kv_key FROM gb_kv_ttl WHERE scope = :scope AND kv_key = :key`,
      { ":scope": "flow", ":key": "handoff" },
    );
    assert.equal(row, null);
  });

  it("isolates the same key across scopes", async () => {
    const key = "shared-key";
    await setKvTtl({ db, scope: "alpha", key, value: 1, ttlMs: 60_000, now: 0 });
    await setKvTtl({ db, scope: "beta", key, value: 2, ttlMs: 60_000, now: 0 });
    assert.deepEqual(await getKvTtl({ db, scope: "alpha", key, now: 1 }), { value: 1, expiresAt: 60_000 });
    assert.deepEqual(await getKvTtl({ db, scope: "beta", key, now: 1 }), { value: 2, expiresAt: 60_000 });
  });

  it("keeps a fresh write made between an expired lookup and cleanup", async () => {
    const options = { db, scope: "cache", key: "item" };
    await setKvTtl({ ...options, value: "expired", ttlMs: 10, now: 0 });
    const cleanup = getKvTtl({ ...options, now: 20 });
    await setKvTtl({ ...options, value: "fresh", ttlMs: 100, now: 20 });
    assert.equal(await cleanup, null);
    assert.deepEqual(await getKvTtl({ ...options, now: 21 }), { value: "fresh", expiresAt: 120 });
  });

  it("refreshes an expired entry on write and allows explicit delete", async () => {
    await setKvTtl({ db, scope: "s", key: "k", value: "old", ttlMs: 10, now: 0 });
    assert.equal(await getKvTtl({ db, scope: "s", key: "k", now: 50 }), null);
    await setKvTtl({ db, scope: "s", key: "k", value: "new", ttlMs: 100, now: 50 });
    assert.deepEqual(await getKvTtl({ db, scope: "s", key: "k", now: 60 }), { value: "new", expiresAt: 150 });
    const removed = await deleteKvTtl({ db, scope: "s", key: "k" });
    assert.equal(removed.deleted, true);
    assert.equal(await getKvTtl({ db, scope: "s", key: "k", now: 60 }), null);
  });
});

describe("optimistic-session", () => {
  it("CAS save detects concurrent interleaving conflicts", async () => {
    await createSession({ db, scope: "wiz", userId: 7, state: { step: 1 }, now: 1 });
    const a = await loadSession({ db, scope: "wiz", userId: 7 });
    const b = await loadSession({ db, scope: "wiz", userId: 7 });
    const first = await saveSession({
      db,
      scope: "wiz",
      userId: 7,
      expectedVersion: a.version,
      state: { step: 2 },
      now: 2,
    });
    assert.equal(first.outcome, "saved");
    const second = await saveSession({
      db,
      scope: "wiz",
      userId: 7,
      expectedVersion: b.version,
      state: { step: 99 },
      now: 3,
    });
    assert.equal(second.outcome, "conflict");
    const final = await loadSession({ db, scope: "wiz", userId: 7 });
    assert.deepEqual(final.state, { step: 2 });
    assert.equal(final.version, first.version);
    assert.notEqual(final.version, a.version);
  });

  it("clearSession isolates by version when requested", async () => {
    const { version } = await createSession({ db, scope: "wiz", userId: 1, state: {}, now: 1 });
    const miss = await clearSession({ db, scope: "wiz", userId: 1, expectedVersion: 9 });
    assert.equal(miss.cleared, false);
    const ok = await clearSession({ db, scope: "wiz", userId: 1, expectedVersion: version });
    assert.equal(ok.cleared, true);
  });

  it("accepts a legacy version once and fences it after delete and recreate", async () => {
    const key = { db, scope: "wiz", userId: 1 };
    await db.run("INSERT INTO gb_sessions (scope, user_id, state_json, version, updated_at) VALUES ('wiz', 1, '{}', 7, 1)");
    assert.equal((await loadSession(key)).version, 7);
    const saved = await saveSession({ ...key, expectedVersion: 7, state: { step: 2 }, now: 2 });
    assert.equal(saved.outcome, "saved");
    assert.equal((await saveSession({ ...key, expectedVersion: 7, state: {} })).outcome, "conflict");
    assert.equal((await clearSession({ ...key, expectedVersion: saved.version })).cleared, true);
    const recreated = await createSession({ ...key, state: { step: 1 }, now: 2 });
    assert.equal((await saveSession({ ...key, expectedVersion: saved.version, state: { step: 3 } })).outcome, "conflict");
    assert.equal((await clearSession({ ...key, expectedVersion: saved.version })).cleared, false);
    assert.equal((await loadSession(key)).version, recreated.version);
  });
});

describe("usage-quota", () => {
  it("does not create a row when a first request exceeds the period limit", async () => {
    const options = { db, scope: "ai", subject: "user:1", periodKey: "lifetime", limit: 5 };
    const denied = await consumeUsageQuota({ ...options, amount: 100 });
    assert.deepEqual(denied, { allowed: false, used: 0, limit: 5, remaining: 5 });
    assert.equal(await getUsageQuota(options), null);
    assert.equal((await consumeUsageQuota({ ...options, amount: 5 })).allowed, true);
  });

  it("enforces aggregate capacity distinct from rate windows", async () => {
    const periodKey = utcDayKey(1_700_000_000_000);
    const first = await consumeUsageQuota({
      db,
      scope: "ai",
      subject: "user:1",
      periodKey,
      limit: 5,
      amount: 3,
      now: 1,
    });
    assert.equal(first.allowed, true);
    assert.equal(first.used, 3);
    const second = await consumeUsageQuota({
      db,
      scope: "ai",
      subject: "user:1",
      periodKey,
      limit: 5,
      amount: 3,
      now: 2,
    });
    assert.equal(second.allowed, false);
    const ok = await consumeUsageQuota({
      db,
      scope: "ai",
      subject: "user:1",
      periodKey,
      limit: 5,
      amount: 2,
      now: 3,
    });
    assert.equal(ok.allowed, true);
    assert.equal(ok.used, 5);
    const snap = await getUsageQuota({ db, scope: "ai", subject: "user:1", periodKey });
    assert.equal(snap.used, 5);
  });

  it("isolates subjects and survives concurrent consumes", async () => {
    const periodKey = "lifetime";
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        consumeUsageQuota({
          db,
          scope: "feat",
          subject: "user:9",
          periodKey,
          limit: 3,
          amount: 1,
          now: 10,
        }),
      ),
    );
    assert.equal(results.filter((r) => r.allowed).length, 3);
    const other = await consumeUsageQuota({
      db,
      scope: "feat",
      subject: "user:10",
      periodKey,
      limit: 3,
      amount: 1,
      now: 10,
    });
    assert.equal(other.allowed, true);
  });
});

describe("outbox-lease", () => {
  it("hands distinct due rows to concurrent claimers without starving the queue", async () => {
    const jobs = await Promise.all(Array.from({ length: 5 }, () =>
      enqueueOutbox({ db, topic: "batch", payload: {}, now: 0 })));
    await enqueueOutbox({ db, topic: "other", payload: {}, now: 0 });
    const claims = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      claimOutbox({ db, topic: "batch", owner: `batch-${i}`, leaseMs: 50, now: 1 })));
    assert.deepEqual(claims.filter(Boolean).map(({ id }) => id).sort(), jobs.map(({ id }) => id).sort());
  });

  it("claims with fencing and rejects stale complete after reclaim", async () => {
    const job = await enqueueOutbox({
      db,
      topic: "notify",
      payload: { chatId: 1, text: "hi" },
      now: 0,
    });
    const claimed = await claimOutbox({ db, owner: "w1", leaseMs: 100, topic: "notify", now: 1 });
    assert.equal(claimed.id, job.id);
    assert.equal(claimed.fence, 1);

    // Lease expires; another worker reclaims → fence bumps.
    const reclaimed = await claimOutbox({ db, owner: "w2", leaseMs: 100, topic: "notify", now: 200 });
    assert.equal(reclaimed.id, job.id);
    assert.equal(reclaimed.fence, 2);

    const stale = await completeOutbox({ db, id: job.id, owner: "w1", fence: 1 });
    assert.equal(stale.completed, false);
    const done = await completeOutbox({ db, id: job.id, owner: "w2", fence: 2 });
    assert.equal(done.completed, true);
  });

  it("failOutbox requeues for at-least-once retry", async () => {
    await enqueueOutbox({ db, topic: "t", payload: { n: 1 }, now: 0 });
    const claimed = await claimOutbox({ db, owner: "w", leaseMs: 1000, now: 1 });
    const failed = await failOutbox({
      db,
      id: claimed.id,
      owner: "w",
      fence: claimed.fence,
      availableAt: 50,
      now: 2,
    });
    assert.equal(failed.requeued, true);
    const again = await claimOutbox({ db, owner: "w", leaseMs: 1000, now: 50 });
    assert.equal(again.id, claimed.id);
    assert.equal(again.fence, claimed.fence + 1);
    assert.equal(again.attempts, 2);
  });

  it("concurrent claimers produce a single winner", async () => {
    await enqueueOutbox({ db, topic: "race", payload: {}, now: 0 });
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        claimOutbox({ db, owner: `w${i}`, leaseMs: 5000, topic: "race", now: 1 }),
      ),
    );
    const winners = claims.filter(Boolean);
    assert.equal(winners.length, 1);
  });
});

describe("bot-api-retry", () => {
  it("classifies 429 retry_after as retryable and 400 as terminal", () => {
    const flood = classifyBotApiError({
      code: 429,
      description: "Too Many Requests: retry after 3",
      parameters: { retry_after: 3 },
    });
    assert.equal(flood.class, "retryable");
    assert.equal(flood.retryAfterSec, 3);

    const bad = classifyBotApiError({ code: 400, description: "Bad Request: message is not modified" });
    assert.equal(bad.class, "terminal");

    const blocked = classifyBotApiError({ code: 403, description: "Forbidden: bot was blocked by the user" });
    assert.equal(blocked.class, "terminal");

    const server = classifyBotApiError({ code: 502, description: "Bad Gateway" });
    assert.equal(server.class, "retryable");
  });

  it("records retryable failures and lists due rows; skips terminal", async () => {
    const terminal = await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 1 },
      error: { code: 400, description: "bad" },
      now: 1000,
    });
    assert.equal(terminal.recorded, false);

    const recorded = await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 1, text: "x" },
      error: { code: 429, parameters: { retry_after: 2 }, description: "Too Many Requests" },
      now: 1000,
    });
    assert.equal(recorded.recorded, true);
    assert.equal(recorded.nextAttemptAt, 3000);

    const early = await listDueBotApiRetries({ db, now: 2000 });
    assert.equal(early.length, 0);
    const due = await listDueBotApiRetries({ db, now: 3000 });
    assert.equal(due.length, 1);
    assert.equal(due[0].method, "sendMessage");
    const deleted = await deleteBotApiRetry({ db, id: due[0].id });
    assert.equal(deleted.deleted, true);
  });
});

describe("operation-journal", () => {
  it("appends, lists, and prunes to bounds", async () => {
    for (let i = 0; i < 5; i++) {
      await appendOperation({
        db,
        actorId: 1,
        action: "mod.ban",
        payload: { i },
        now: i + 1,
      });
    }
    const listed = await listOperations({ db, limit: 3, action: "mod.ban" });
    assert.equal(listed.length, 3);
    assert.equal(listed[0].payload.i, 4);

    const pruned = await pruneOperationJournal({ db, maxRows: 2 });
    assert.equal(pruned.deleted, 3);
    assert.equal(pruned.remaining, 2);
    const left = await listOperations({ db, limit: 10 });
    assert.equal(left.length, 2);
  });

  it("auto-prunes when maxRows is passed to append", async () => {
    for (let i = 0; i < 4; i++) {
      await appendOperation({
        db,
        action: "quota.reset",
        payload: { i },
        now: i,
        maxRows: 2,
      });
    }
    const left = await listOperations({ db, limit: 10 });
    assert.equal(left.length, 2);
  });
});

describe("user-data-retention", () => {
  it("reports when a configured batch leaves user data behind", async () => {
    await db.run("CREATE TABLE gb_privacy_rows (id INTEGER PRIMARY KEY, user_id INTEGER)");
    await db.run("INSERT INTO gb_privacy_rows (user_id) VALUES (42), (42), (43)");
    const options = { db, userId: 42, sources: [
      { name: "history", table: "gb_privacy_rows", userIdColumn: "user_id", limit: 1 },
    ] };
    const exported = await exportUserData(options);
    assert.equal(exported.complete, false);
    assert.equal(exported.summary[0].truncated, true);
    assert.equal((await deleteUserData(options)).complete, false);
    assert.equal((await deleteUserData(options)).complete, true);
    assert.equal((await db.get("SELECT user_id FROM gb_privacy_rows")).user_id, 43);
  });

  it("exports and deletes user rows with isolation and audit log", async () => {
    await upsertUserProfile({
      db,
      userId: 42,
      displayName: "Ada",
      meta: { lang: "en" },
      now: 1,
    });
    await upsertUserProfile({
      db,
      userId: 99,
      displayName: "Other",
      meta: {},
      now: 1,
    });

    const dump = await exportUserData({
      db,
      userId: 42,
      sources: [DEFAULT_USER_PROFILE_SOURCE],
      now: 2,
    });
    assert.equal(dump.data.profile.length, 1);
    assert.equal(dump.data.profile[0].display_name, "Ada");

    const deleted = await deleteUserData({
      db,
      userId: 42,
      sources: [DEFAULT_USER_PROFILE_SOURCE],
      now: 3,
    });
    assert.equal(deleted.summary[0].deleted, 1);

    const gone = await exportUserData({
      db,
      userId: 42,
      sources: [DEFAULT_USER_PROFILE_SOURCE],
      now: 4,
    });
    assert.equal(gone.data.profile.length, 0);

    const other = await db.get(`SELECT display_name FROM gb_user_profiles WHERE user_id = :id`, {
      ":id": 99,
    });
    assert.equal(other.display_name, "Other");

    const logs = await db.all(
      `SELECT operation FROM gb_user_retention_log WHERE user_id = :id ORDER BY id`,
      { ":id": 42 },
    );
    assert.deepEqual(
      logs.map((r) => r.operation),
      ["export", "delete", "export"],
    );
  });

  it("rejects unsafe table names", async () => {
    await assert.rejects(
      () =>
        exportUserData({
          db,
          userId: 1,
          sources: [{ name: "x", table: "users;drop", userIdColumn: "user_id" }],
        }),
      /refusing table name/,
    );
  });
});
