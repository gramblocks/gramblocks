/**
 * SQLite + fake Bot API coverage for join-request-queue.
 * Duplicate intake, one winning moderator decision, non-admin refusal,
 * and approve/decline failures that stay outcome_unknown.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { before, beforeEach, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(root, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const BLOCK_IDS = ["admin-acl", "callback-router", "idempotency-lease", "join-request-queue"];
const CHAT_ID = -100777;
const USER_ID = 42;
const OTHER_USER = 43;
const ADMIN_A = 7;
const ADMIN_B = 8;
const MEMBER_ID = 99;
const STAFF_CHAT = -200;
const NOW = 1_700_000_000_000;
const REQUEST_DATE = 1_700_000_000;

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-join-request-queue-"));
  const lib = join(dir, "tgcloud", "lib", "gramblocks");
  mkdirSync(lib, { recursive: true });
  for (const id of BLOCK_IDS) {
    const filesRoot = join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks");
    for (const name of readdirSync(filesRoot)) {
      if (!name.endsWith(".js") || name.endsWith("-schema.js")) continue;
      const target = join(lib, name);
      if (!existsSync(target)) copyFileSync(join(filesRoot, name), target);
    }
  }
  return lib;
}

/** @type {string} */
let assembledLib;
/** @type {typeof import("../registry/join-request-queue/files/tgcloud/lib/gramblocks/join-request-queue.js")} */
let queue;
/** @type {typeof import("../registry/callback-router/files/tgcloud/lib/gramblocks/callback-router.js")} */
let routerMod;
/** @type {typeof import("../registry/idempotency-lease/files/tgcloud/lib/gramblocks/idempotency-lease.js")} */
let leases;
/** @type {{ JOIN_REQUEST_QUEUE_DDL: string, gbJoinRequests: { __table: string } }} */
let schema;

before(async () => {
  assembledLib = assembleInstallLayout();
  const load = async (name) => import(pathToFileURL(join(assembledLib, name)).href);
  queue = await load("join-request-queue.js");
  routerMod = await load("callback-router.js");
  leases = await load("idempotency-lease.js");
  schema = await import(
    pathToFileURL(
      join(REGISTRY, "join-request-queue/files/tgcloud/lib/gramblocks/join-request-queue-schema.js"),
    ).href
  );
});

/**
 * @param {Record<string, Function>} impl
 */
