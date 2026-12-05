import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, rmSync, readdirSync, copyFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it, before, after, beforeEach } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(root, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const BLOCK_IDS = ["admin-acl", "operation-journal", "warn-ladder"];

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-warn-ladder-"));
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
  return { dir, lib };
}

/**
 * Compile minimal DDL from gbOpJournal + WARN_LADDER_DDL so tests run against real SQLite.
 */
const OP_JOURNAL_DDL = `
CREATE TABLE IF NOT EXISTS gb_op_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gb_op_journal_created ON gb_op_journal (created_at);
`;

class BotApiError extends Error {
  /**
   * @param {string} method
   * @param {number} code
   * @param {string} description
   */
  constructor(method, code, description) {
    super(description);
    this.name = "BotApiError";
    this.method = method;
    this.code = code;
    this.description = description;
  }
}

/**
 * @param {Record<string, Function>} impl
 */
function fakeApi(impl = {}) {
  /** @type {{ method: string, params: object }[]} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") return impl[method](params, calls);
    throw new BotApiError(method, 400, `Unexpected API call: ${method}`);
  };
  return { apiInjected, calls };
}

/**
 * Standard group roster helper for getChatMember.
 * @param {Record<number, object>} roles
 */
function rosterApi(roles, extra = {}) {
  return fakeApi({
    getChatMember: async ({ user_id }) => {
      if (roles[user_id]) return roles[user_id];
      return {
        status: "member",
        user: { id: user_id, is_bot: false, first_name: `User${user_id}` },
      };
    },
    restrictChatMember: async () => true,
    banChatMember: async () => true,
    unbanChatMember: async () => true,
    ...extra,
  });
}

/** @type {string} */
let scratchDir;
/** @type {typeof import("../registry/warn-ladder/files/tgcloud/lib/gramblocks/warn-ladder.js")} */
let warnLadder;
/** @type {typeof import("../registry/operation-journal/files/tgcloud/lib/gramblocks/operation-journal.js")} */
let opJournal;
/** @type {string} */
let warnDdl;

before(async () => {
  const assembled = assembleInstallLayout();
  scratchDir = assembled.dir;
  const load = async (name) => import(pathToFileURL(join(assembled.lib, name)).href);
  warnLadder = await load("warn-ladder.js");
  opJournal = await load("operation-journal.js");
  warnDdl = (
    await import(
      pathToFileURL(join(REGISTRY, "warn-ladder/files/tgcloud/lib/gramblocks/warn-ladder-schema.js")).href
    )
  ).WARN_LADDER_DDL;
});

after(() => {
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(OP_JOURNAL_DDL);
  db.exec(warnDdl);
});

describe("warn-ladder manifest and schema", () => {
  it("declares community category, admin-acl and operation-journal deps, and gb_ tables", async () => {
    const manifest = JSON.parse(readFileSync(join(REGISTRY, "warn-ladder/block.json"), "utf8"));
    assert.equal(manifest.id, "warn-ladder");
    assert.equal(manifest.category, "community");
    assert.deepEqual(manifest.dependencies, ["admin-acl", "operation-journal"]);
    assert.deepEqual(manifest.verification, ["local"]);

    const schema = await import(
      pathToFileURL(join(REGISTRY, "warn-ladder/files/tgcloud/lib/gramblocks/warn-ladder-schema.js")).href
    );
    for (const sym of ["gbWarnRules", "gbWarnStates", "gbWarnStrikes"]) {
      assert.ok(schema[sym], `missing schema export ${sym}`);
      assert.match(schema[sym].__table, /^gb_/);
    }
  });
});

describe("warn-ladder access control: non-admin cannot warn", () => {
  it("denies member, restricted, left, kicked, and admin without can_restrict_members", async () => {
    const { apiInjected, calls } = rosterApi({
      10: { status: "member", user: { id: 10, is_bot: false, first_name: "Mem" } },
      11: { status: "restricted", is_member: true, user: { id: 11, is_bot: false, first_name: "Rest" } },
      12: { status: "left", user: { id: 12, is_bot: false, first_name: "Left" } },
      13: { status: "kicked", user: { id: 13, is_bot: false, first_name: "Kick" } },
      14: {
        status: "administrator",
        can_delete_messages: true,
        can_restrict_members: false,
        user: { id: 14, is_bot: false, first_name: "LimitedMod" },
      },
      99: { status: "member", user: { id: 99, is_bot: false, first_name: "Target" } },
    });

    for (const [actorId, expectedReason] of [
      [10, "not_admin"],
      [11, "not_admin"],
      [12, "not_admin"],
      [13, "not_admin"],
      [14, "missing_can_restrict_members"],
    ]) {
      const res = await warnLadder.warnUser({
        db,
        apiInjected,
        chatId: -1001,
        actorId,
        targetUserId: 99,
        reason: "spam",
        now: 1000,
      });
      assert.equal(res.ok, false);
      assert.equal(res.warned, false);
      assert.equal(res.punished, false);
      assert.equal(res.reason, expectedReason);
    }

    const state = await warnLadder.getWarns({ db, chatId: -1001, userId: 99 });
    assert.equal(state.activeCount, 0);
    assert.equal(state.strikes.length, 0);
    assert.equal((await opJournal.listOperations({ db })).length, 0);
    assert.equal(calls.some((c) => c.method !== "getChatMember"), false);
  });

  it("fails closed when getChatMember for actor errors or returns empty", async () => {
    const failing = fakeApi({
      getChatMember: async () => {
        throw new BotApiError("getChatMember", 403, "Forbidden: bot was kicked from the supergroup chat");
      },
    });
    const apiDenied = await warnLadder.warnUser({
      db,
      apiInjected: failing.apiInjected,
      chatId: -1001,
      actorId: 1,
      targetUserId: 99,
      now: 1000,
    });
    assert.equal(apiDenied.ok, false);
    assert.equal(apiDenied.warned, false);
    assert.equal(apiDenied.reason, "api_error");
    assert.equal(apiDenied.error_code, 403);

    const empty = fakeApi({ getChatMember: async () => null });
    const emptyDenied = await warnLadder.warnUser({
      db,
      apiInjected: empty.apiInjected,
      chatId: -1001,
      actorId: 1,
      targetUserId: 99,
      now: 1000,
    });
    assert.equal(emptyDenied.ok, false);
    assert.equal(emptyDenied.reason, "empty_member");
  });

  it("gates setWarnRule, pardonLastWarn, resetWarns, and reconcilePunishment on admin rights", async () => {
    const { apiInjected } = rosterApi({
      10: { status: "member" },
      1: { status: "creator" },
    });

    const ruleDenied = await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -1001,
      actorId: 10,
      threshold: 2,
      mode: "ban",
    });
    assert.equal(ruleDenied.ok, false);
    assert.equal(ruleDenied.reason, "not_admin");

    const pardonDenied = await warnLadder.pardonLastWarn({
      db,
      apiInjected,
      chatId: -1001,
      actorId: 10,
      targetUserId: 99,
    });
    assert.equal(pardonDenied.ok, false);
    assert.equal(pardonDenied.pardoned, false);

    const resetDenied = await warnLadder.resetWarns({
      db,
      apiInjected,
      chatId: -1001,
      actorId: 10,
      targetUserId: 99,
    });
    assert.equal(resetDenied.ok, false);
    assert.equal(resetDenied.reset, false);

    const reconcileDenied = await warnLadder.reconcilePunishment({
      db,
      apiInjected,
      chatId: -1001,
      actorId: 10,
      targetUserId: 99,
      resolution: "punished",
    });
    assert.equal(reconcileDenied.ok, false);
    assert.equal(reconcileDenied.reason, "not_admin");
  });
});

