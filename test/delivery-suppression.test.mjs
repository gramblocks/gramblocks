/**
 * Behavioral checks for delivery-suppression.
 * Blocked, deactivated, and chat-not-found become a row that a later outbox
 * send skips. A 429 stays a retry. SQLite is node:sqlite; Bot API errors
 * never leave the process.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";
import { enqueueOutbox, claimOutbox } from "../registry/outbox-lease/files/tgcloud/lib/gramblocks/outbox-lease.js";
import { listDueBotApiRetries } from "../registry/bot-api-retry/files/tgcloud/lib/gramblocks/bot-api-retry.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");

register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(ROOT, "test/")));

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

function assembleDeliverySuppression() {
  const lib = join(mkdtempSync(join(tmpdir(), "gb-delivery-suppression-")), "lib");
  mkdirSync(lib, { recursive: true });
  for (const [id, name] of [
    ["bot-api-retry", "bot-api-retry.js"],
    ["delivery-suppression", "delivery-suppression.js"],
  ]) {
    copyFileSync(join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks", name), join(lib, name));
  }
  return lib;
}

/** @type {any} */
let suppression;

before(async () => {
  suppression = await import(pathToFileURL(join(assembleDeliverySuppression(), "delivery-suppression.js")).href);
});

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(async () => {
  db = createSdkStyleDb();
  await installBlockSchemas(db, "delivery-suppression", "outbox-lease", "bot-api-retry");
});

describe("delivery-suppression schema", () => {
  it("loads via sdk/db and exports gb_delivery_suppression", async () => {
    const mod = await import(
      "../registry/delivery-suppression/files/tgcloud/lib/gramblocks/delivery-suppression-schema.js"
    );
    assert.ok(mod.gbDeliverySuppression);
    assert.equal(mod.gbDeliverySuppression.__table, "gb_delivery_suppression");
  });
});

describe("classifySuppressionReason", () => {
  it("maps blocked, deactivated, and chat-not-found to suppression", () => {
    const blocked = suppression.classifySuppressionReason(
      new SdkBotApiError("Forbidden: bot was blocked by the user", 403),
    );
    assert.equal(blocked.suppress, true);
    assert.equal(blocked.retry, false);
    assert.equal(blocked.reason, "blocked");

    const deactivated = suppression.classifySuppressionReason(
      new SdkBotApiError("Forbidden: user is deactivated", 403),
    );
    assert.equal(deactivated.suppress, true);
    assert.equal(deactivated.reason, "deactivated");

    const missing = suppression.classifySuppressionReason(
      new SdkBotApiError("Bad Request: chat not found", 400),
    );
    assert.equal(missing.suppress, true);
    assert.equal(missing.reason, "chat_not_found");
  });

  it("keeps 429 as retry, not suppression", () => {
    const flood = suppression.classifySuppressionReason(
      new SdkBotApiError("Too Many Requests: retry after 3", 429, { retry_after: 3 }),
    );
    assert.equal(flood.suppress, false);
    assert.equal(flood.retry, true);
    assert.equal(flood.reason, null);
    assert.equal(flood.classified.class, "retryable");
    assert.equal(flood.classified.retryAfterSec, 3);
  });

  it("does not suppress other terminal 400s or 5xx retries", () => {
    const unmodified = suppression.classifySuppressionReason(
      new SdkBotApiError("Bad Request: message is not modified", 400),
    );
    assert.equal(unmodified.suppress, false);
    assert.equal(unmodified.retry, false);

    const server = suppression.classifySuppressionReason(new SdkBotApiError("Bad Gateway", 502));
    assert.equal(server.suppress, false);
    assert.equal(server.retry, true);
  });
});