function fakeApi(impl = {}) {
  /** @type {{ method: string, params: object }[]} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") return impl[method](params, calls);
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

function adminMember(extra = {}) {
  return { status: "administrator", can_invite_users: true, ...extra };
}

function joinUpdate(overrides = {}) {
  return {
    chat: { id: CHAT_ID, type: "supergroup", title: "Queue" },
    from: { id: USER_ID, is_bot: false, first_name: "Ada" },
    user_chat_id: 9001,
    date: REQUEST_DATE,
    bio: "hello",
    invite_link: { invite_link: "https://t.me/+abc" },
    ...overrides,
  };
}

/**
 * @param {ReturnType<typeof createSdkStyleDb>} db
 * @param {object} [overrides]
 */
function record(db, overrides = {}) {
  const { request, ...rest } = overrides;
  return queue.recordJoinRequest({
    db,
    request: request || joinUpdate(),
    owner: "intake-owner",
    now: NOW,
    leaseMs: 30_000,
    ...rest,
  });
}

/**
 * @param {ReturnType<typeof createSdkStyleDb>} db
 * @param {object} [overrides]
 */
function decide(db, apiInjected, overrides = {}) {
  return queue.decideJoinRequest({
    db,
    apiInjected,
    requestId: overrides.requestId,
    actorId: ADMIN_A,
    decision: "approve",
    owner: "decision-owner",
    now: NOW,
    leaseMs: 30_000,
    ...overrides,
  });
}

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(async () => {
  db = createSdkStyleDb();
  await installBlockSchemas(db, "idempotency-lease", "join-request-queue");
});

describe("join-request-queue manifest and schema", () => {
  it("declares the phase-1 dependencies and a gb_join_requests table", () => {
    const manifest = JSON.parse(readFileSync(join(REGISTRY, "join-request-queue/block.json"), "utf8"));
    assert.equal(manifest.id, "join-request-queue");
    assert.deepEqual(manifest.dependencies, ["admin-acl", "callback-router", "idempotency-lease"]);
    assert.deepEqual(manifest.verification, ["local", "emulation"]);
    assert.equal(manifest.category, "community");
    assert.equal(schema.gbJoinRequests.__table, "gb_join_requests");
    assert.equal(queue.JOIN_REQUEST_ROUTE, "jrq");
    assert.equal(queue.JOIN_REQUEST_INTAKE_SCOPE, "join_request_intake");
    assert.equal(queue.JOIN_REQUEST_DECISION_SCOPE, "join_request_decision");
  });
});

describe("duplicate join requests", () => {
  it("keeps one pending row for the same chat, user, and date", async () => {
    const first = await record(db);
    const second = await record(db, { owner: "intake-replay" });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(second.ok, true);
    assert.equal(second.created, false);
    assert.equal(second.replayed, true);
    assert.equal(second.request.id, first.request.id);
    assert.equal(second.request.status, "pending");
    assert.equal(second.request.openKey, `${CHAT_ID}:${USER_ID}`);
    assert.equal(second.request.bio, "hello");
    assert.equal(second.request.inviteLink, "https://t.me/+abc");
    assert.equal(second.request.userChatId, 9001);

    const rows = await db.all(`SELECT id, status FROM gb_join_requests`);
    assert.equal(rows.length, 1);
    const intake = await db.all(
      `SELECT status, result_json FROM gb_idempotency WHERE scope = :scope`,
      { ":scope": queue.JOIN_REQUEST_INTAKE_SCOPE },
    );
    assert.equal(intake.length, 1);
    assert.equal(intake[0].status, "committed");
    assert.equal(JSON.parse(intake[0].result_json).requestId, first.request.id);
    const pending = await queue.listPendingJoinRequests({ db, chatId: CHAT_ID });
    assert.equal(pending.length, 1);
  });

  it("collapses a later date onto the unresolved row", async () => {
    const first = await record(db);
    const second = await record(db, {
      owner: "intake-later",
      request: joinUpdate({ date: REQUEST_DATE + 60 }),
    });
    assert.equal(second.created, false);
    assert.equal(second.request.id, first.request.id);
    const rows = await db.all(`SELECT id FROM gb_join_requests`);
    assert.equal(rows.length, 1);
    const intake = await db.all(`SELECT idem_key FROM gb_idempotency WHERE scope = :scope`, {
      ":scope": queue.JOIN_REQUEST_INTAKE_SCOPE,
    });
    assert.equal(intake.length, 2);
  });

  it("concurrent deliveries insert one pending row", async () => {
    const [left, right] = await Promise.all([
      record(db, { owner: "intake-a" }),
      record(db, { owner: "intake-b" }),
    ]);
    const rows = await db.all(`SELECT id, status FROM gb_join_requests`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "pending");
    const created = [left, right].filter((result) => result.created);
    assert.equal(created.length, 1);
    assert.equal(created[0].request.id, rows[0].id);
  });

  it("isolates different users and chats", async () => {
    await record(db);
    const otherUser = await record(db, {
      owner: "intake-other-user",
      request: joinUpdate({ from: { id: OTHER_USER, is_bot: false, first_name: "Bea" } }),
    });
    const otherChat = await record(db, {
      owner: "intake-other-chat",
      request: joinUpdate({ chat: { id: -100888, type: "channel", title: "Other" } }),
    });
    assert.equal(otherUser.created, true);
    assert.equal(otherChat.created, true);
    const rows = await db.all(`SELECT id FROM gb_join_requests`);
    assert.equal(rows.length, 3);
  });

  it("rejects a bot, a missing chat, and does not insert", async () => {
    const bot = await record(db, {
      request: joinUpdate({ from: { id: USER_ID, is_bot: true, first_name: "Bot" } }),
    });
    const missing = await record(db, { owner: "intake-bad", request: { from: { id: USER_ID } } });
    assert.equal(bot.reason, "skip_bot");
    assert.equal(missing.reason, "invalid_request");
    const rows = await db.all(`SELECT id FROM gb_join_requests`);
    assert.equal(rows.length, 0);
  });
});

describe("moderator decisions", () => {
  it("lets one of two decisions win and call the Bot API once", async () => {
    const pending = await record(db);
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => true,
      declineChatJoinRequest: async () => true,
    });

    const [left, right] = await Promise.all([
      decide(db, apiInjected, {
        requestId: pending.request.id,
        actorId: ADMIN_A,
        decision: "approve",
        owner: "mod-a",
      }),
      decide(db, apiInjected, {
        requestId: pending.request.id,
        actorId: ADMIN_B,
        decision: "decline",
        owner: "mod-b",
      }),
    ]);

    const decisions = calls.filter(
      (call) => call.method === "approveChatJoinRequest" || call.method === "declineChatJoinRequest",
    );
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].params.chat_id, CHAT_ID);
    assert.equal(decisions[0].params.user_id, USER_ID);
    const winners = [left, right].filter((result) => result.won);
    assert.equal(winners.length, 1);
    const row = await queue.getJoinRequest({ db, requestId: pending.request.id });
    if (decisions[0].method === "approveChatJoinRequest") {
      assert.equal(row.status, "approved");
      assert.equal(row.decision, "approve");
    } else {
      assert.equal(row.status, "declined");
      assert.equal(row.decision, "decline");
    }
    assert.equal(row.decidedBy, winners[0].request.decidedBy);
    assert.equal(row.openKey, null);
    const loser = [left, right].find((result) => !result.won);
    assert.equal(loser.won, false);
    assert.ok(loser.reason === "decision_in_flight" || loser.alreadyDecided === true);
    const receipt = await db.get(
      `SELECT status, result_json FROM gb_idempotency WHERE scope = :scope AND idem_key = :key`,
      { ":scope": queue.JOIN_REQUEST_DECISION_SCOPE, ":key": pending.request.id },
    );
    assert.equal(receipt.status, "committed");
    assert.equal(JSON.parse(receipt.result_json).status, row.status);
  });

  it("does not call the Bot API again after the winner commits", async () => {
    const pending = await record(db);
    let approvals = 0;
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => {
        approvals += 1;
        return true;
      },
    });
    const first = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-1" });
    const second = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-2" });
    assert.equal(first.won, true);
    assert.equal(first.request.status, "approved");
    assert.equal(second.won, false);
    assert.equal(second.alreadyDecided, true);
    assert.equal(approvals, 1);

    await db.run(
      `UPDATE gb_join_requests SET status = 'pending', open_key = :open_key WHERE id = :id`,
      { ":open_key": `${CHAT_ID}:${USER_ID}`, ":id": pending.request.id },
    );
    const tampered = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-3" });
    assert.equal(tampered.replayed, true);
    assert.equal(tampered.request.status, "approved");
    assert.equal(approvals, 1);
    assert.equal(calls.filter((call) => call.method === "approveChatJoinRequest").length, 1);
  });

  it("opens a new pending row only after a definite decision and a new date", async () => {
    const pending = await record(db);
    const { apiInjected } = fakeApi({
      getChatMember: async () => adminMember(),
      declineChatJoinRequest: async () => true,
    });
    const declined = await decide(db, apiInjected, {
      requestId: pending.request.id,
      decision: "decline",
      owner: "mod-decline",
    });
    assert.equal(declined.request.status, "declined");

    const replay = await record(db, { owner: "intake-same-date" });
    assert.equal(replay.created, false);
    assert.equal(replay.request.id, pending.request.id);
    assert.equal(replay.request.status, "declined");

    const again = await record(db, {
      owner: "intake-new-date",
      request: joinUpdate({ date: REQUEST_DATE + 1 }),
    });
    assert.equal(again.created, true);
    assert.equal(again.request.status, "pending");
    assert.notEqual(again.request.id, pending.request.id);
    const rows = await db.all(`SELECT status FROM gb_join_requests`);
    assert.deepEqual(rows.map((row) => row.status).sort(), ["declined", "pending"]);
  });

  it("refuses a non-admin, a missing invite right, and an admin lookup failure", async () => {
    const pending = await record(db);
    const cases = [
      { member: { status: "member" }, reason: "not_admin" },
      { member: { status: "administrator", can_invite_users: false }, reason: "missing_can_invite_users" },
      {
        member: () => {
          throw Object.assign(new Error("getChatMember failed"), { code: 500, description: "internal" });
        },
        reason: "api_error",
      },
    ];

    for (const [index, item] of cases.entries()) {
      const { apiInjected, calls } = fakeApi({
        getChatMember: async () => (typeof item.member === "function" ? item.member() : item.member),
        approveChatJoinRequest: async () => true,
      });
      const result = await decide(db, apiInjected, {
        requestId: pending.request.id,
        actorId: MEMBER_ID,
        owner: `refused-${index}`,
      });
      assert.equal(result.ok, false);
      assert.equal(result.refused, true);
      assert.equal(result.reason, item.reason);
      assert.equal(calls.some((call) => call.method === "approveChatJoinRequest"), false);
      assert.equal(calls[0].params.chat_id, CHAT_ID);
      assert.equal(calls[0].params.user_id, MEMBER_ID);
    }

    const row = await queue.getJoinRequest({ db, requestId: pending.request.id });
    assert.equal(row.status, "pending");
    const decisionLeases = await db.all(
      `SELECT idem_key FROM gb_idempotency WHERE scope = :scope`,
      { ":scope": queue.JOIN_REQUEST_DECISION_SCOPE },
    );
    assert.equal(decisionLeases.length, 0);
  });

  it("allows the chat creator without an explicit invite flag", async () => {
    const pending = await record(db);
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => ({ status: "creator" }),
      approveChatJoinRequest: async () => true,
    });
    const result = await decide(db, apiInjected, { requestId: pending.request.id, actorId: 1, owner: "creator" });
    assert.equal(result.won, true);
    assert.equal(calls.filter((call) => call.method === "approveChatJoinRequest").length, 1);
  });
});

