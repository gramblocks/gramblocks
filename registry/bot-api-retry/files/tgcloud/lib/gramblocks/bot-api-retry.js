/**
 * Bot API error classification and optional deferred retry records.
 *
 * Classifies Telegram Bot API failures into retryable vs terminal using
 * documented error_code / retry_after parameters. The SDK exposes that code as
 * `BotApiError.code`. Persistence is optional and caller-driven — no scheduled
 * job assumptions.
 *
 * `listDueBotApiRetries` is a non-claiming read so a single caller can still
 * list, retry, and `deleteBotApiRetry` (manual recovery). Concurrent drains
 * must use `drainBotApiRetries` or `claimDueBotApiRetries`: the claim is a
 * conditional update of `next_attempt_at`, the same single-winner pattern as
 * outbox-lease, and it does not add columns. Residual: the read-only list does
 * not claim, so two overlapping list/retry/delete loops can still double-send.
 * A claim whose lease expires while the API call is still in flight can be
 * claimed again (at-least-once). `requeueBotApiRetry` only moves the due time.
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
  const code = integerCode(err.code) ?? integerCode(err.error_code);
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

/** @param {unknown} value */
function integerCode(value) {
  return Number.isInteger(value) ? /** @type {number} */ (value) : null;
}

const METHOD_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/**
 * Reject values that are not JSON. `undefined`, functions, bigint, NaN,
 * class instances, and circular graphs are not stored.
 * @param {unknown} params
 * @returns {string}
 */
function encodeJsonParams(params) {
  if (params == null) return "{}";
  if (!isPlainObject(params)) {
    throw new TypeError("params must be a JSON object");
  }
  assertJsonValue(params, "params", new Set());
  return JSON.stringify(params);
}

/** @param {unknown} value */
function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {Set<object>} seen
 */
