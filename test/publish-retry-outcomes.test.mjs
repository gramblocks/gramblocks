/**
 * Failure cut-points for operator-publish, editorial-queue, and bot-api-retry.
 * SQLite is node:sqlite. The Bot API stand-in never leaves the process.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync } from "node:fs";
import module from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb, installBlockSchemas, statementReturnsRows } from "./helpers/data-sqlite.mjs";
import {
  claimDueBotApiRetries,
  classifyBotApiError,
  deleteBotApiRetry,
  drainBotApiRetries,
  listDueBotApiRetries,
  recordBotApiRetry,
  requeueBotApiRetry,
} from "../registry/bot-api-retry/files/tgcloud/lib/gramblocks/bot-api-retry.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");

const POSTS_DDL = `
CREATE TABLE gb_published_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_chat_id INTEGER NOT NULL,
  thread_key INTEGER NOT NULL,
  publish_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  publisher_user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_published_key ON gb_published_posts (target_chat_id, thread_key, publish_key);
`;

/** SDK-shaped error: numeric `code`, no `error_code`. */
class SdkBotApiError extends Error {
  /**
   * @param {string} description
   * @param {number} code
   * @param {{ retry_after?: number }} [parameters]
   */
  constructor(description, code, parameters) {
    super(description);
    this.name = "BotApiError";
    this.code = code;
    this.description = description;
    this.parameters = parameters;
  }
}