describe("API failures stay outcome_unknown", () => {
  async function failOnce(approve) {
    const pending = await record(db);
    let attempts = 0;
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => {
        attempts += 1;
        return approve();
      },
    });
    const failed = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-fail" });
    const again = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-again" });
    return { pending, failed, again, attempts, calls };
  }

  it("keeps a 400, a 502, a transport error, and a non-true result unknown", async () => {
    const failures = [
      () => {
        throw Object.assign(new Error("USER_ALREADY_PARTICIPANT"), {
          code: 400,
          description: "Bad Request: USER_ALREADY_PARTICIPANT",
        });
      },
      () => {
        throw Object.assign(new Error("bad gateway"), { code: 502, description: "Bad Gateway" });
      },
      () => {
        throw new Error("socket hang up");
      },
      () => false,
    ];

    for (const approve of failures) {
      db.exec(`DELETE FROM gb_join_requests`);
      db.exec(`DELETE FROM gb_idempotency`);
      const { pending, failed, again, attempts } = await failOnce(approve);
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "outcome_unknown");
      assert.equal(failed.ambiguous, true);
      assert.equal(failed.request.status, "outcome_unknown");
      assert.equal(failed.request.openKey, `${CHAT_ID}:${USER_ID}`);
      assert.equal(again.reason, "outcome_unknown");
      assert.equal(again.request.status, "outcome_unknown");
      assert.equal(attempts, 1);

      const sibling = await record(db, {
        owner: "intake-while-unknown",
        request: joinUpdate({ date: REQUEST_DATE + 5 }),
      });
      assert.equal(sibling.created, false);
      assert.equal(sibling.request.id, pending.request.id);
      assert.equal(sibling.request.status, "outcome_unknown");
      const rows = await db.all(`SELECT id FROM gb_join_requests`);
      assert.equal(rows.length, 1);
    }
  });

  it("repairs a pending tamper back to outcome_unknown without another API call", async () => {
    const pending = await record(db);
    let attempts = 0;
    const { apiInjected } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => {
        attempts += 1;
        throw new Error("timeout");
      },
    });
    await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-timeout" });
    await db.run(`UPDATE gb_join_requests SET status = 'pending' WHERE id = :id`, { ":id": pending.request.id });
    const repaired = await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-repair" });
    assert.equal(repaired.replayed, true);
    assert.equal(repaired.reason, "outcome_unknown");
    assert.equal(repaired.request.status, "outcome_unknown");
    assert.equal(attempts, 1);
  });

  it("does not call approve when reclaiming an expired deciding lease", async () => {
    const pending = await record(db);
    await leases.beginIdempotencyLease({
      db,
      scope: queue.JOIN_REQUEST_DECISION_SCOPE,
      key: pending.request.id,
      owner: "dead-mod",
      leaseMs: 1_000,
      now: 1,
    });
    await db.run(
      `UPDATE gb_join_requests
       SET status = 'deciding', decision = 'approve', decided_by = :actor, decided_at = 1
       WHERE id = :id`,
      { ":actor": ADMIN_A, ":id": pending.request.id },
    );
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => true,
      declineChatJoinRequest: async () => true,
    });
    const reclaimed = await decide(db, apiInjected, {
      requestId: pending.request.id,
      actorId: ADMIN_B,
      decision: "decline",
      owner: "live-mod",
      now: NOW,
    });
    assert.equal(reclaimed.reason, "outcome_unknown");
    assert.equal(calls.some((call) => call.method.endsWith("ChatJoinRequest")), false);
    const row = await queue.getJoinRequest({ db, requestId: pending.request.id });
    assert.equal(row.status, "outcome_unknown");
    assert.equal(row.decidedBy, ADMIN_A);
    assert.equal(row.decision, "approve");
  });

  it("leaves an unexpired deciding lease in flight", async () => {
    const pending = await record(db);
    await leases.beginIdempotencyLease({
      db,
      scope: queue.JOIN_REQUEST_DECISION_SCOPE,
      key: pending.request.id,
      owner: "holder",
      leaseMs: 30_000,
      now: NOW,
    });
    await db.run(
      `UPDATE gb_join_requests SET status = 'deciding', decision = 'approve', decided_by = :actor WHERE id = :id`,
      { ":actor": ADMIN_A, ":id": pending.request.id },
    );
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      declineChatJoinRequest: async () => true,
    });
    const result = await decide(db, apiInjected, {
      requestId: pending.request.id,
      actorId: ADMIN_B,
      decision: "decline",
      owner: "other",
    });
    assert.equal(result.reason, "decision_in_flight");
    assert.equal(calls.some((call) => call.method === "declineChatJoinRequest"), false);
    const row = await queue.getJoinRequest({ db, requestId: pending.request.id });
    assert.equal(row.status, "deciding");
  });
});

