/**
 * Bot API error classification and optional deferred retry records.
 *
 * Classifies Telegram Bot API failures into retryable vs terminal using
 * documented error_code / retry_after parameters. Persistence is optional and
 * caller-driven — no scheduled job assumptions.
 *
 * @see https://core.telegram.org/bots/api#making-requests
 * @see https://core.telegram.org/bots/api#responseparameters
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @param {unknown} error BotApiError-like or plain object with code/description/parameters
 * @returns {{ class: 'retryable' | 'terminal' | 'unknown', code: number | null, retryAfterSec: number | null, reason: string }}
 */
export function classifyBotApiError(error) {
  const err = /** @type {{ code?: number, error_code?: number, description?: string, message?: string, parameters?: { retry_after?: number } }} */ (
    error && typeof error === "object" ? error : {}
  );
  const code = Number.isFinite(err.code) ? Number(err.code) : Number.isFinite(err.error_code) ? Number(err.error_code) : null;
  const description = String(err.description || err.message || "");
  const retryAfter =
    err.parameters && Number.isFinite(err.parameters.retry_after)
      ? Math.max(0, Math.floor(Number(err.parameters.retry_after)))
      : null;

  if (code === 429 || /too many requests|retry after/i.test(description)) {
    const parsedFromText = retryAfter == null ? parseRetryAfterSeconds(description) : null;
    return {
      class: "retryable",
      code: code ?? 429,
      retryAfterSec: retryAfter ?? parsedFromText ?? 1,
      reason: "flood_or_rate_limit",
    };
  }

  if (code != null && code >= 500) {
    return { class: "retryable", code, retryAfterSec: retryAfter ?? 1, reason: "server_error" };
  }

  if (code === 403 || /bot was blocked|forbidden|chat not found|user is deactivated/i.test(description)) {
    return { class: "terminal", code: code ?? 403, retryAfterSec: null, reason: "forbidden_or_unreachable" };
  }

  if (code === 400) {
    // "message is not modified" is terminal for retries of the same edit.
    return { class: "terminal", code: 400, retryAfterSec: null, reason: "bad_request" };
  }

  if (code === 401 || code === 404) {
    return { class: "terminal", code, retryAfterSec: null, reason: "auth_or_missing" };
  }

  if (code == null && /network|timeout|econnreset|fetch failed/i.test(description)) {
    return { class: "retryable", code: null, retryAfterSec: 1, reason: "transport" };
  }

  return { class: "unknown", code, retryAfterSec: retryAfter, reason: "unclassified" };
}

/**
 * @param {string} description
 */
function parseRetryAfterSeconds(description) {
  const m = /retry after (\d+)/i.exec(description);
  return m ? Number(m[1]) : null;
}

/**
 * Persist a retryable call for a later caller-driven drain.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.method Bot API method name
 * @param {unknown} options.params
 * @param {unknown} options.error
 * @param {number} [options.attempts]
 * @param {number} [options.now]
 */
export async function recordBotApiRetry(options) {
  const { db, method, params, error, attempts = 1, now = Date.now() } = options || {};
  if (!db || typeof db.run !== "function") throw new Error("db is required");
  if (typeof method !== "string" || !method) throw new Error("method is required");

  const classified = classifyBotApiError(error);
  if (classified.class === "terminal") {
    return { recorded: false, classified };
  }

  const delaySec = classified.retryAfterSec ?? Math.min(60, 2 ** Math.min(attempts, 5));
  const nextAttemptAt = now + delaySec * 1000;
  const inserted = await db.run(
    `INSERT INTO gb_bot_api_retries (
       method, params_json, error_code, error_class, retry_after_sec, next_attempt_at, attempts, created_at
     ) VALUES (
       :method, :params, :error_code, :error_class, :retry_after_sec, :next_attempt_at, :attempts, :now
     )
     RETURNING id, next_attempt_at`,
    {
      ":method": method,
      ":params": JSON.stringify(params ?? {}),
      ":error_code": classified.code,
      ":error_class": classified.class,
      ":retry_after_sec": classified.retryAfterSec,
      ":next_attempt_at": nextAttemptAt,
      ":attempts": attempts,
      ":now": now,
    },
  );

  return {
    recorded: true,
    classified,
    id: Number(inserted.rows[0].id),
    nextAttemptAt: Number(inserted.rows[0].next_attempt_at),
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.limit=10]
 * @param {number} [options.now]
 */
export async function listDueBotApiRetries(options) {
  const { db, limit = 10, now = Date.now() } = options || {};
  if (!db || typeof db.all !== "function") throw new Error("db is required");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer 1..100");
  }
  const rows = await db.all(
    `SELECT id, method, params_json, error_code, error_class, retry_after_sec, next_attempt_at, attempts, created_at
     FROM gb_bot_api_retries
     WHERE next_attempt_at <= :now
     ORDER BY next_attempt_at ASC, id ASC
     LIMIT :limit`,
    { ":now": now, ":limit": limit },
  );
  return rows.map((row) => ({
    id: Number(row.id),
    method: String(row.method),
    params: JSON.parse(String(row.params_json)),
    errorCode: row.error_code == null ? null : Number(row.error_code),
    errorClass: String(row.error_class),
    retryAfterSec: row.retry_after_sec == null ? null : Number(row.retry_after_sec),
    nextAttemptAt: Number(row.next_attempt_at),
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
  }));
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 */
export async function deleteBotApiRetry(options) {
  const { db, id } = options || {};
  const result = await db.run(`DELETE FROM gb_bot_api_retries WHERE id = :id`, { ":id": id });
  return { deleted: result.rowsAffected > 0 };
}