describe("warn-ladder target protection: chat admin is not a target", () => {
  it("refuses to warn creator or any administrator, even with zero extra rights", async () => {
    const { apiInjected, calls } = rosterApi({
      1: { status: "creator" },
      2: { status: "administrator", can_restrict_members: true },
      3: { status: "administrator", can_restrict_members: false, can_delete_messages: false },
    });

    for (const [actorId, targetUserId] of [
      [2, 1],
      [1, 2],
      [2, 3],
    ]) {
      const res = await warnLadder.warnUser({
        db,
        apiInjected,
        chatId: -1002,
        actorId,
        targetUserId,
        reason: "bad",
        now: 1000,
      });
      assert.equal(res.ok, false);
      assert.equal(res.warned, false);
      assert.equal(res.punished, false);
      assert.equal(res.reason, "target_is_admin");
      assert.equal((await warnLadder.getWarns({ db, chatId: -1002, userId: targetUserId })).activeCount, 0);
    }

    const selfWarn = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -1002,
      actorId: 2,
      targetUserId: 2,
      now: 1000,
    });
    assert.equal(selfWarn.ok, false);
    assert.equal(selfWarn.reason, "cannot_warn_self");
    assert.equal(calls.some((c) => c.method !== "getChatMember"), false);
  });

  it("fails closed when getChatMember for target fails", async () => {
    const { apiInjected } = fakeApi({
      getChatMember: async ({ user_id }) => {
        if (user_id === 1) return { status: "creator" };
        throw new BotApiError("getChatMember", 400, "Bad Request: user not found");
      },
    });
    const res = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -1002,
      actorId: 1,
      targetUserId: 777,
      now: 1000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.warned, false);
    assert.equal(res.punished, false);
    assert.equal(res.reason, "target_api_error");
    assert.equal(res.error_code, 400);
    assert.equal((await warnLadder.getWarns({ db, chatId: -1002, userId: 777 })).activeCount, 0);
  });
});

