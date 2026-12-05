/**
 * User data export and deletion helpers for Telegram privacy workflows.
 *
 * Sources are explicit table/column descriptors passed by the developer —
 * this block never invents env APIs or scans arbitrary tables. Deletes are
 * bounded per table. An audit row is written to gb_user_retention_log.
 *
 * @see https://core.telegram.org/bots/faq#what-messages-will-my-bot-get
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} UserDataSource
 * @property {string} name Logical source name in the export
 * @property {string} table SQL table (must match /^gb_[a-z0-9_]+$/)
 * @property {string} userIdColumn Column holding the Telegram user id
 * @property {number} [limit=500] Max rows exported/deleted per call
 */

export const DEFAULT_USER_PROFILE_SOURCE = Object.freeze({
  name: "profile",
  table: "gb_user_profiles",
  userIdColumn: "user_id",
  limit: 1,
});

const TABLE_RE = /^gb_[a-z0-9_]+$/;
const COLUMN_RE = /^[a-z][a-z0-9_]*$/;

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.userId
 * @param {string} [options.displayName]
 * @param {unknown} [options.meta]
 * @param {number} [options.now]
 */
export async function upsertUserProfile(options) {
  const { db, userId, displayName = null, meta = {}, now = Date.now() } = options || {};
  assertDb(db);
  assertUserId(userId);
  await db.run(
    `INSERT INTO gb_user_profiles (user_id, display_name, meta_json, updated_at)
     VALUES (:user_id, :display_name, :meta, :now)
     ON CONFLICT(user_id) DO UPDATE SET
       display_name = excluded.display_name,
       meta_json = excluded.meta_json,
       updated_at = excluded.updated_at`,
    {
      ":user_id": userId,
      ":display_name": displayName,
      ":meta": JSON.stringify(meta),
      ":now": now,
    },
  );
  return { ok: true };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.userId
 * @param {UserDataSource[]} [options.sources]
 * @param {number} [options.now]
 */
export async function exportUserData(options) {
  const {
    db,
    userId,
    sources = [DEFAULT_USER_PROFILE_SOURCE],
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertUserId(userId);
  const selected = normalizeSources(sources);

  /** @type {Record<string, object[]>} */
  const data = {};
  /** @type {{ name: string, count: number, truncated: boolean }[]} */
  const summary = [];

  for (const { table, userIdColumn, name, limit } of selected) {
    const rows = await db.all(
      `SELECT * FROM ${table} WHERE ${userIdColumn} = :user_id LIMIT :limit`,
      { ":user_id": userId, ":limit": limit + 1 },
    );
    data[name] = rows.slice(0, limit);
    summary.push({ name, count: data[name].length, truncated: rows.length > limit });
  }

  await db.run(
    `INSERT INTO gb_user_retention_log (user_id, operation, detail_json, created_at)
     VALUES (:user_id, 'export', :detail, :now)`,
    {
      ":user_id": userId,
      ":detail": JSON.stringify({ summary }),
      ":now": now,
    },
  );

  return { userId, exportedAt: now, data, summary, complete: summary.every((item) => !item.truncated) };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.userId
 * @param {UserDataSource[]} [options.sources]
 * @param {number} [options.now]
 */
export async function deleteUserData(options) {
  const {
    db,
    userId,
    sources = [DEFAULT_USER_PROFILE_SOURCE],
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertUserId(userId);
  const selected = normalizeSources(sources);

  /** @type {{ name: string, deleted: number, remaining: boolean }[]} */
  const summary = [];
  for (const { table, userIdColumn, name, limit } of selected) {
    // Bounded delete: remove at most `limit` matching rows per call.
    const deleted = await db.run(
      `DELETE FROM ${table}
       WHERE ${userIdColumn} = :user_id
         AND rowid IN (
           SELECT rowid FROM ${table}
           WHERE ${userIdColumn} = :user_id
           LIMIT :limit
         )`,
      { ":user_id": userId, ":limit": limit },
    );
    const remaining = await db.get(
      `SELECT 1 AS remaining FROM ${table} WHERE ${userIdColumn} = :user_id LIMIT 1`,
      { ":user_id": userId },
    );
    summary.push({ name, deleted: deleted.rowsAffected, remaining: Boolean(remaining) });
  }

  await db.run(
    `INSERT INTO gb_user_retention_log (user_id, operation, detail_json, created_at)
     VALUES (:user_id, 'delete', :detail, :now)`,
    {
      ":user_id": userId,
      ":detail": JSON.stringify({ summary }),
      ":now": now,
    },
  );

  return { userId, deletedAt: now, summary, complete: summary.every((item) => !item.remaining) };
}

/**
 * @param {UserDataSource} source
 */
function normalizeSource(source) {
  if (!source || typeof source !== "object") throw new Error("invalid source");
  const name = String(source.name || "");
  const table = String(source.table || "");
  const userIdColumn = String(source.userIdColumn || "");
  const limit = source.limit == null ? 500 : Number(source.limit);
  if (!name || name.length > 64 || Object.hasOwn(Object.prototype, name)) throw new Error("source.name invalid");
  if (!TABLE_RE.test(table)) throw new Error(`refusing table name: ${table}`);
  if (!COLUMN_RE.test(userIdColumn)) throw new Error(`refusing column name: ${userIdColumn}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) {
    throw new Error("source.limit must be an integer 1..5000");
  }
  return { name, table, userIdColumn, limit };
}

function normalizeSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) throw new Error("sources required");
  const normalized = sources.map(normalizeSource);
  if (new Set(normalized.map(({ name }) => name)).size !== normalized.length) {
    throw new Error("source names must be unique");
  }
  return normalized;
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }
}

function assertUserId(userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("userId must be a positive Telegram user ID");
}
