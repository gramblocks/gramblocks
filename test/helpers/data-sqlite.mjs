/**
 * Minimal Telegram Serverless-style raw SQL adapter on node:sqlite.
 * Mirrors platform db.run / db.get / db.all with named `:param` bindings.
 * Run results use { rowsAffected, lastInsertRowid, rows } like core.telegram.org/bots/serverless.
 */
import { DatabaseSync } from "node:sqlite";

/**
 * @param {string} [filename=':memory:']
 */
export function createSdkStyleDb(filename = ":memory:") {
  const sqlite = new DatabaseSync(filename);
  sqlite.exec("PRAGMA foreign_keys = OFF");

  /**
   * @param {string} query
   * @param {Record<string, unknown>} [params]
   */
  function bindArgs(query, params) {
    if (!params) return [];
    // node:sqlite accepts a named-parameter object as the sole bind argument.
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
      const args = bindArgs(query, params);
      if (/\breturning\b/i.test(query)) {
        const rows = stmt.all(...args).map((r) => ({ ...r }));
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
      const row = sqlite.prepare(query).get(...bindArgs(query, params));
      return row ? { ...row } : null;
    },

    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async all(query, params) {
      return sqlite.prepare(query).all(...bindArgs(query, params)).map((r) => ({ ...r }));
    },
  };
}

/** DDL matching each block schema fragment (no foreign keys). */
export const DATA_BLOCK_DDL = `
CREATE TABLE gb_rate_limits (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_idempotency (
  scope TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, idem_key)
);

CREATE TABLE gb_sessions (
  scope TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, user_id)
);

CREATE TABLE gb_usage_quotas (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  period_key TEXT NOT NULL,
  used INTEGER NOT NULL,
  limit_value INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, subject, period_key)
);

CREATE TABLE gb_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fence INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_outbox_claim ON gb_outbox (status, available_at, id);

CREATE TABLE gb_bot_api_retries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  method TEXT NOT NULL,
  params_json TEXT NOT NULL,
  error_code INTEGER,
  error_class TEXT NOT NULL,
  retry_after_sec INTEGER,
  next_attempt_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE gb_op_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_op_journal_created ON gb_op_journal (created_at);

CREATE TABLE gb_user_profiles (
  user_id INTEGER PRIMARY KEY NOT NULL,
  display_name TEXT,
  meta_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_user_retention_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  operation TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/**
 * @param {ReturnType<typeof createSdkStyleDb>} db
 */
export function installDataBlockTables(db) {
  db.exec(DATA_BLOCK_DDL);
}