describe("recordSendFailure stores terminal rows and skips later outbox sends", () => {
  async function laterOutbox(chatId) {
    return suppression.enqueueUnlessSuppressed({
      db,
      chatId,
      enqueue: () => enqueueOutbox({ db, topic: "notify", payload: { chatId, text: "hi" }, now: 50 }),
    });
  }

  it("blocked becomes a row that a later outbox send skips", async () => {
    const outcome = await suppression.recordSendFailure({
      db,
      chatId: 101,
      error: new SdkBotApiError("Forbidden: bot was blocked by the user", 403),
      method: "sendMessage",
      params: { chat_id: 101, text: "hi" },
      now: 10,
    });
    assert.equal(outcome.suppressed, true);
    assert.equal(outcome.retry, false);
    assert.equal(outcome.recordedRetry, false);
    assert.equal(outcome.reason, "blocked");
    assert.equal(outcome.suppression.chatId, 101);
    assert.equal(await suppression.isDeliverySuppressed({ db, chatId: 101 }), true);
    assert.equal((await listDueBotApiRetries({ db, now: 10_000 })).length, 0);

    const gate = await laterOutbox(101);
    assert.equal(gate.skipped, true);
    assert.equal(gate.enqueued, false);
    assert.equal(gate.reason, "blocked");
    const claimed = await claimOutbox({ db, owner: "w", leaseMs: 1000, topic: "notify", now: 50 });
    assert.equal(claimed, null);
  });

  it("deactivated becomes a row that a later outbox send skips", async () => {
    const outcome = await suppression.recordSendFailure({
      db,
      chatId: 102,
      error: { code: 403, description: "Forbidden: user is deactivated" },
      now: 10,
    });
    assert.equal(outcome.suppressed, true);
    assert.equal(outcome.reason, "deactivated");

    const gate = await laterOutbox(102);
    assert.equal(gate.skipped, true);
    assert.equal(gate.reason, "deactivated");
  });

  it("chat-not-found becomes a row that a later outbox send skips", async () => {
    const outcome = await suppression.recordSendFailure({
      db,
      chatId: -1001,
      error: new SdkBotApiError("Bad Request: chat not found", 400),
      now: 10,
    });
    assert.equal(outcome.suppressed, true);
    assert.equal(outcome.reason, "chat_not_found");

    const gate = await laterOutbox(-1001);
    assert.equal(gate.skipped, true);
    assert.equal(gate.reason, "chat_not_found");
  });

  it("does not skip a different chat", async () => {
    await suppression.recordSendFailure({
      db,
      chatId: 201,
      error: new SdkBotApiError("Forbidden: bot was blocked by the user", 403),
      now: 10,
    });
    const gate = await laterOutbox(202);
    assert.equal(gate.skipped, false);
    assert.equal(gate.enqueued, true);
    assert.ok(Number.isInteger(gate.job.id));
    const claimed = await claimOutbox({ db, owner: "w", leaseMs: 1000, topic: "notify", now: 50 });
    assert.equal(claimed.id, gate.job.id);
    assert.equal(claimed.payload.chatId, 202);
  });
});

describe("429 stays a retry", () => {
  it("does not write a suppression row and records a bot-api-retry", async () => {
    const outcome = await suppression.recordSendFailure({
      db,
      chatId: 303,
      error: new SdkBotApiError("Too Many Requests: retry after 2", 429, { retry_after: 2 }),
      method: "sendMessage",
      params: { chat_id: 303, text: "later" },
      now: 1000,
    });
    assert.equal(outcome.suppressed, false);
    assert.equal(outcome.retry, true);
    assert.equal(outcome.recordedRetry, true);
    assert.equal(await suppression.isDeliverySuppressed({ db, chatId: 303 }), false);

    const dueEarly = await listDueBotApiRetries({ db, now: 2000 });
    assert.equal(dueEarly.length, 0);
    const due = await listDueBotApiRetries({ db, now: 3000 });
    assert.equal(due.length, 1);
    assert.equal(due[0].method, "sendMessage");
    assert.equal(due[0].params.chat_id, 303);

    const gate = await suppression.enqueueUnlessSuppressed({
      db,
      chatId: 303,
      enqueue: () => enqueueOutbox({ db, topic: "notify", payload: { chatId: 303 }, now: 4000 }),
    });
    assert.equal(gate.skipped, false);
    assert.equal(gate.enqueued, true);
  });

  it("does not treat a 429 description as chat-not-found or blocked", () => {
    const flood = suppression.classifySuppressionReason({
      error_code: 429,
      description: "Too Many Requests: retry after 5",
      parameters: { retry_after: 5 },
    });
    assert.equal(flood.suppress, false);
    assert.equal(flood.retry, true);
    assert.equal(flood.classified.reason, "flood_or_rate_limit");
  });
});

describe("already-queued outbox send skips after suppression", () => {
  it("shouldSendToChat skips a pending outbox row for a later suppressed chat", async () => {
    const job = await enqueueOutbox({
      db,
      topic: "notify",
      payload: { chatId: 404, text: "queued" },
      now: 0,
    });
    const claimed = await claimOutbox({ db, owner: "w1", leaseMs: 1000, topic: "notify", now: 1 });
    assert.equal(claimed.id, job.id);

    await suppression.recordSendFailure({
      db,
      chatId: 404,
      error: new SdkBotApiError("Forbidden: bot was blocked by the user", 403),
      now: 2,
    });

    const decision = await suppression.shouldSendToChat({ db, chatId: 404 });
    assert.equal(decision.send, false);
    assert.equal(decision.skip, true);
    assert.equal(decision.reason, "blocked");
  });
});

