/**
 * Terminal delivery suppression for blocked, deactivated, and chat-not-found chats.
 *
 * A later outbox enqueue or send consults `gb_delivery_suppression` and skips
 * those chats. Flood-control 429 (and other retryable Bot API classes from
 * bot-api-retry) are not suppression: they stay on the retry path.
 *
 * Membership: private `kicked` from chat-membership-lifecycle is stored as
 * `blocked`. A later private `member` status clears only `blocked` rows.
 *
 * @see https://core.telegram.org/bots/faq#broadcasting-to-users
 * @see https://core.telegram.org/bots/api#making-requests
 */

import { classifyBotApiError, recordBotApiRetry } from "./bot-api-retry.js";

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

export const SUPPRESSION_REASONS = Object.freeze({
  BLOCKED: "blocked",
  DEACTIVATED: "deactivated",
  CHAT_NOT_FOUND: "chat_not_found",
});

export const SUPPRESSION_SOURCES = Object.freeze({
  BOT_API: "bot_api",
  MEMBERSHIP: "membership",
});

const REASON_SET = new Set(Object.values(SUPPRESSION_REASONS));
const SOURCE_SET = new Set(Object.values(SUPPRESSION_SOURCES));
const DESCRIPTION_MAX = 512;

/**
 * @param {unknown} error
 * @returns {{ suppress: boolean, retry: boolean, reason: string | null, classified: ReturnType<typeof classifyBotApiError>, description: string }}
 */
export function classifySuppressionReason(error) {
  const classified = classifyBotApiError(error);
  const err = error && typeof error === "object" ? /** @type {{ description?: string, message?: string }} */ (error) : {};
  const description = String(err.description || err.message || "");

  if (classified.class === "retryable") {
    return { suppress: false, retry: true, reason: null, classified, description };
  }

  if (/user is deactivated/i.test(description)) {
    return {
      suppress: true,
      retry: false,
      reason: SUPPRESSION_REASONS.DEACTIVATED,
      classified,
      description,
    };
  }
  if (/chat not found/i.test(description)) {
    return {
      suppress: true,
      retry: false,
      reason: SUPPRESSION_REASONS.CHAT_NOT_FOUND,
      classified,
      description,
    };
  }
  if (/bot was blocked/i.test(description)) {
    return {
      suppress: true,
      retry: false,
      reason: SUPPRESSION_REASONS.BLOCKED,
      classified,
      description,
    };
  }

  return { suppress: false, retry: false, reason: null, classified, description };
}

/**
 * Persist a terminal suppression row. Concurrent writers: a single
 * INSERT…ON CONFLICT statement; an older `updatedAt` does not overwrite a newer row.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {string} options.reason
 * @param {string} [options.source='bot_api']
 * @param {number | null} [options.errorCode]
 * @param {string | null} [options.description]
 * @param {number} [options.now]
 */