function assembleOperatorPublish() {
  const lib = join(mkdtempSync(join(tmpdir(), "gb-publish-outcomes-")), "lib");
  mkdirSync(lib, { recursive: true });
  for (const [id, name] of [
    ["admin-acl", "admin-acl.js"],
    ["html-format", "html-format.js"],
    ["operator-publish", "operator-publish.js"],
  ]) {
    copyFileSync(join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks", name), join(lib, name));
  }
  return lib;
}

function adminApi(handlers = {}) {
  /** @type {Array<{ method: string, params: object }>} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof handlers[method] === "function") return handlers[method](params);
    if (method === "getChatMember") {
      return {
        status: "administrator",
        can_post_messages: true,
        can_edit_messages: true,
        can_delete_messages: true,
        user: { id: params.user_id },
      };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { apiInjected, calls };
}

function sends(calls) {
  return calls.filter((call) => call.method === "sendMessage" || call.method === "editMessageText" || call.method === "deleteMessage");
}

/** @type {any} */
let operatorPublish;

const basePost = {
  targetChatId: -100999,
  publishKey: "release-1",
  text: "Hello",
  actorId: 7,
  actorValidated: true,
  allowPublish: true,
};

describe("operator-publish lost outcomes", () => {
  /** @type {ReturnType<typeof createSdkStyleDb>} */
  let db;

  before(async () => {
    operatorPublish = await import(pathToFileURL(join(assembleOperatorPublish(), "operator-publish.js")).href);
  });

  beforeEach(() => {
    db = createSdkStyleDb();
    db.exec(POSTS_DDL);
  });

  async function statusOf(key = "release-1") {
    return db.get(
      `SELECT status, message_id FROM gb_published_posts WHERE publish_key = :key`,
      { ":key": key },
    );
  }

  it("releases a BotApiError.code refusal and does not resend an ambiguous result", async () => {
    let mode = "refuse";
    const { apiInjected, calls } = adminApi({
      sendMessage: async () => {
        if (mode === "refuse") throw new SdkBotApiError("Bad Request: chat not found", 400);
        if (mode === "ambiguous") throw new SdkBotApiError("Bad Gateway", 502);
        if (mode === "transport") throw new TypeError("fetch failed");
        if (mode === "empty") return { ok: true };
        return { message_id: 50 };
      },
    });

    const refused = await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected });
    assert.equal(refused.ok, false);
    assert.equal(refused.error_code, 400);
    assert.equal(await statusOf(), null);
    assert.equal(sends(calls).length, 1);

    mode = "ok";
    const published = await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "fresh" });
    assert.equal(published.action, "published");
    assert.equal(published.messageId, 50);

    mode = "ambiguous";
    const ambiguous = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "lost-502",
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.reason, "outcome_unknown");
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.error_code, 502);
    assert.equal((await statusOf("lost-502")).status, "outcome_unknown");
    const sendsAfterAmbiguous = sends(calls).length;
    const again = await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "lost-502" });
    assert.equal(again.reason, "outcome_unknown");
    assert.equal(sends(calls).length, sendsAfterAmbiguous);

    mode = "transport";
    const transport = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "lost-net",
    });
    assert.equal(transport.reason, "outcome_unknown");
    assert.equal(transport.error_code, undefined);

    mode = "empty";
    const empty = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "lost-body",
    });
    assert.equal(empty.reason, "outcome_unknown");
    assert.equal((await statusOf("lost-body")).status, "outcome_unknown");
  });

  it("requires an explicit reconcile and never calls send, edit, or delete", async () => {
    const { apiInjected, calls } = adminApi({
      sendMessage: async () => {
        throw new SdkBotApiError("Bad Gateway", 502);
      },
    });
    await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "stuck" });
    const sendsBefore = sends(calls).length;
    const callsBefore = calls.length;

    const blocked = await operatorPublish.reconcilePublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "stuck",
      actorId: 7,
      actorValidated: true,
      allowReconcile: false,
      resolution: "delivered",
      messageId: 77,
    });
    assert.equal(blocked.reason, "reconcile_not_enabled");
    assert.equal(calls.length, callsBefore);

    const confirmed = await operatorPublish.reconcilePublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "stuck",
      actorId: 7,
      actorValidated: true,
      allowReconcile: true,
      resolution: "delivered",
      messageId: 77,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.sent, false);
    assert.equal(confirmed.resolution, "delivered");
    assert.equal(confirmed.messageId, 77);
    const row = await statusOf("stuck");
    assert.equal(row.status, "active");
    assert.equal(Number(row.message_id), 77);
    assert.equal(sends(calls).length, sendsBefore);
    assert.deepEqual(
      calls.slice(callsBefore).map((call) => call.method),
      ["getChatMember"],
    );

    const replay = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "stuck",
    });
    assert.equal(replay.action, "deduplicated");
    assert.equal(sends(calls).length, sendsBefore);
  });

  it("keeps a crashed publishing claim until confirmStuckClaim and does not send again", async () => {
    let failFinalize = true;
    const dbProxy = {
      async get(sql, params) {
        return db.get(sql, params);
      },
      async run(sql, params) {
        if (failFinalize && typeof sql === "string" && sql.includes("status = 'active'") && sql.includes("message_id = :msg_id")) {
          failFinalize = false;
          throw new Error("db lost after send");
        }
        return db.run(sql, params);
      },
    };
    const { apiInjected, calls } = adminApi({
      sendMessage: async () => ({ message_id: 61 }),
    });
    const lost = await operatorPublish.publishOrUpdatePost({ ...basePost, db: dbProxy, apiInjected, publishKey: "crash" });
    assert.equal(lost.reason, "outcome_unknown");
    assert.equal((await statusOf("crash")).status, "publishing");
    assert.equal(Number((await statusOf("crash")).message_id), 0);

    const held = await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "crash" });
    assert.equal(held.reason, "publish_in_progress");
    assert.equal(sends(calls).length, 1);

    const needsFlag = await operatorPublish.reconcilePublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "crash",
      actorId: 7,
      actorValidated: true,
      allowReconcile: true,
      resolution: "delivered",
      messageId: 61,
    });
    assert.equal(needsFlag.reason, "publish_in_progress");
    assert.equal((await statusOf("crash")).status, "publishing");

    const fixed = await operatorPublish.reconcilePublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "crash",
      actorId: 7,
      actorValidated: true,
      allowReconcile: true,
      confirmStuckClaim: true,
      resolution: "delivered",
      messageId: 61,
    });
    assert.equal(fixed.sent, false);
    assert.equal(fixed.messageId, 61);
    assert.equal(sends(calls).length, 1);
    assert.equal((await statusOf("crash")).status, "active");
  });

  it("preserves retracted when an edit or publish finalize loses the race", async () => {
    const { apiInjected, calls } = adminApi({
      sendMessage: async () => ({ message_id: 80 }),
      editMessageText: async () => ({ message_id: 80 }),
      deleteMessage: async () => true,
    });
    const published = await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "live" });
    assert.equal(published.messageId, 80);

    const realRun = db.run.bind(db);
    db.run = async (sql, params) => {
      if (typeof sql === "string" && sql.includes("content_hash = :hash") && sql.includes("status = 'active'")) {
        await realRun(
          `UPDATE gb_published_posts SET status = 'retracted', updated_at = 2 WHERE id = :id`,
          { ":id": params[":id"] },
        );
      }
      return realRun(sql, params);
    };
    const edited = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "live",
      text: "Changed",
    });
    assert.equal(edited.ok, false);
    assert.equal(edited.reason, "retracted");
    assert.equal(edited.preserved, true);
    assert.equal((await statusOf("live")).status, "retracted");
    db.run = realRun;

    const republishApi = adminApi({
      sendMessage: async () => ({ message_id: 81 }),
    });
    db.run = async (sql, params) => {
      if (typeof sql === "string" && sql.includes("status = 'active'") && sql.includes("message_id = :msg_id")) {
        await realRun(
          `UPDATE gb_published_posts SET status = 'retracted', updated_at = 3 WHERE id = :id AND status = 'publishing'`,
          { ":id": params[":id"] },
        );
      }
      return realRun(sql, params);
    };
    const raced = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected: republishApi.apiInjected,
      publishKey: "live",
      text: "Again",
    });
    assert.equal(raced.reason, "retracted");
    assert.equal(raced.preserved, true);
    assert.equal((await statusOf("live")).status, "retracted");
    assert.equal(Number((await statusOf("live")).message_id), 80);
    assert.equal(sends(republishApi.calls).length, 1);
    assert.equal(sends(calls).filter((call) => call.method === "sendMessage").length, 1);
  });

  it("restores a retracted republish on not_delivered and on a 4xx refusal", async () => {
    let fail = false;
    const { apiInjected, calls } = adminApi({
      sendMessage: async () => {
        if (fail) throw new SdkBotApiError("Bad Gateway", 502);
        return { message_id: 90 };
      },
      deleteMessage: async () => true,
    });
    await operatorPublish.publishOrUpdatePost({ ...basePost, db, apiInjected, publishKey: "again" });
    await operatorPublish.retractPublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "again",
      actorId: 7,
      actorValidated: true,
      allowDelete: true,
    });
    assert.equal((await statusOf("again")).status, "retracted");

    const rawRefusal = Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403 });
    fail = true;
    const { apiInjected: refuseApi } = adminApi({
      sendMessage: async () => {
        throw rawRefusal;
      },
    });
    const refused = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected: refuseApi,
      publishKey: "again",
      text: "Retry",
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error_code, 403);
    assert.equal((await statusOf("again")).status, "retracted");
    assert.equal(Number((await statusOf("again")).message_id), 90);

    fail = true;
    const lost = await operatorPublish.publishOrUpdatePost({
      ...basePost,
      db,
      apiInjected,
      publishKey: "again",
      text: "Retry",
    });
    assert.equal(lost.reason, "outcome_unknown");
    assert.equal(Number((await statusOf("again")).message_id), 90);
    const before = sends(calls).length;
    const released = await operatorPublish.reconcilePublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "again",
      actorId: 7,
      actorValidated: true,
      allowReconcile: true,
      resolution: "not_delivered",
    });
    assert.equal(released.action, "restored_retracted");
    assert.equal(released.sent, false);
    assert.equal((await statusOf("again")).status, "retracted");
    assert.equal(sends(calls).length, before);
  });
});