describe("chat-membership-lifecycle private kicked", () => {
  it("stores private kicked as blocked so a later outbox send skips", async () => {
    const synced = await suppression.syncSuppressionFromMembership({
      db,
      chatId: 505,
      chatType: "private",
      status: "kicked",
      occurredAt: 20,
    });
    assert.equal(synced.suppressed, true);
    assert.equal(synced.reason, "blocked");
    assert.equal(synced.suppression.source, "membership");

    const gate = await suppression.enqueueUnlessSuppressed({
      db,
      chatId: 505,
      enqueue: () => enqueueOutbox({ db, topic: "notify", payload: { chatId: 505 }, now: 30 }),
    });
    assert.equal(gate.skipped, true);
    assert.equal(gate.reason, "blocked");
  });

  it("does not suppress a group kick from membership", async () => {
    const synced = await suppression.syncSuppressionFromMembership({
      db,
      chatId: -100505,
      chatType: "supergroup",
      status: "kicked",
      now: 20,
    });
    assert.equal(synced.suppressed, false);
    assert.equal(await suppression.isDeliverySuppressed({ db, chatId: -100505 }), false);
  });

  it("private member clears only blocked rows", async () => {
    await suppression.recordSendFailure({
      db,
      chatId: 606,
      error: new SdkBotApiError("Forbidden: user is deactivated", 403),
      now: 1,
    });
    await suppression.syncSuppressionFromMembership({
      db,
      chatId: 707,
      chatType: "private",
      status: "kicked",
      occurredAt: 2,
    });

    const deactivatedStay = await suppression.syncSuppressionFromMembership({
      db,
      chatId: 606,
      chatType: "private",
      status: "member",
      occurredAt: 3,
    });
    assert.equal(deactivatedStay.cleared, false);
    assert.equal(await suppression.isDeliverySuppressed({ db, chatId: 606 }), true);

    const unblocked = await suppression.syncSuppressionFromMembership({
      db,
      chatId: 707,
      chatType: "private",
      status: "member",
      occurredAt: 4,
    });
    assert.equal(unblocked.cleared, true);
    assert.equal(await suppression.isDeliverySuppressed({ db, chatId: 707 }), false);
  });
});

describe("concurrent and stale suppression writes", () => {
  it("concurrent blocked records leave one row", async () => {
    const error = new SdkBotApiError("Forbidden: bot was blocked by the user", 403);
    await Promise.all(
      Array.from({ length: 8 }, () =>
        suppression.recordSendFailure({ db, chatId: 808, error, now: 100 }),
      ),
    );
    const row = await suppression.getDeliverySuppression({ db, chatId: 808 });
    assert.equal(row.reason, "blocked");
    const all = await db.all(`SELECT chat_id FROM gb_delivery_suppression WHERE chat_id = :id`, { ":id": 808 });
    assert.equal(all.length, 1);
  });

  it("an older membership write does not overwrite a newer bot-api row", async () => {
    await suppression.recordSendFailure({
      db,
      chatId: 909,
      error: new SdkBotApiError("Bad Request: chat not found", 400),
      now: 50,
    });
    const stale = await suppression.syncSuppressionFromMembership({
      db,
      chatId: 909,
      chatType: "private",
      status: "kicked",
      occurredAt: 10,
    });
    assert.equal(stale.suppressed, true);
    const row = await suppression.getDeliverySuppression({ db, chatId: 909 });
    assert.equal(row.reason, "chat_not_found");
    assert.equal(row.source, "bot_api");
    assert.equal(row.updatedAt, 50);
  });
});

describe("input validation", () => {
  it("rejects a missing db or zero chat id", async () => {
    await assert.rejects(
      () => suppression.recordDeliverySuppression({ chatId: 1, reason: "blocked" }),
      /db with run\/get is required/,
    );
    await assert.rejects(
      () => suppression.recordDeliverySuppression({ db, chatId: 0, reason: "blocked" }),
      /chatId must be a non-zero integer/,
    );
    await assert.rejects(
      () => suppression.recordDeliverySuppression({ db, chatId: 1, reason: "flood" }),
      /reason must be blocked/,
    );
  });
});