describe("warn-ladder threshold & single punishment guarantee", () => {
  it("two concurrent warnings that cross the threshold punish exactly once", async () => {
    let punishDelayResolve;
    const punishGate = new Promise((resolve) => {
      punishDelayResolve = resolve;
    });
    let punishCalls = 0;

    const { apiInjected, calls } = rosterApi(
      {
        1: { status: "administrator", can_restrict_members: true },
        2: { status: "creator" },
      },
      {
        restrictChatMember: async () => {
          punishCalls += 1;
          await punishGate;
          return true;
        },
      },
    );

    await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -2001,
      actorId: 1,
      threshold: 3,
      mode: "mute",
      durationSec: 3600,
      resetOnPunish: true,
      now: 1000,
    });

    // Bring user 50 to 2/3 warnings.
    const w1 = await warnLadder.warnUser({ db, apiInjected, chatId: -2001, actorId: 1, targetUserId: 50, reason: "first", now: 1001 });
    const w2 = await warnLadder.warnUser({ db, apiInjected, chatId: -2001, actorId: 2, targetUserId: 50, reason: "second", now: 1002 });
    assert.equal(w1.activeCount, 1);
    assert.equal(w1.punished, false);
    assert.equal(w2.activeCount, 2);
    assert.equal(w2.punished, false);

    // Fire two concurrent warnings at 2/3 that both cross threshold 3.
    const concurrentPromise = Promise.all([
      warnLadder.warnUser({ db, apiInjected, chatId: -2001, actorId: 1, targetUserId: 50, reason: "race A", now: 2000 }),
      warnLadder.warnUser({ db, apiInjected, chatId: -2001, actorId: 2, targetUserId: 50, reason: "race B", now: 2000 }),
    ]);

    // Give the event loop a tick for both to reach SQL/punish before releasing the Bot API call.
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(punishCalls, 1, "only one concurrent winner may invoke restrictChatMember");
    punishDelayResolve();

    const [resA, resB] = await concurrentPromise;
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.equal(resA.warned, true);
    assert.equal(resB.warned, true);

    const punishedCount = [resA, resB].filter((r) => r.punished).length;
    assert.equal(punishedCount, 1, "exactly one call must report punished=true");

    const restrictCalls = calls.filter((c) => c.method === "restrictChatMember");
    assert.equal(restrictCalls.length, 1);
    assert.equal(restrictCalls[0].params.chat_id, -2001);
    assert.equal(restrictCalls[0].params.user_id, 50);
    assert.equal(restrictCalls[0].params.until_date, Math.floor(2000 / 1000) + 3600);
    assert.equal(restrictCalls[0].params.permissions.can_send_messages, false);

    const after = await warnLadder.getWarns({ db, chatId: -2001, userId: 50, includeCleared: true });
    assert.equal(after.activeCount, 0);
    assert.equal(after.totalCount, 4);
    assert.equal(after.strikes.length, 4);
    assert.ok(after.strikes.every((s) => s.status === "consumed"));

    const punishEvents = await opJournal.listOperations({ db, action: "warn.punish" });
    assert.equal(punishEvents.length, 1);
  });

  it("two warnings that cross threshold with resetOnPunish=false punish once and do not re-punish on 3rd warn", async () => {
    const { apiInjected, calls } = rosterApi({
      1: { status: "creator" },
    });

    await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -2002,
      actorId: 1,
      threshold: 2,
      mode: "ban",
      durationSec: null,
      resetOnPunish: false,
      now: 1000,
    });

    const r1 = await warnLadder.warnUser({ db, apiInjected, chatId: -2002, actorId: 1, targetUserId: 60, now: 1001 });
    assert.equal(r1.punished, false);
    assert.equal(r1.activeCount, 1);

    const r2 = await warnLadder.warnUser({ db, apiInjected, chatId: -2002, actorId: 1, targetUserId: 60, now: 1002 });
    assert.equal(r2.punished, true);
    assert.equal(r2.punishStatus, "punished");
    assert.equal(r2.activeCount, 2);

    // 3rd warning also exceeds threshold=2, but user was already punished in this cycle.
    const r3 = await warnLadder.warnUser({ db, apiInjected, chatId: -2002, actorId: 1, targetUserId: 60, now: 1003 });
    assert.equal(r3.ok, true);
    assert.equal(r3.warned, true);
    assert.equal(r3.punished, false);
    assert.equal(r3.punishStatus, "punished");
    assert.equal(r3.activeCount, 3);

    const bans = calls.filter((c) => c.method === "banChatMember");
    assert.equal(bans.length, 1);
    assert.equal(bans[0].params.until_date, undefined);
  });

  it("sequential two warnings cross threshold=2 and punish once; a third warning starts a fresh cycle", async () => {
    const { apiInjected, calls } = rosterApi({
      1: { status: "creator" },
    });

    await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -2003,
      actorId: 1,
      threshold: 2,
      mode: "kick",
      resetOnPunish: true,
      now: 1000,
    });

    const w1 = await warnLadder.warnUser({ db, apiInjected, chatId: -2003, actorId: 1, targetUserId: 70, now: 1001 });
    const w2 = await warnLadder.warnUser({ db, apiInjected, chatId: -2003, actorId: 1, targetUserId: 70, now: 1002 });
    const w3 = await warnLadder.warnUser({ db, apiInjected, chatId: -2003, actorId: 1, targetUserId: 70, now: 1003 });

    assert.equal(w1.punished, false);
    assert.equal(w2.punished, true);
    assert.equal(w2.action, "kick");
    assert.equal(w2.activeCount, 0);
    assert.equal(w3.punished, false);
    assert.equal(w3.activeCount, 1);

    assert.equal(calls.filter((c) => c.method === "banChatMember").length, 1);
    const unbans = calls.filter((c) => c.method === "unbanChatMember");
    assert.equal(unbans.length, 1);
    assert.equal(unbans[0].params.only_if_banned, true);
  });
});