function createEditorialHarness() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  const apiCalls = [];
  let nextMessageId = 1000;
  let nextSend = null;
  let statementFault = null;
  const SQL_SYMBOL = Symbol("gramblocks.sql");

  class BotApiError extends SdkBotApiError {}

  function flattenSqlArg(arg, chunks, params) {
    if (arg && typeof arg === "object" && arg[SQL_SYMBOL]) {
      for (let i = 0; i < arg.strings.length; i += 1) {
        chunks.push(arg.strings[i]);
        if (i < arg.values.length) flattenSqlArg(arg.values[i], chunks, params);
      }
      return;
    }
    chunks.push("?");
    params.push(arg === undefined ? null : arg);
  }

  function sql(strings, ...values) {
    return {
      [SQL_SYMBOL]: true,
      strings,
      values,
      compile() {
        const chunks = [];
        const params = [];
        for (let i = 0; i < strings.length; i += 1) {
          chunks.push(strings[i]);
          if (i < values.length) flattenSqlArg(values[i], chunks, params);
        }
        return { text: chunks.join(""), params };
      },
    };
  }

  function colBuilder(colName, sqlType) {
    const def = {
      name: colName,
      sqlType,
      isPrimaryKey: false,
      autoIncrement: false,
      isNotNull: false,
      isUnique: false,
      hasDefault: false,
      defaultExpr: null,
    };
    const api = {
      _def: def,
      primaryKey(opts = {}) {
        def.isPrimaryKey = true;
        def.autoIncrement = Boolean(opts?.autoIncrement);
        return api;
      },
      notNull() {
        def.isNotNull = true;
        return api;
      },
      unique() {
        def.isUnique = true;
        return api;
      },
      default(val) {
        def.hasDefault = true;
        def.defaultExpr = typeof val === "number" ? String(val) : `'${String(val).replaceAll("'", "''")}'`;
        return api;
      },
    };
    return api;
  }

  function table(tableName, columns, extraConfig) {
    const colRefs = { ...columns };
    const extrasRaw = typeof extraConfig === "function" ? extraConfig(colRefs) : [];
    const extras = Array.isArray(extrasRaw) ? extrasRaw : Object.values(extrasRaw || {});
    return { _isTable: true, tableName, columns, indexes: extras };
  }

  function installSchema(schemaModule) {
    for (const exported of Object.values(schemaModule)) {
      if (!exported || !exported._isTable) continue;
      const colDefs = Object.values(exported.columns).map((builder) => {
        const column = builder._def;
        const parts = [`"${column.name}"`, column.sqlType];
        if (column.isPrimaryKey) {
          parts.push("PRIMARY KEY");
          if (column.autoIncrement) parts.push("AUTOINCREMENT");
        }
        if (column.isNotNull && !column.isPrimaryKey) parts.push("NOT NULL");
        if (column.hasDefault && column.defaultExpr !== null) parts.push(`DEFAULT ${column.defaultExpr}`);
        return parts.join(" ");
      });
      sqlite.exec(`CREATE TABLE IF NOT EXISTS "${exported.tableName}" (${colDefs.join(", ")});`);
      for (const idx of exported.indexes || []) {
        const uniqueKw = idx.unique ? "UNIQUE " : "";
        const colsSql = idx.colNames.map((name) => `"${name}"`).join(", ");
        sqlite.exec(
          `CREATE ${uniqueKw}INDEX IF NOT EXISTS "${idx.indexName}" ON "${exported.tableName}" (${colsSql});`,
        );
      }
    }
  }

  function compileQuery(query) {
    if (!query || !query[SQL_SYMBOL]) throw new TypeError("Expected sql tagged query");
    return query.compile();
  }

  const db = {
    async all(query) {
      const { text, params } = compileQuery(query);
      return sqlite.prepare(text).all(...params).map((row) => ({ ...row }));
    },
    async get(query) {
      const { text, params } = compileQuery(query);
      const row = sqlite.prepare(text).get(...params);
      return row ? { ...row } : undefined;
    },
    async run(query) {
      const { text, params } = compileQuery(query);
      if (statementFault && text.includes(statementFault.match)) {
        const error = statementFault.error;
        statementFault = null;
        throw error;
      }
      const stmt = sqlite.prepare(text);
      if (statementReturnsRows(stmt, text)) {
        const rows = stmt.all(...params).map((row) => ({ ...row }));
        return {
          rowsAffected: rows.length,
          lastInsertRowid: rows[0]?.id != null ? Number(rows[0].id) : 0,
          rows,
        };
      }
      const info = stmt.run(...params);
      return { rowsAffected: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid), rows: [] };
    },
  };

  const api = {
    async sendMessage(params) {
      apiCalls.push({ method: "sendMessage", params: structuredClone(params) });
      if (nextSend) {
        const behavior = nextSend;
        nextSend = null;
        return behavior(params);
      }
      nextMessageId += 1;
      return { message_id: nextMessageId, chat: { id: params.chat_id }, text: params.text };
    },
  };

  return {
    sqlite,
    BotApiError,
    installSchema,
    getApiCalls: () => apiCalls.slice(),
    clear() {
      apiCalls.length = 0;
      nextSend = null;
      statementFault = null;
      sqlite.exec("DELETE FROM gb_editorial_items; DELETE FROM gb_editorial_actors;");
    },
    failNextSendWith(err) {
      nextSend = async () => {
        throw err;
      };
    },
    failNextStatement(match, error = new Error("lost write")) {
      statementFault = { match, error };
    },
    beforePublishedUpdate(fn) {
      const original = db.run;
      db.run = async (query) => {
        const { text } = compileQuery(query);
        if (text.includes("status = 'published'") && text.includes("published_message_id")) {
          fn();
        }
        return original(query);
      };
    },
    sdkExports: { db, api, BotApiError },
    sdkDbExports: {
      table,
      integer: (name) => colBuilder(name, "INTEGER"),
      text: (name) => colBuilder(name, "TEXT"),
      index: (name) => ({
        on(...cols) {
          return { indexName: name, unique: false, colNames: cols.map((col) => col._def.name) };
        },
      }),
      sql,
    },
  };
}