describe("reconciliation", () => {
  it("does not call the Bot API and lets not_applied decide once more", async () => {
    const pending = await record(db);
    const { apiInjected, calls } = fakeApi({
      getChatMember: async (params) => {
        if (params.user_id === MEMBER_ID) return { status: "member" };
        return adminMember();
      },
      approveChatJoinRequest: async () => {
        throw Object.assign(new Error("bad gateway"), { code: 502, description: "Bad Gateway" });
      },
    });
    await decide(db, apiInjected, { requestId: pending.request.id, owner: "mod-unknown" });
    const refused = await queue.reconcileJoinOutcome({
      db,
      apiInjected,
      requestId: pending.request.id,
      actorId: MEMBER_ID,
      resolution: "not_applied",
      now: NOW,
    });
    assert.equal(refused.refused, true);
    assert.equal((await queue.getJoinRequest({ db, requestId: pending.request.id })).status, "outcome_unknown");

    const held = await queue.reconcileJoinOutcome({
      db,
      apiInjected,
      requestId: pending.request.id,
      actorId: ADMIN_A,
      resolution: "approved",
      now: NOW,
    });
    assert.equal(held.ok, true);
    assert.equal(held.calledApi, false);
    assert.equal(held.request.status, "approved");
    assert.equal(calls.filter((call) => call.method === "approveChatJoinRequest").length, 1);

    await db.run(
      `UPDATE gb_join_requests
       SET status = 'outcome_unknown', open_key = :open_key, decision = 'approve', decided_by = :actor
       WHERE id = :id`,
      { ":open_key": `${CHAT_ID}:${USER_ID}`, ":actor": ADMIN_A, ":id": pending.request.id },
    );
    const released = await queue.reconcileJoinOutcome({
      db,
      apiInjected,
      requestId: pending.request.id,
      actorId: ADMIN_A,
      resolution: "not_applied",
      now: NOW,
    });
    assert.equal(released.request.status, "pending");
    assert.equal(released.request.openKey, `${CHAT_ID}:${USER_ID}`);
    const lease = await db.get(
      `SELECT status FROM gb_idempotency WHERE scope = :scope AND idem_key = :key`,
      { ":scope": queue.JOIN_REQUEST_DECISION_SCOPE, ":key": pending.request.id },
    );
    assert.equal(lease, null);

    calls.length = 0;
    const { apiInjected: retryApi, calls: retryCalls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => true,
    });
    const retried = await decide(db, retryApi, { requestId: pending.request.id, owner: "mod-retry" });
    assert.equal(retried.won, true);
    assert.equal(retried.request.status, "approved");
    assert.equal(retryCalls.filter((call) => call.method === "approveChatJoinRequest").length, 1);
  });

  it("requires confirmStuckClaim before resolving a deciding row", async () => {
    const pending = await record(db);
    await db.run(
      `UPDATE gb_join_requests SET status = 'deciding', decision = 'approve', decided_by = :actor WHERE id = :id`,
      { ":actor": ADMIN_A, ":id": pending.request.id },
    );
    const { apiInjected, calls } = fakeApi({
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => true,
    });
    const blocked = await queue.reconcileJoinOutcome({
      db,
      apiInjected,
      requestId: pending.request.id,
      actorId: ADMIN_A,
      resolution: "declined",
      now: NOW,
    });
    assert.equal(blocked.reason, "decision_in_flight");
    const resolved = await queue.reconcileJoinOutcome({
      db,
      apiInjected,
      requestId: pending.request.id,
      actorId: ADMIN_A,
      resolution: "declined",
      confirmStuckClaim: true,
      now: NOW,
    });
    assert.equal(resolved.request.status, "declined");
    assert.equal(calls.some((call) => call.method === "approveChatJoinRequest"), false);
    assert.equal(calls.some((call) => call.method === "declineChatJoinRequest"), false);
  });
});