describe("warn-ladder idempotency, failure handling, pardon, reset, and persistence", () => {
  it("deduplicates eventId replays without incrementing strikes or double-punishing", async () => {
    const { apiInjected, calls } = rosterApi({ 1: { status: "creator" } });
    await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -3001,
      actorId: 1,
      threshold: 2,
      mode: "ban",
      now: 1000,
    });

    await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -3001,
      actorId: 1,
      targetUserId: 80,
      eventId: "update:100",
      now: 1001,
    });

    const [a, b] = await Promise.all([
      warnLadder.warnUser({
        db,
        apiInjected,
        chatId: -3001,
        actorId: 1,
        targetUserId: 80,
        eventId: "update:101",
        now: 1002,
      }),
      warnLadder.warnUser({
        db,
        apiInjected,
        chatId: -3001,
        actorId: 1,
        targetUserId: 80,
        eventId: "update:101",
        now: 1002,
      }),
    ]);

    assert.equal([a, b].filter((r) => r.warned).length, 1);
    assert.equal([a, b].filter((r) => r.replayed).length, 1);
    assert.equal(calls.filter((c) => c.method === "banChatMember").length, 1);

    const replay = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -3001,
      actorId: 1,
      targetUserId: 80,
      eventId: "update:101",
      now: 1003,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.warned, false);
    assert.equal(replay.punished, false);
    assert.equal(calls.filter((c) => c.method === "banChatMember").length, 1);
  });

  it("classifies 4xx refusal as failed and 5xx/transport error as outcome_unknown without auto-retry", async () => {
    let failCode = 400;
    const { apiInjected, calls } = rosterApi(
      { 1: { status: "creator" } },
      {
        restrictChatMember: async () => {
          if (failCode === 400) {
            throw new BotApiError("restrictChatMember", 400, "Bad Request: not enough rights");
          }
          throw new Error("socket hang up");
        },
      },
    );

    await warnLadder.setWarnRule({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      threshold: 1,
      mode: "mute",
      now: 1000,
    });

    const refused = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      targetUserId: 81,
      now: 1001,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.warned, true);
    assert.equal(refused.punished, false);
    assert.equal(refused.punishStatus, "failed");
    assert.equal(refused.error_code, 400);

    // Subsequent warning does not auto-retry Bot API while punishStatus is failed.
    const followUp = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      targetUserId: 81,
      now: 1002,
    });
    assert.equal(followUp.ok, true);
    assert.equal(followUp.punished, false);
    assert.equal(followUp.punishStatus, "failed");
    assert.equal(calls.filter((c) => c.method === "restrictChatMember").length, 1);

    // 5xx/network failure on another user becomes outcome_unknown.
    failCode = 0;
    const unknown = await warnLadder.warnUser({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      targetUserId: 82,
      now: 1003,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.warned, true);
    assert.equal(unknown.punished, false);
    assert.equal(unknown.punishStatus, "outcome_unknown");

    // Reconcile outcome_unknown as punished without calling Bot API.
    const callCountBefore = calls.length;
    const reconciled = await warnLadder.reconcilePunishment({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      targetUserId: 82,
      resolution: "punished",
      now: 1004,
    });
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.state.punishStatus, "none");
    assert.equal(reconciled.state.activeCount, 0);
    assert.equal(
      calls.slice(callCountBefore).some((c) => c.method !== "getChatMember"),
      false,
      "reconcilePunishment must never call Bot API punishment",
    );

    const reconcileNotPunished = await warnLadder.reconcilePunishment({
      db,
      apiInjected,
      chatId: -3002,
      actorId: 1,
      targetUserId: 81,
      resolution: "not_punished",
      now: 1005,
    });
    assert.equal(reconcileNotPunished.ok, true);
    assert.equal(reconcileNotPunished.state.punishStatus, "none");
    assert.equal(reconcileNotPunished.state.activeCount, 2);
  });

  it("pardons atomically, resets active warns, and isolates state by chat and cold SQLite reopen", async () => {
    const { apiInjected } = rosterApi({ 1: { status: "creator" } });
    const file = join(scratchDir, "warn-persist.sqlite");
    const first = createSdkStyleDb(file);
    first.exec(OP_JOURNAL_DDL);
    first.exec(warnDdl);

    await warnLadder.warnUser({ db: first, apiInjected, chatId: -4001, actorId: 1, targetUserId: 90, reason: "s1", now: 10 });
    await warnLadder.warnUser({ db: first, apiInjected, chatId: -4001, actorId: 1, targetUserId: 90, reason: "s2", now: 11 });
    // Separate chat for the same user stays isolated.
    await warnLadder.warnUser({ db: first, apiInjected, chatId: -4002, actorId: 1, targetUserId: 90, reason: "other chat", now: 12 });

    const [p1, p2] = await Promise.all([
      warnLadder.pardonLastWarn({ db: first, apiInjected, chatId: -4001, actorId: 1, targetUserId: 90, now: 13 }),
      warnLadder.pardonLastWarn({ db: first, apiInjected, chatId: -4001, actorId: 1, targetUserId: 90, now: 13 }),
    ]);
    assert.equal(p1.pardoned, true);
    assert.equal(p2.pardoned, true);
    assert.notEqual(p1.strike.id, p2.strike.id);
    assert.equal((await warnLadder.getWarns({ db: first, chatId: -4001, userId: 90 })).activeCount, 0);
    assert.equal((await warnLadder.getWarns({ db: first, chatId: -4002, userId: 90 })).activeCount, 1);

    const noActive = await warnLadder.pardonLastWarn({ db: first, apiInjected, chatId: -4001, actorId: 1, targetUserId: 90, now: 14 });
    assert.equal(noActive.ok, true);
    assert.equal(noActive.pardoned, false);
    assert.equal(noActive.reason, "no_active_warns");

    // Reopen cold from disk and verify chat -4002 strike survived and resetWarns clears it.
    const second = createSdkStyleDb(file);
    const reloaded = await warnLadder.getWarns({ db: second, chatId: -4002, userId: 90 });
    assert.equal(reloaded.activeCount, 1);
    assert.equal(reloaded.strikes[0].reason, "other chat");

    const reset = await warnLadder.resetWarns({ db: second, apiInjected, chatId: -4002, actorId: 1, targetUserId: 90, now: 20 });
    assert.equal(reset.ok, true);
    assert.equal(reset.clearedCount, 1);
    assert.equal((await warnLadder.getWarns({ db: second, chatId: -4002, userId: 90 })).activeCount, 0);

    const journal = await opJournal.listOperations({ db: second, limit: 20 });
    assert.ok(journal.some((entry) => entry.action === "warn.strike"));
    assert.ok(journal.some((entry) => entry.action === "warn.pardon"));
    assert.ok(journal.some((entry) => entry.action === "warn.reset"));
  });

  it("validates rule options and input boundaries", async () => {
    const { apiInjected } = rosterApi({ 1: { status: "creator" } });

    await assert.rejects(
      () => warnLadder.setWarnRule({ db, apiInjected, chatId: -5001, actorId: 1, threshold: 0, mode: "mute" }),
      /threshold/,
    );
    await assert.rejects(
      () => warnLadder.setWarnRule({ db, apiInjected, chatId: -5001, actorId: 1, threshold: 3, mode: "invalid" }),
      /mode/,
    );
    await assert.rejects(
      () => warnLadder.setWarnRule({ db, apiInjected, chatId: -5001, actorId: 1, threshold: 3, mode: "mute", durationSec: 10 }),
      /durationSec/,
    );
    await assert.rejects(
      () => warnLadder.setWarnRule({ db, apiInjected, chatId: -5001, actorId: 1, threshold: 3, mode: "kick", durationSec: 60 }),
      /durationSec/,
    );

    const missingApi = await warnLadder.warnUser({ db, chatId: -5001, actorId: 1, targetUserId: 2 });
    assert.equal(missingApi.ok, false);
    assert.equal(missingApi.reason, "missing_api");

    const badTarget = await warnLadder.warnUser({ db, apiInjected, chatId: -5001, actorId: 1, targetUserId: -5 });
    assert.equal(badTarget.ok, false);
    assert.equal(badTarget.reason, "invalid_target_user_id");
  });
});