function assertJsonValue(value, path, seen) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`non-JSON number at ${path}`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`non-JSON value at ${path}`);
  if (seen.has(value)) throw new TypeError("params contain a circular reference");
  if (Array.isArray(value)) {
    seen.add(value);
    for (let i = 0; i < value.length; i++) {
      if (value[i] === undefined) throw new TypeError(`non-JSON value at ${path}[${i}]`);
      assertJsonValue(value[i], `${path}[${i}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (!isPlainObject(value)) throw new TypeError(`non-JSON object at ${path}`);
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) throw new TypeError(`non-JSON value at ${path}.${key}`);
    assertJsonValue(value[key], `${path}.${key}`, seen);
  }
  seen.delete(value);
}

/**
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false }}
 */
function parseStoredParams(raw) {
  try {
    const value = JSON.parse(String(raw));
    if (!isPlainObject(value)) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/**
 * @param {object} row
 */
function mapRetryRow(row) {
  const parsed = parseStoredParams(row.params_json);
  return {
    id: Number(row.id),
    method: String(row.method),
    params: parsed.ok ? parsed.value : null,
    invalidPayload: !parsed.ok,
    errorCode: row.error_code == null ? null : Number(row.error_code),
    errorClass: String(row.error_class),
    retryAfterSec: row.retry_after_sec == null ? null : Number(row.retry_after_sec),
    nextAttemptAt: Number(row.next_attempt_at),
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
  };
}

/** @param {unknown} limit */
function assertLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer 1..100");
  }
}

/** @param {unknown} id */
function assertId(id) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError("id must be a positive integer");
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db is required");
  }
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
  if (typeof method !== "string" || !METHOD_RE.test(method)) {
    throw new TypeError("method must be a Bot API method name");
  }
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 100) {
    throw new TypeError("attempts must be an integer from 1 to 100");
  }
  const paramsJson = encodeJsonParams(params);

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
      ":params": paramsJson,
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
  assertDb(db);
  assertLimit(limit);
  const rows = await db.all(
    `SELECT id, method, params_json, error_code, error_class, retry_after_sec, next_attempt_at, attempts, created_at
     FROM gb_bot_api_retries
     WHERE next_attempt_at <= :now
     ORDER BY next_attempt_at ASC, id ASC
     LIMIT :limit`,
    { ":now": now, ":limit": limit },
  );
  return rows.map(mapRetryRow);
}

/**
 * Atomically lease due rows by moving `next_attempt_at` forward.
 * Two callers cannot receive the same id while the lease holds.
 * Does not call the Bot API. Invalid stored JSON is returned with
 * `invalidPayload: true` and `params: null` so it can be deleted manually.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.limit=10]
 * @param {number} [options.now]
 * @param {number} [options.leaseMs=60000]
 */
export async function claimDueBotApiRetries(options) {
  const { db, limit = 10, now = Date.now(), leaseMs = 60_000 } = options || {};
  assertDb(db);
  assertLimit(limit);
  if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) {
    throw new TypeError("leaseMs must be an integer from 1 to 86400000");
  }
  const candidates = await db.all(
    `SELECT id FROM gb_bot_api_retries
     WHERE next_attempt_at <= :now
     ORDER BY next_attempt_at ASC, id ASC
     LIMIT :limit`,
    { ":now": now, ":limit": limit },
  );
  const until = now + leaseMs;
  /** @type {ReturnType<typeof mapRetryRow>[]} */
  const claimed = [];
  for (const candidate of candidates) {
    const updated = await db.run(
      `UPDATE gb_bot_api_retries
       SET next_attempt_at = :until
       WHERE id = :id AND next_attempt_at <= :now
       RETURNING id, method, params_json, error_code, error_class, retry_after_sec, next_attempt_at, attempts, created_at`,
      { ":until": until, ":id": Number(candidate.id), ":now": now },
    );
    if (updated.rows[0]) claimed.push(mapRetryRow(updated.rows[0]));
  }
  return claimed;
}

/**
 * Claim due rows, call `apiInjected` once per valid payload, then delete or
 * reschedule. Invalid JSON is not sent. Terminal errors are deleted.
 * Retryable and unknown errors are rescheduled and are not called again by
 * this drain.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} [options.limit=10]
 * @param {number} [options.now]
 * @param {number} [options.leaseMs=60000]
 */
export async function drainBotApiRetries(options) {
  const { db, apiInjected, limit = 10, now = Date.now(), leaseMs = 60_000 } = options || {};
  if (typeof apiInjected !== "function") throw new TypeError("apiInjected is required");
  const claimed = await claimDueBotApiRetries({ db, limit, now, leaseMs });
  /** @type {object[]} */
  const results = [];
  for (const item of claimed) {
    if (item.invalidPayload || !METHOD_RE.test(item.method)) {
      results.push({ id: item.id, sent: false, reason: "invalid_payload" });
      continue;
    }
    try {
      await apiInjected(item.method, item.params);
      const deleted = await deleteBotApiRetry({ db, id: item.id });
      results.push({ id: item.id, sent: true, deleted: deleted.deleted });
    } catch (error) {
      const classified = classifyBotApiError(error);
      if (classified.class === "terminal") {
        await deleteBotApiRetry({ db, id: item.id });
        results.push({ id: item.id, sent: false, reason: "terminal", classified });
        continue;
      }
      const attempts = item.attempts + 1;
      const delaySec = classified.retryAfterSec ?? Math.min(60, 2 ** Math.min(attempts, 5));
      const nextAttemptAt = now + Math.max(delaySec, 1) * 1000;
      await db.run(
        `UPDATE gb_bot_api_retries
         SET error_code = :error_code,
             error_class = :error_class,
             retry_after_sec = :retry_after_sec,
             next_attempt_at = :next_attempt_at,
             attempts = :attempts
         WHERE id = :id`,
        {
          ":error_code": classified.code,
          ":error_class": classified.class,
          ":retry_after_sec": classified.retryAfterSec,
          ":next_attempt_at": nextAttemptAt,
          ":attempts": attempts,
          ":id": item.id,
        },
      );
      results.push({ id: item.id, sent: false, reason: "rescheduled", classified, nextAttemptAt });
    }
  }
  return { claimed: claimed.length, results };
}

/**
 * Make a row due again without calling the Bot API.
 * Use this, or `deleteBotApiRetry`, to recover a leased row by hand.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 * @param {number} [options.now]
 */
export async function requeueBotApiRetry(options) {
  const { db, id, now = Date.now() } = options || {};
  assertDb(db);
  assertId(id);
  const updated = await db.run(
    `UPDATE gb_bot_api_retries SET next_attempt_at = :now WHERE id = :id`,
    { ":now": now, ":id": id },
  );
  return { requeued: updated.rowsAffected > 0 };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 */
export async function deleteBotApiRetry(options) {
  const { db, id } = options || {};
  if (!db || typeof db.run !== "function") throw new Error("db is required");
  assertId(id);
  const result = await db.run(`DELETE FROM gb_bot_api_retries WHERE id = :id`, { ":id": id });
  return { deleted: result.rowsAffected > 0 };
}