describe("callback route", () => {
  it("encodes a 64-byte callback and refuses a non-admin press", async () => {
    const pending = await record(db);
    const approveData = queue.encodeJoinDecision(pending.request.id, "approve");
    const declineData = queue.encodeJoinDecision(pending.request.id, "decline");
    assert.equal(routerMod.validateCallbackData(approveData).ok, true);
    assert.equal(routerMod.validateCallbackData(declineData).ok, true);
    assert.equal(routerMod.utf8ByteLength(approveData) <= 64, true);
    assert.deepEqual(queue.decodeJoinDecision(routerMod.decodeCallbackData(approveData).payload), {
      decision: "approve",
      requestId: pending.request.id,
    });
    assert.throws(() => queue.encodeJoinDecision("x".repeat(80), "approve"), /requestId/);
    const keyboard = queue.joinRequestKeyboard(pending.request.id);
    assert.equal(keyboard.inline_keyboard[0][0].callback_data, approveData);
    assert.equal(keyboard.inline_keyboard[0][1].callback_data, declineData);

    const { apiInjected, calls } = fakeApi({
      answerCallbackQuery: async () => true,
      getChatMember: async (params) => {
        if (params.user_id === MEMBER_ID) return { status: "member" };
        return adminMember();
      },
      approveChatJoinRequest: async () => true,
    });
    const callbackRouter = routerMod.createCallbackRouter({ apiInjected });
    queue.registerJoinRequestRoute(callbackRouter, { db, apiInjected, staffChatId: STAFF_CHAT });

    const denied = await callbackRouter.handle({
      id: "cq-member",
      from: { id: MEMBER_ID, is_bot: false, first_name: "Pat" },
      data: approveData,
      message: { message_id: 1, chat: { id: STAFF_CHAT, type: "supergroup" } },
    });
    assert.equal(denied.handled, true);
    assert.equal(denied.result.reason, "not_admin");
    assert.equal((await queue.getJoinRequest({ db, requestId: pending.request.id })).status, "pending");

    const wrongChat = await callbackRouter.handle({
      id: "cq-chat",
      from: { id: ADMIN_A, is_bot: false, first_name: "Mod" },
      data: approveData,
      message: { message_id: 2, chat: { id: CHAT_ID, type: "supergroup" } },
    });
    assert.equal(wrongChat.result.reason, "staff_chat_mismatch");
    assert.equal(calls.some((call) => call.method === "approveChatJoinRequest"), false);

    const allowed = await callbackRouter.handle({
      id: "cq-admin",
      from: { id: ADMIN_A, is_bot: false, first_name: "Mod" },
      data: approveData,
      message: { message_id: 3, chat: { id: STAFF_CHAT, type: "supergroup" } },
    });
    assert.equal(allowed.result.won, true);
    assert.equal(allowed.result.request.status, "approved");
    const answers = calls.filter((call) => call.method === "answerCallbackQuery");
    assert.equal(answers.length, 3);
    assert.match(answers[0].params.text, /can't decide/);
    assert.equal(answers[0].params.show_alert, true);
    assert.equal(answers[2].params.text, "Approved");
    const approved = calls.filter((call) => call.method === "approveChatJoinRequest");
    assert.equal(approved.length, 1);
    assert.equal(approved[0].params.chat_id, CHAT_ID);
  });

  it("rejects a forged payload and an unknown request without a decision call", async () => {
    const { apiInjected, calls } = fakeApi({
      answerCallbackQuery: async () => true,
      getChatMember: async () => adminMember(),
      approveChatJoinRequest: async () => true,
    });
    const forged = await queue.handleJoinRequestCallback({
      db,
      apiInjected,
      query: { id: "cq-bad", from: { id: ADMIN_A, is_bot: false }, message: { chat: { id: STAFF_CHAT } } },
      payload: "nope",
      answer: async () => {},
      staffChatId: STAFF_CHAT,
    });
    assert.equal(forged.reason, "invalid_payload");
    const missing = await queue.handleJoinRequestCallback({
      db,
      apiInjected,
      query: { id: "cq-missing", from: { id: ADMIN_A, is_bot: false }, message: { chat: { id: STAFF_CHAT } } },
      payload: "a|missingrequest",
      answer: async () => {},
      staffChatId: STAFF_CHAT,
    });
    assert.equal(missing.reason, "not_found");
    assert.equal(calls.some((call) => call.method === "getChatMember"), false);
    assert.equal(calls.some((call) => call.method === "approveChatJoinRequest"), false);
  });
});