export async function recordDeliverySuppression(options) {
  const {
    db,
    chatId,
    reason,
    source = SUPPRESSION_SOURCES.BOT_API,
    errorCode = null,
    description = null,
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertChatId(chatId);
  assertTimestamp(now);
  if (typeof reason !== "string" || !REASON_SET.has(reason)) {
    throw new TypeError("reason must be blocked, deactivated, or chat_not_found");
  }
  if (typeof source !== "string" || !SOURCE_SET.has(source)) {
    throw new TypeError("source must be bot_api or membership");
  }
  if (errorCode != null && !Number.isInteger(errorCode)) {
    throw new TypeError("errorCode must be an integer or null");
  }

  const storedDescription = clipDescription(description);
  const inserted = await db.run(
    `INSERT INTO gb_delivery_suppression (
       chat_id, reason, source, error_code, description, created_at, updated_at
     ) VALUES (
       :chat_id, :reason, :source, :error_code, :description, :now, :now
     )
     ON CONFLICT(chat_id) DO UPDATE SET
       reason = excluded.reason,
       source = excluded.source,
       error_code = excluded.error_code,
       description = excluded.description,
       updated_at = excluded.updated_at
     WHERE excluded.updated_at >= gb_delivery_suppression.updated_at
     RETURNING chat_id, reason, source, error_code, description, created_at, updated_at`,
    {
      ":chat_id": chatId,
      ":reason": reason,
      ":source": source,
      ":error_code": errorCode,
      ":description": storedDescription,
      ":now": now,
    },
  );

  if (inserted.rows[0]) {
    return { recorded: true, suppression: mapSuppressionRow(inserted.rows[0]) };
  }

  const current = await getDeliverySuppression({ db, chatId });
  return { recorded: false, suppression: current };
}

/**
 * Classify a send failure: terminal blocked/deactivated/chat-not-found become a
 * suppression row. A retryable class (including 429) does not. When `method` is
 * set, retryable failures are handed to `recordBotApiRetry`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {unknown} options.error
 * @param {string} [options.method]
 * @param {unknown} [options.params]
 * @param {number} [options.attempts]
 * @param {number} [options.now]
 */
export async function recordSendFailure(options) {
  const { db, chatId, error, method, params, attempts, now = Date.now() } = options || {};
  assertDb(db);
  assertChatId(chatId);
  const verdict = classifySuppressionReason(error);

  if (verdict.suppress && verdict.reason) {
    const recorded = await recordDeliverySuppression({
      db,
      chatId,
      reason: verdict.reason,
      source: SUPPRESSION_SOURCES.BOT_API,
      errorCode: verdict.classified.code,
      description: verdict.description,
      now,
    });
    return {
      suppressed: true,
      retry: false,
      recordedRetry: false,
      reason: verdict.reason,
      classified: verdict.classified,
      suppression: recorded.suppression,
    };
  }

  if (verdict.retry && typeof method === "string") {
    const retryRecord = await recordBotApiRetry({ db, method, params, error, attempts, now });
    return {
      suppressed: false,
      retry: true,
      recordedRetry: retryRecord.recorded === true,
      reason: null,
      classified: verdict.classified,
      retryRecord,
    };
  }

  return {
    suppressed: false,
    retry: verdict.retry,
    recordedRetry: false,
    reason: null,
    classified: verdict.classified,
  };
}

/**
 * Map a persisted `my_chat_member` status onto suppression.
 * Private `kicked` is blocked. A later private member/restricted/administrator/creator
 * status clears only `blocked` rows for that chat.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {string} options.chatType
 * @param {string} options.status
 * @param {number} [options.occurredAt]
 * @param {number} [options.now]
 */
export async function syncSuppressionFromMembership(options) {
  const { db, chatId, chatType, status, occurredAt, now = Date.now() } = options || {};
  assertDb(db);
  assertChatId(chatId);
  if (typeof chatType !== "string" || !chatType) throw new TypeError("chatType is required");
  if (typeof status !== "string" || !status) throw new TypeError("status is required");
  const at = occurredAt ?? now;
  assertTimestamp(at);

  if (isPrivateChat(chatType) && status === "kicked") {
    const recorded = await recordDeliverySuppression({
      db,
      chatId,
      reason: SUPPRESSION_REASONS.BLOCKED,
      source: SUPPRESSION_SOURCES.MEMBERSHIP,
      now: at,
    });
    return { suppressed: true, cleared: false, reason: SUPPRESSION_REASONS.BLOCKED, suppression: recorded.suppression };
  }

  if (isPrivateChat(chatType) && isPresentPrivateStatus(status)) {
    const cleared = await clearDeliverySuppression({ db, chatId, reason: SUPPRESSION_REASONS.BLOCKED });
    return { suppressed: false, cleared: cleared.cleared, reason: null };
  }

  return { suppressed: false, cleared: false, reason: null };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 */
export async function getDeliverySuppression(options) {
  const { db, chatId } = options || {};
  assertDb(db);
  assertChatId(chatId);
  const row = await db.get(
    `SELECT chat_id, reason, source, error_code, description, created_at, updated_at
     FROM gb_delivery_suppression
     WHERE chat_id = :chat_id`,
    { ":chat_id": chatId },
  );
  return row ? mapSuppressionRow(row) : null;
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 */
export async function isDeliverySuppressed(options) {
  return (await getDeliverySuppression(options)) != null;
}

/**
 * Skip a later outbox send when a suppression row exists.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 */
export async function shouldSendToChat(options) {
  const suppression = await getDeliverySuppression(options);
  if (suppression) {
    return { send: false, skip: true, reason: suppression.reason, suppression };
  }
  return { send: true, skip: false, reason: null, suppression: null };
}

/**
 * Do not enqueue an outbox row when the chat is already suppressed.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {() => Promise<unknown> | unknown} options.enqueue
 */
export async function enqueueUnlessSuppressed(options) {
  const { db, chatId, enqueue } = options || {};
  const decision = await shouldSendToChat({ db, chatId });
  if (decision.skip) {
    return { skipped: true, enqueued: false, reason: decision.reason, suppression: decision.suppression, job: null };
  }
  if (typeof enqueue !== "function") throw new TypeError("enqueue is required");
  const job = await enqueue();
  return { skipped: false, enqueued: true, reason: null, suppression: null, job };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {string} [options.reason] When set, only that reason is removed
 */
export async function clearDeliverySuppression(options) {
  const { db, chatId, reason } = options || {};
  assertDb(db);
  assertChatId(chatId);
  if (reason != null && (typeof reason !== "string" || !REASON_SET.has(reason))) {
    throw new TypeError("reason must be blocked, deactivated, or chat_not_found");
  }
  const result = reason
    ? await db.run(
        `DELETE FROM gb_delivery_suppression WHERE chat_id = :chat_id AND reason = :reason`,
        { ":chat_id": chatId, ":reason": reason },
      )
    : await db.run(`DELETE FROM gb_delivery_suppression WHERE chat_id = :chat_id`, { ":chat_id": chatId });
  return { cleared: result.rowsAffected > 0 };
}

/**
 * @param {object} row
 */
function mapSuppressionRow(row) {
  return {
    chatId: Number(row.chat_id),
    reason: String(row.reason),
    source: String(row.source),
    errorCode: row.error_code == null ? null : Number(row.error_code),
    description: row.description == null ? null : String(row.description),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** @param {string} chatType */
function isPrivateChat(chatType) {
  return chatType === "private";
}

/** @param {string} status */
function isPresentPrivateStatus(status) {
  return status === "member" || status === "restricted" || status === "administrator" || status === "creator";
}

/** @param {unknown} value */
function clipDescription(value) {
  if (value == null) return null;
  const text = String(value);
  return text.length > DESCRIPTION_MAX ? text.slice(0, DESCRIPTION_MAX) : text;
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}

/** @param {unknown} chatId */
function assertChatId(chatId) {
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    throw new TypeError("chatId must be a non-zero integer");
  }
}

/** @param {unknown} value */
function assertTimestamp(value) {
  if (!Number.isSafeInteger(value)) throw new TypeError("timestamp must be an integer in milliseconds");
}
