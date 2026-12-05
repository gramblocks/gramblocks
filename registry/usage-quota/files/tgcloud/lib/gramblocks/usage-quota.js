/**
 * Atomic aggregate usage quotas for Telegram bots and Mini Apps.
 *
 * Distinct from persistent-rate-limit: quotas track cumulative capacity in a
 * named period (day/month/lifetime), allow multi-unit consume, and do not
 * imply short-window velocity control. No pricing or ledger logic.
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * UTC calendar day key `YYYY-MM-DD`.
 * @param {number} [now]
 */
export function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * UTC calendar month key `YYYY-MM`.
 * @param {number} [now]
 */
export function utcMonthKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope Feature name, e.g. `ai_replies`
 * @param {string} options.subject Who is capped, e.g. `user:42` or `chat:-100`
 * @param {string} options.periodKey Stable period id from utcDayKey / utcMonthKey / `lifetime`
 * @param {number} options.limit Hard cap for this period
 * @param {number} [options.amount=1] Units to consume
 * @param {number} [options.now]
 * @returns {Promise<{ allowed: boolean, used: number, limit: number, remaining: number }>}
 */
export async function consumeUsageQuota(options) {
  const {
    db,
    scope,
    subject,
    periodKey,
    limit,
    amount = 1,
    now = Date.now(),
  } = options || {};
  assertQuotaIds({ db, scope, subject, periodKey, limit });
  if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("amount must be a positive integer");
  if (!Number.isFinite(now)) throw new Error("now must be finite");

  const inserted = await db.run(
    `INSERT INTO gb_usage_quotas (scope, subject, period_key, used, limit_value, updated_at)
     SELECT :scope, :subject, :period_key, :amount, :limit, :now
     WHERE :amount <= :limit
     ON CONFLICT(scope, subject, period_key) DO UPDATE SET
       used = gb_usage_quotas.used + excluded.used,
       limit_value = excluded.limit_value,
       updated_at = excluded.updated_at
     WHERE gb_usage_quotas.used <= excluded.limit_value - excluded.used
     RETURNING used, limit_value`,
    {
      ":scope": scope,
      ":subject": subject,
      ":period_key": periodKey,
      ":amount": amount,
      ":limit": limit,
      ":now": now,
    },
  );

  if (inserted.rowsAffected > 0 && inserted.rows[0]) {
    const used = Number(inserted.rows[0].used);
    const lim = Number(inserted.rows[0].limit_value);
    return { allowed: true, used, limit: lim, remaining: lim - used };
  }

  const current = await getUsageQuota({ db, scope, subject, periodKey });
  const used = current?.used ?? 0;
  const lim = current?.limit ?? limit;
  return { allowed: false, used, limit: lim, remaining: Math.max(0, lim - used) };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {string} options.subject
 * @param {string} options.periodKey
 */
export async function getUsageQuota(options) {
  const { db, scope, subject, periodKey } = options || {};
  const row = await db.get(
    `SELECT used, limit_value, updated_at FROM gb_usage_quotas
     WHERE scope = :scope AND subject = :subject AND period_key = :period_key`,
    { ":scope": scope, ":subject": subject, ":period_key": periodKey },
  );
  if (!row) return null;
  return {
    used: Number(row.used),
    limit: Number(row.limit_value),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * @param {{ db: SdkDb, scope: string, subject: string, periodKey: string, limit: number }} input
 */
function assertQuotaIds(input) {
  const { db, scope, subject, periodKey, limit } = input;
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
  if (typeof scope !== "string" || !scope || scope.length > 128) throw new Error("invalid scope");
  if (typeof subject !== "string" || !subject || subject.length > 128) throw new Error("invalid subject");
  if (typeof periodKey !== "string" || !periodKey || periodKey.length > 64) {
    throw new Error("invalid periodKey");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
}
