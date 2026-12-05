/**
 * Persistent fixed-window rate limiter for Telegram Serverless.
 *
 * Use for per-user command bursts, per-chat sendMessage pacing, or Mini App
 * RPC abuse control. Capacity quotas belong in usage-quota (distinct mechanic).
 *
 * Concurrency: a single INSERT…ON CONFLICT…WHERE statement decides allowance.
 * No multi-statement transactions.
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.key Bucket identity, e.g. `cmd:user:42` or `send:chat:-1001`
 * @param {number} options.limit Max events per window (integer ≥ 1)
 * @param {number} options.windowMs Window length in milliseconds (≥ 1)
 * @param {number} [options.now] Epoch ms; inject for tests
 * @returns {Promise<{ allowed: boolean, count: number, windowStart: number, retryAfterMs: number }>}
 */
export async function takeRateLimitToken(options) {
  const { db, key, limit, windowMs, now = Date.now() } = options || {};
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") throw new Error("db with run/get is required");
  if (typeof key !== "string" || key.length === 0 || key.length > 256) {
    throw new Error("key must be a non-empty string ≤ 256 chars");
  }
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  if (!Number.isInteger(windowMs) || windowMs < 1) throw new Error("windowMs must be a positive integer");
  if (!Number.isFinite(now)) throw new Error("now must be finite");

  const windowStart = Math.floor(now / windowMs) * windowMs;

  const result = await db.run(
    `INSERT INTO gb_rate_limits (bucket_key, window_start, count, updated_at)
     VALUES (:key, :window_start, 1, :now)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE
         WHEN excluded.window_start > gb_rate_limits.window_start THEN 1
         ELSE gb_rate_limits.count + 1
       END,
       window_start = CASE
         WHEN excluded.window_start > gb_rate_limits.window_start THEN excluded.window_start
         ELSE gb_rate_limits.window_start
       END,
       updated_at = max(gb_rate_limits.updated_at, excluded.updated_at)
     WHERE excluded.window_start > gb_rate_limits.window_start
        OR (excluded.window_start = gb_rate_limits.window_start AND gb_rate_limits.count < :limit)
     RETURNING count, window_start`,
    {
      ":key": key,
      ":window_start": windowStart,
      ":now": now,
      ":limit": limit,
    },
  );

  if (result.rowsAffected > 0 && result.rows[0]) {
    const row = result.rows[0];
    return {
      allowed: true,
      count: Number(row.count),
      windowStart: Number(row.window_start),
      retryAfterMs: 0,
    };
  }

  const current = await db.get(
    `SELECT count, window_start FROM gb_rate_limits WHERE bucket_key = :key`,
    { ":key": key },
  );
  const ws = Number(current?.window_start ?? windowStart);
  return {
    allowed: false,
    count: Number(current?.count ?? limit),
    windowStart: ws,
    retryAfterMs: Math.max(0, ws + windowMs - now),
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.key
 */
export async function getRateLimitState(options) {
  const { db, key } = options || {};
  return db.get(`SELECT bucket_key, window_start, count, updated_at FROM gb_rate_limits WHERE bucket_key = :key`, {
    ":key": key,
  });
}
