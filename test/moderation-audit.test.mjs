/**
 * Independent proof for moderation fixes:
 * durable support/report ids across SQLite store restarts, lock and blocklist
 * adapters, BotApiError.code with legacy error_code, and entity-aware locks.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, rmSync, readdirSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { describe, it, before, after } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(root, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const BLOCK_IDS = [
  "callback-router",
  "html-format",
  "admin-acl",
  "required-channel-join",
  "mod-locks",
  "mod-blocklist",
  "mod-report",
  "support-desk",
];

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-moderation-audit-"));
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
 * @param {string} filename
 */
function openFileDb(filename) {
  const sqlite = new DatabaseSync(filename);
  sqlite.exec("PRAGMA foreign_keys = OFF");

  /**
   * @param {Record<string, unknown>} [params]
   */
  function bindArgs(params) {
    if (!params) return [];
    return [params];
  }

  return {
    /**
     * @param {string} sqlText
     */
    exec(sqlText) {
      sqlite.exec(sqlText);
    },
    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async run(query, params) {
      const stmt = sqlite.prepare(query);
      const args = bindArgs(params);
      if (/\breturning\b/i.test(query)) {
        const rows = stmt.all(...args).map((row) => ({ ...row }));
        return {
          rowsAffected: rows.length,
          lastInsertRowid: Number(rows[0]?.id ?? 0),
          rows,
        };
      }
      const result = stmt.run(...args);
      return {
        rowsAffected: Number(result.changes ?? 0),
        lastInsertRowid: Number(result.lastInsertRowid ?? 0),
        rows: [],
      };
    },
    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async get(query, params) {
      const row = sqlite.prepare(query).get(...bindArgs(params));
      return row ? { ...row } : null;
    },
    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async all(query, params) {
      return sqlite.prepare(query).all(...bindArgs(params)).map((row) => ({ ...row }));
    },
    close() {
      sqlite.close();
    },
  };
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
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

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

/** @type {string} */
let scratchDir;
/** @type {string} */
let assembledLib;
/** @type {typeof import("../registry/support-desk/files/tgcloud/lib/gramblocks/support-desk.js")} */
let supportDesk;
/** @type {typeof import("../registry/mod-report/files/tgcloud/lib/gramblocks/mod-report.js")} */
let modReport;
/** @type {typeof import("../registry/mod-locks/files/tgcloud/lib/gramblocks/mod-locks.js")} */
let modLocks;
/** @type {typeof import("../registry/mod-blocklist/files/tgcloud/lib/gramblocks/mod-blocklist.js")} */
let modBlocklist;
/** @type {typeof import("../registry/admin-acl/files/tgcloud/lib/gramblocks/admin-acl.js")} */
let adminAcl;
/** @type {typeof import("../registry/required-channel-join/files/tgcloud/lib/gramblocks/required-channel-join.js")} */
let channelJoin;
/** @type {typeof import("../registry/callback-router/files/tgcloud/lib/gramblocks/callback-router.js")} */
let callbackRouter;
/** @type {string} */
let supportDdl;
/** @type {string} */
let reportDdl;
/** @type {string} */
let locksDdl;
/** @type {string} */
let blocklistDdl;

before(async () => {
  const assembled = assembleInstallLayout();
  scratchDir = assembled.dir;
  assembledLib = assembled.lib;
  const load = async (name) => import(pathToFileURL(join(assembledLib, name)).href);
  supportDesk = await load("support-desk.js");
  modReport = await load("mod-report.js");
  modLocks = await load("mod-locks.js");
  modBlocklist = await load("mod-blocklist.js");
  adminAcl = await load("admin-acl.js");
  channelJoin = await load("required-channel-join.js");
  callbackRouter = await load("callback-router.js");

  const loadSchema = (rel) => import(pathToFileURL(join(REGISTRY, rel)).href);
  supportDdl = (await loadSchema("support-desk/files/tgcloud/lib/gramblocks/support-desk-schema.js")).SUPPORT_DESK_DDL;
  reportDdl = (await loadSchema("mod-report/files/tgcloud/lib/gramblocks/mod-report-schema.js")).MOD_REPORT_DDL;
  locksDdl = (await loadSchema("mod-locks/files/tgcloud/lib/gramblocks/mod-locks-schema.js")).MOD_LOCKS_DDL;
  blocklistDdl = (await loadSchema("mod-blocklist/files/tgcloud/lib/gramblocks/mod-blocklist-schema.js")).MOD_BLOCKLIST_DDL;
});

after(() => {
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

/**
 * @param {string} filename
 */
function openModerationDb(filename) {
  const db = openFileDb(filename);
  db.exec(supportDdl);
  db.exec(reportDdl);
  db.exec(locksDdl);
  db.exec(blocklistDdl);
  return db;
}

describe("sqlite multi-store restart", () => {
  it("keeps legacy support and report rows and mints new ids after a cold reopen", async () => {
    const file = join(scratchDir, "moderation.sqlite");
    const first = openModerationDb(file);
    await first.run(
      `INSERT INTO gb_mod_reports (
         id, event_id, chat_id, staff_chat_id, reporter_id, target_user_id, target_message_id,
         reason, status, notified, created_at
       ) VALUES (
         'r1', 'legacy:report', -200, -900, 11, NULL, NULL, 'legacy report', 'open', 1, 10
       )`,
    );
    await first.run(
      `INSERT INTO gb_support_tickets (
         id, user_id, staff_chat_id, message_thread_id, status, open_key, created_at
       ) VALUES ('t1', 44, -700, 42, 'open', '-700:44', 10)`,
    );

    const reportsA = modReport.createSqliteReportStore(first);
    const reportsB = modReport.createSqliteReportStore(first);
    const createdA = await reportsA.create({
      chatId: -200,
      staffChatId: -900,
      reporterId: 11,
      reason: "from store A",
      createdAt: 20,
    });
    const createdB = await reportsB.create({
      chatId: -200,
      staffChatId: -900,
      reporterId: 12,
      reason: "from store B",
      createdAt: 21,
    });
    assert.notEqual(createdA.id, createdB.id);
    assert.notEqual(createdA.id, "r1");
    assert.notEqual(createdB.id, "r1");
    assert.match(createdA.id, /^r[0-9a-z]+$/);
    const callbackData = callbackRouter.encodeCallbackData("rpt", `c|${createdA.id}`);
    assert.ok(new TextEncoder().encode(callbackData).byteLength <= 64);

    const legacyBefore = await reportsA.get("r1");
    assert.equal(legacyBefore?.reason, "legacy report");
    assert.equal(legacyBefore?.createdAt, 10);
    await assert.rejects(
      () =>
        reportsB.create({
          id: "r1",
          eventId: "other-event",
          chatId: -200,
          staffChatId: -900,
          reporterId: 11,
          reason: "overwrite",
          createdAt: 99,
        }),
      /UNIQUE constraint failed: gb_mod_reports\.id/,
    );
    assert.equal((await reportsA.get("r1"))?.reason, "legacy report");

    const replay = await reportsB.createOnce({
      chatId: -200,
      staffChatId: -900,
      reporterId: 11,
      reason: "ignored",
      createdAt: 30,
      eventId: "legacy:report",
      status: "open",
      notified: false,
    });
    assert.equal(replay.created, false);
    assert.equal(replay.report.id, "r1");

    let topics = 0;
    const { apiInjected } = fakeApi({
      createForumTopic: async ({ name }) => {
        topics += 1;
        return { message_thread_id: 500 + topics, name, icon_color: 0 };
      },
      sendMessage: async () => ({ message_id: 1 }),
      getChatMember: async () => ({ status: "creator", user: { id: 1, is_bot: false, first_name: "Owner" } }),
    });
    const deskA = supportDesk.createSqliteSupportStore(first);
    const reused = await supportDesk.openSupportTicket({
      apiInjected,
      store: deskA,
      staffChatId: -700,
      user: { id: 44, is_bot: false, first_name: "Pat" },
      firstMessage: "still here",
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.created, false);
    assert.equal(reused.ticket?.id, "t1");
    assert.equal(topics, 0);

    const deskB = supportDesk.createSqliteSupportStore(first);
    assert.notEqual(deskA.nextId(), deskB.nextId());
    const opened = await supportDesk.openSupportTicket({
      apiInjected,
      store: deskB,
      staffChatId: -700,
      user: { id: 55, is_bot: false, first_name: "New" },
      firstMessage: "new case",
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.created, true);
    assert.notEqual(opened.ticket?.id, "t1");
    assert.equal((await deskA.get("t1"))?.userId, 44);
    const freshId = opened.ticket.id;

    const locks = modLocks.createSqliteLockStore(first);
    const storedLocks = await locks.addLocks(-100, ["url", "command", "not-a-lock"]);
    assert.equal(storedLocks.has("url"), true);
    assert.equal(storedLocks.has("command"), true);
    assert.equal(storedLocks.has("not-a-lock"), false);

    const patterns = modBlocklist.createSqliteBlocklistStore(first);
    await patterns.add(-100, { id: "p1", type: "literal", value: "spam word" });
    await patterns.add(-100, { id: "p2", type: "regex", source: "\\bfree\\s+nitro\\b", flags: "i" });
    await first.run(
      `INSERT INTO gb_mod_blocklist (chat_id, pattern_id, pattern_json, created_at)
       VALUES (-100, 'bad', :json, 1)`,
      { ":json": "{not-json" },
    );

    first.close();

    const second = openModerationDb(file);
    try {
      const reportsC = modReport.createSqliteReportStore(second);
      const legacy = await reportsC.get("r1");
      const fromA = await reportsC.get(createdA.id);
      const fromB = await reportsC.get(createdB.id);
      assert.equal(legacy?.reason, "legacy report");
      assert.equal(legacy?.createdAt, 10);
      assert.equal(fromA?.reason, "from store A");
      assert.equal(fromB?.reason, "from store B");
      const createdC = await reportsC.create({
        chatId: -200,
        staffChatId: -900,
        reporterId: 13,
        reason: "after reopen",
        createdAt: 40,
      });
      assert.ok(createdC.id !== "r1" && createdC.id !== createdA.id && createdC.id !== createdB.id);

      const deskC = supportDesk.createSqliteSupportStore(second);
      assert.equal((await deskC.get("t1"))?.messageThreadId, 42);
      assert.equal((await deskC.get(freshId))?.userId, 55);
      const still = await supportDesk.openSupportTicket({
        apiInjected,
        store: deskC,
        staffChatId: -700,
        user: { id: 44, is_bot: false, first_name: "Pat" },
        firstMessage: "after restart",
      });
      assert.equal(still.ticket?.id, "t1");
      assert.equal(topics, 1, "reopen must not create a second topic for the legacy ticket");

      const locksC = modLocks.createSqliteLockStore(second);
      const restored = await locksC.getLocks(-100);
      assert.deepEqual([...restored].sort(), ["command", "url"]);
      const removed = await locksC.removeLocks(-100, ["command"]);
      assert.deepEqual([...removed], ["url"]);

      const patternsC = modBlocklist.createSqliteBlocklistStore(second);
      const listed = await patternsC.list(-100);
      assert.deepEqual(
        listed.map((pattern) => pattern.id),
        ["p1", "p2"],
        "corrupt pattern_json is skipped and does not drop valid rows",
      );
      const hit = modBlocklist.evaluateBlocklist({
        message: { text: "Join FREE nitro now" },
        patterns: listed,
      });
      assert.equal(hit.violated, true);
      assert.equal(hit.matched[0].id, "p2");
      const { apiInjected: blockedApi, calls } = fakeApi({ deleteMessage: async () => true });
      const refused = await modBlocklist.enforceBlocklist({
        apiInjected: blockedApi,
        message: {
          message_id: 3,
          chat: { id: -100, type: "supergroup" },
          text: "spam word here",
        },
        patterns: listed,
        allowDelete: true,
        actorValidated: false,
      });
      assert.equal(refused.deleted, false);
      assert.equal(refused.reason, "actor_not_validated");
      assert.equal(calls.length, 0);
    } finally {
      second.close();
    }

    const third = openModerationDb(file);
    try {
      const locksD = modLocks.createSqliteLockStore(third);
      assert.deepEqual([...(await locksD.getLocks(-100))], ["url"]);
      const patternsD = modBlocklist.createSqliteBlocklistStore(third);
      assert.deepEqual((await patternsD.list(-100)).map((pattern) => pattern.id), ["p1", "p2"]);
    } finally {
      third.close();
    }
  });

  it("retries an auto-minted report id after a primary-key collision and refuses to rewrite an explicit id", async () => {
    let attempts = 0;
    /** @type {string[]} */
    const ids = [];
    const db = {
      async run(_query, params) {
        attempts += 1;
        const id = String(params[":id"]);
        ids.push(id);
        if (attempts === 1) {
          throw new Error("UNIQUE constraint failed: gb_mod_reports.id");
        }
        return {
          rowsAffected: 1,
          lastInsertRowid: 0,
          rows: [
            {
              id,
              event_id: null,
              chat_id: 1,
              staff_chat_id: 2,
              reporter_id: 3,
              target_user_id: null,
              target_message_id: null,
              reason: "x",
              status: "open",
              notified: 0,
              created_at: 1,
            },
          ],
        };
      },
      async get() {
        return null;
      },
      async all() {
        return [];
      },
    };
    const store = modReport.createSqliteReportStore(db);
    const report = await store.create({
      chatId: 1,
      staffChatId: 2,
      reporterId: 3,
      reason: "x",
      createdAt: 1,
    });
    assert.equal(attempts, 2);
    assert.equal(report.id, ids[1]);
    assert.notEqual(ids[0], ids[1]);

    attempts = 0;
    await assert.rejects(
      () =>
        store.create({
          id: "r1",
          chatId: 1,
          staffChatId: 2,
          reporterId: 3,
          reason: "x",
          createdAt: 1,
        }),
      /UNIQUE constraint failed: gb_mod_reports\.id/,
    );
    assert.equal(attempts, 1);
  });
});

describe("BotApiError code and entity locks", () => {
  it("reads BotApiError.code and still accepts legacy error_code", async () => {
    const sdkDenied = await adminAcl.checkAdminAccess({
      apiInjected: async () => {
        throw new BotApiError("getChatMember", 403, "Forbidden: bot was kicked");
      },
      chatId: -1,
      userId: 7,
    });
    assert.equal(sdkDenied.allowed, false);
    assert.equal(sdkDenied.reason, "api_error");
    assert.equal(sdkDenied.error_code, 403);
    assert.equal(sdkDenied.description, "Forbidden: bot was kicked");

    const legacyDenied = await adminAcl.checkAdminAccess({
      apiInjected: async () => {
        throw Object.assign(new Error("fail"), {
          code: "ENOENT",
          error_code: 400,
          description: "Bad Request: member list is inaccessible",
        });
      },
      chatId: -1,
      userId: 7,
    });
    assert.equal(legacyDenied.allowed, false);
    assert.equal(legacyDenied.error_code, 400);

    const preferSdkCode = await adminAcl.checkAdminAccess({
      apiInjected: async () => {
        throw Object.assign(new Error("Too Many Requests: retry after 2"), {
          code: 429,
          error_code: 400,
          description: "Too Many Requests: retry after 2",
        });
      },
      chatId: -1,
      userId: 7,
    });
    assert.equal(preferSdkCode.error_code, 429);

    const joins = await channelJoin.checkRequiredChannelJoins({
      apiInjected: async () => {
        throw new BotApiError("getChatMember", 400, "Bad Request: member list is inaccessible");
      },
      userId: 55,
      channelIds: ["@privatechan"],
    });
    assert.equal(joins.ok, false);
    assert.equal(joins.channels[0].joined, false);
    assert.equal(joins.channels[0].reason, "api_error");
    assert.equal(joins.channels[0].error_code, 400);

    const file = join(scratchDir, "topic-error.sqlite");
    const db = openModerationDb(file);
    try {
      const store = supportDesk.createSqliteSupportStore(db);
      const failed = await supportDesk.openSupportTicket({
        apiInjected: fakeApi({
          createForumTopic: async () => {
            throw new BotApiError("createForumTopic", 403, "Forbidden: bot can't manage topics");
          },
        }).apiInjected,
        store,
        staffChatId: -700,
        user: { id: 55, is_bot: false, first_name: "New" },
        firstMessage: "help",
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.error_code, 403);
      assert.match(failed.reason, /can't manage topics/);
      assert.equal(await store.getOpenByUser(55, -700), null);
    } finally {
      db.close();
    }
  });

  it("classifies text_link, invite, and command entities and still fails closed on delete", async () => {
    const hiddenInvite = {
      message_id: 4,
      chat: { id: -100, type: "supergroup" },
      from: { id: 3, is_bot: false, first_name: "Spam" },
      text: "tap here",
      entities: [
        { type: "text_link", offset: 0, length: 8, url: "https://t.me/+AbcdEfgh1234" },
      ],
      date: 1,
    };
    const hiddenHits = modLocks.classifyMessageLocks(hiddenInvite);
    assert.ok(hiddenHits.includes("text"));
    assert.ok(hiddenHits.includes("url"));
    assert.ok(hiddenHits.includes("invitelink"));

    const publicLink = {
      text: "read this",
      entities: [{ type: "text_link", offset: 0, length: 9, url: "https://example.com/a" }],
    };
    const publicHits = modLocks.classifyMessageLocks(publicLink);
    assert.ok(publicHits.includes("url"));
    assert.equal(publicHits.includes("invitelink"), false);

    const midCommand = {
      text: "please /ban now",
      entities: [{ type: "bot_command", offset: 7, length: 4 }],
    };
    assert.ok(modLocks.classifyMessageLocks(midCommand).includes("command"));
    assert.equal(modLocks.classifyMessageLocks({ text: "please /ban now" }).includes("command"), false);

    const captionCommand = {
      caption: "note /mute",
      caption_entities: [{ type: "bot_command", offset: 5, length: 5 }],
      photo: [{ file_id: "p" }],
    };
    const captionHits = modLocks.classifyMessageLocks(captionCommand);
    assert.ok(captionHits.includes("command"));
    assert.ok(captionHits.includes("photo"));
    assert.equal(captionHits.includes("text"), false);

    const emoji = "👍 ";
    const inviteUrl = "https://t.me/joinchat/AAAAAEbbbb";
    const emojiText = `${emoji}${inviteUrl}`;
    const emojiHits = modLocks.classifyMessageLocks({
      text: emojiText,
      entities: [{ type: "url", offset: emoji.length, length: inviteUrl.length }],
    });
    assert.ok(emojiHits.includes("url"));
    assert.ok(emojiHits.includes("invitelink"));

    const plain = modLocks.classifyMessageLocks({
      message_id: 10,
      chat: { id: -100, type: "supergroup" },
      text: "see https://evil.example",
    });
    assert.ok(plain.includes("text"));
    assert.ok(plain.includes("url"));

    const { apiInjected, calls } = fakeApi({
      deleteMessage: async () => {
        throw new BotApiError("deleteMessage", 400, "Bad Request: message to delete not found");
      },
    });
    const refused = await modLocks.enforceLocks({
      apiInjected,
      message: hiddenInvite,
      locks: ["url", "invitelink"],
      allowDelete: true,
      actorValidated: false,
    });
    assert.equal(refused.violated, true);
    assert.equal(refused.deleted, false);
    assert.equal(refused.reason, "actor_not_validated");
    assert.equal(calls.length, 0);

    const failed = await modLocks.enforceLocks({
      apiInjected,
      message: hiddenInvite,
      locks: ["invitelink"],
      allowDelete: true,
      actorValidated: true,
    });
    assert.equal(failed.deleted, false);
    assert.equal(failed.error_code, 400);
    assert.match(failed.reason, /message to delete not found/);
    assert.equal(calls.length, 1);
  });
});