const editorialHarness = createEditorialHarness();
globalThis.__GB_OUTCOME_HARNESS__ = editorialHarness;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!globalThis.__GB_OUTCOME_HARNESS__) return nextResolve(specifier, context);
    if (specifier === "sdk") return { shortCircuit: true, url: "gramblocks-outcome://sdk" };
    if (specifier === "sdk/db") return { shortCircuit: true, url: "gramblocks-outcome://sdk/db" };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const harness = globalThis.__GB_OUTCOME_HARNESS__;
    if (url === "gramblocks-outcome://sdk" && harness) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          const h = globalThis.__GB_OUTCOME_HARNESS__;
          export const db = h.sdkExports.db;
          export const api = h.sdkExports.api;
          export const BotApiError = h.sdkExports.BotApiError;
        `,
      };
    }
    if (url === "gramblocks-outcome://sdk/db" && harness) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          const h = globalThis.__GB_OUTCOME_HARNESS__;
          export const { table, integer, text, index, sql } = h.sdkDbExports;
        `,
      };
    }
    return nextLoad(url, context);
  },
});

/** @type {any} */
let editorial;

describe("editorial-queue lost outcomes", () => {
  before(async () => {
    const schema = await import(
      "../registry/editorial-queue/files/tgcloud/lib/gramblocks/editorial-queue.schema.js"
    );
    editorialHarness.installSchema(schema);
    editorial = await import("../registry/editorial-queue/files/tgcloud/lib/gramblocks/editorial-queue.js");
  });

  beforeEach(() => {
    editorialHarness.clear();
  });

  async function approvedItem() {
    await editorial.setActorRole({ actorId: "writer-1", role: "contributor", active: true });
    await editorial.setActorRole({ actorId: "editor-1", role: "editor", active: true });
    await editorial.setActorRole({ actorId: "pub-1", role: "publisher", active: true });
    const draft = await editorial.submitDraft({
      channelKey: "creator-news",
      authorId: "writer-1",
      title: "Friday Drop",
      body: "Limited batch opens at 18:00 UTC.",
    });
    await editorial.reviewItem({ itemId: draft.id, reviewerId: "editor-1", decision: "approved" });
    return draft;
  }

  it("reads BotApiError.code, rolls back a 4xx, and holds every ambiguous send", async () => {
    const draft = await approvedItem();
    editorialHarness.failNextSendWith(new editorialHarness.BotApiError("Too Many Requests: retry after 5", 429));
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      (err) => err.name === "BotApiError" && err.code === 429 && err.error_code === undefined,
    );
    const rolled = (await editorial.listQueue({ channelKey: "creator-news", status: "approved" }))[0];
    assert.equal(rolled.id, draft.id);
    assert.match(rolled.lastPublishError, /Too Many Requests/);

    editorialHarness.failNextSendWith(new editorialHarness.BotApiError("Bad Gateway", 502));
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { code: "OUTCOME_UNKNOWN" },
    );
    assert.equal(editorialHarness.getApiCalls().length, 2);
    const held = (await editorial.listQueue({ channelKey: "creator-news", status: "outcome_unknown" }))[0];
    assert.equal(held.id, draft.id);
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { code: "OUTCOME_UNKNOWN" },
    );
    assert.equal(editorialHarness.getApiCalls().length, 2);

    const raw = Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403 });
    const other = await approvedItem();
    editorialHarness.failNextSendWith(raw);
    await assert.rejects(
      editorial.publishItem({ itemId: other.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { error_code: 403 },
    );
    assert.equal((await editorial.listQueue({ channelKey: "creator-news", status: "approved" })).length, 1);
  });

  it("reconciles without sending and will not overwrite a concurrent terminal status", async () => {
    const draft = await approvedItem();
    editorialHarness.failNextSendWith(new TypeError("fetch failed"));
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { code: "OUTCOME_UNKNOWN" },
    );
    await assert.rejects(
      editorial.reconcilePublishOutcome({
        itemId: draft.id,
        actorId: "writer-1",
        resolution: "delivered",
        messageId: 42,
        targetChatId: "@creator_chan",
      }),
      { code: "UNAUTHORIZED_ACTOR" },
    );
    const callsBefore = editorialHarness.getApiCalls().length;
    const confirmed = await editorial.reconcilePublishOutcome({
      itemId: draft.id,
      actorId: "pub-1",
      resolution: "delivered",
      messageId: 42,
      targetChatId: "@creator_chan",
    });
    assert.equal(confirmed.sent, false);
    assert.equal(confirmed.item.status, "published");
    assert.equal(confirmed.item.publishedMessageId, 42);
    assert.equal(editorialHarness.getApiCalls().length, callsBefore);
    const replay = await editorial.publishItem({
      itemId: draft.id,
      publisherId: "pub-1",
      targetChatId: "@creator_chan",
    });
    assert.equal(replay.alreadyPublished, true);
    assert.equal(editorialHarness.getApiCalls().length, callsBefore);

    const second = await approvedItem();
    editorialHarness.failNextSendWith(new editorialHarness.BotApiError("Bad Gateway", 502));
    await assert.rejects(
      editorial.publishItem({ itemId: second.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { code: "OUTCOME_UNKNOWN" },
    );
    const released = await editorial.reconcilePublishOutcome({
      itemId: second.id,
      actorId: "pub-1",
      resolution: "not_delivered",
    });
    assert.equal(released.sent, false);
    assert.equal(released.item.status, "approved");
    const afterRelease = editorialHarness.getApiCalls().length;
    const republished = await editorial.publishItem({
      itemId: second.id,
      publisherId: "pub-1",
      targetChatId: "@creator_chan",
    });
    assert.equal(republished.published, true);
    assert.equal(editorialHarness.getApiCalls().length, afterRelease + 1);

    const third = await approvedItem();
    editorialHarness.failNextStatement("status = 'published'");
    await assert.rejects(
      editorial.publishItem({ itemId: third.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      /lost write/,
    );
    assert.equal(
      (await editorial.listQueue({ channelKey: "creator-news", status: "publishing" })).some((item) => item.id === third.id),
      true,
    );
    await assert.rejects(
      editorial.reconcilePublishOutcome({
        itemId: third.id,
        actorId: "pub-1",
        resolution: "delivered",
        messageId: 9,
        targetChatId: "@creator_chan",
      }),
      { code: "PUBLISH_IN_PROGRESS" },
    );
    const repaired = await editorial.reconcilePublishOutcome({
      itemId: third.id,
      actorId: "pub-1",
      resolution: "delivered",
      messageId: 9,
      targetChatId: "@creator_chan",
      confirmStuckClaim: true,
    });
    assert.equal(repaired.sent, false);
    assert.equal(repaired.item.publishedMessageId, 9);

    const fourth = await approvedItem();
    editorialHarness.beforePublishedUpdate(() => {
      editorialHarness.sqlite
        .prepare(
          `UPDATE gb_editorial_items
           SET status = 'rejected', last_publish_error = 'concurrent-final'
           WHERE id = ? AND status = 'publishing'`,
        )
        .run(fourth.id);
    });
    await assert.rejects(
      editorial.publishItem({ itemId: fourth.id, publisherId: "pub-1", targetChatId: "@creator_chan" }),
      { code: "STATE_CHANGED" },
    );
    const finalRow = editorialHarness.sqlite
      .prepare("SELECT status, last_publish_error, published_message_id FROM gb_editorial_items WHERE id = ?")
      .get(fourth.id);
    assert.equal(finalRow.status, "rejected");
    assert.equal(finalRow.last_publish_error, "concurrent-final");
    assert.equal(finalRow.published_message_id, null);
  });
});

describe("bot-api-retry claim and payload validation", () => {
  /** @type {ReturnType<typeof createSdkStyleDb>} */
  let db;

  beforeEach(async () => {
    db = createSdkStyleDb();
    await installBlockSchemas(db, "bot-api-retry");
  });

  it("classifies SDK BotApiError.code and rejects non-JSON params", async () => {
    const flood = classifyBotApiError(new SdkBotApiError("Too Many Requests: retry after 4", 429, { retry_after: 4 }));
    assert.equal(flood.class, "retryable");
    assert.equal(flood.code, 429);
    assert.equal(flood.retryAfterSec, 4);
    assert.equal(new SdkBotApiError("x", 400).error_code, undefined);

    const transport = new TypeError("fetch failed");
    transport.code = "ECONNRESET";
    const classified = classifyBotApiError(transport);
    assert.equal(classified.class, "retryable");
    assert.equal(classified.code, null);
    assert.equal(classified.reason, "transport");

    const server = classifyBotApiError(new SdkBotApiError("Bad Gateway", 502));
    assert.equal(server.class, "retryable");
    assert.equal(server.code, 502);

    await assert.rejects(
      () => recordBotApiRetry({ db, method: "sendMessage", params: "not-json", error: server, now: 1 }),
      /JSON object/,
    );
    const loop = {};
    loop.self = loop;
    await assert.rejects(
      () => recordBotApiRetry({ db, method: "sendMessage", params: loop, error: server, now: 1 }),
      /circular/,
    );
    await assert.rejects(
      () => recordBotApiRetry({ db, method: "sendMessage", params: { text: undefined }, error: server, now: 1 }),
      /non-JSON/,
    );
    await assert.rejects(
      () => recordBotApiRetry({ db, method: "send Message", params: { text: "x" }, error: server, now: 1 }),
      /method/,
    );
    assert.equal((await db.all(`SELECT id FROM gb_bot_api_retries`)).length, 0);

    const recorded = await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 5, text: "ok", reply_markup: { inline_keyboard: [[{ text: "Go", callback_data: "a" }]] } },
      error: flood,
      now: 1000,
    });
    assert.equal(recorded.recorded, true);
    const due = await listDueBotApiRetries({ db, now: recorded.nextAttemptAt });
    assert.equal(due.length, 1);
    assert.equal(due[0].invalidPayload, false);
    assert.equal(due[0].params.reply_markup.inline_keyboard[0][0].callback_data, "a");
    assert.equal((await deleteBotApiRetry({ db, id: due[0].id })).deleted, true);
  });

  it("claims a row once across concurrent drains and still allows manual recovery", async () => {
    await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 1, text: "hi" },
      error: { code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } },
      now: 1000,
    });

    let calls = 0;
    /** @type {(value?: unknown) => void} */
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const apiInjected = async (method, params) => {
      calls += 1;
      assert.equal(method, "sendMessage");
      assert.equal(params.text, "hi");
      await gate;
      return { message_id: 3 };
    };
    const pending = Promise.all([
      drainBotApiRetries({ db, apiInjected, now: 2000, leaseMs: 60_000 }),
      drainBotApiRetries({ db, apiInjected, now: 2000, leaseMs: 60_000 }),
    ]);
    for (let i = 0; i < 40 && calls < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(calls, 1);
    release();
    const [first, second] = await pending;
    assert.equal(calls, 1);
    const sent = [...first.results, ...second.results].filter((result) => result.sent);
    assert.equal(sent.length, 1);
    assert.equal((await listDueBotApiRetries({ db, now: 2000 })).length, 0);

    await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 2, text: "manual" },
      error: new SdkBotApiError("Bad Gateway", 502),
      now: 3000,
    });
    const inspected = await listDueBotApiRetries({ db, now: 5000 });
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].params.text, "manual");
    const claimed = await claimDueBotApiRetries({ db, now: 5000, leaseMs: 10_000 });
    assert.equal(claimed.length, 1);
    assert.equal((await listDueBotApiRetries({ db, now: 5000 })).length, 0);
    assert.equal((await requeueBotApiRetry({ db, id: claimed[0].id, now: 5000 })).requeued, true);
    assert.equal((await listDueBotApiRetries({ db, now: 5000 })).length, 1);
    assert.equal((await deleteBotApiRetry({ db, id: claimed[0].id })).deleted, true);

    await db.run(
      `INSERT INTO gb_bot_api_retries (
         method, params_json, error_code, error_class, retry_after_sec, next_attempt_at, attempts, created_at
       ) VALUES ('sendMessage', 'not-json', 500, 'retryable', 1, 1, 1, 1)`,
    );
    await recordBotApiRetry({
      db,
      method: "sendMessage",
      params: { chat_id: 9, text: "good" },
      error: new SdkBotApiError("Bad Gateway", 502),
      now: 1,
    });
    let goodCalls = 0;
    const drained = await drainBotApiRetries({
      db,
      now: 10_000,
      apiInjected: async (_method, params) => {
        goodCalls += 1;
        assert.equal(params.text, "good");
        return { message_id: 4 };
      },
    });
    assert.equal(goodCalls, 1);
    const invalid = drained.results.find((result) => result.reason === "invalid_payload");
    assert.ok(invalid);
    assert.equal(invalid.sent, false);
    const leftover = await db.get(`SELECT params_json FROM gb_bot_api_retries WHERE id = :id`, { ":id": invalid.id });
    assert.equal(leftover.params_json, "not-json");
    assert.equal((await deleteBotApiRetry({ db, id: invalid.id })).deleted, true);
  });
});
