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

CREATE TABLE gb_kv_ttl (
  scope TEXT NOT NULL,
  kv_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, kv_key)
);

CREATE TABLE gb_delivery_suppression (
  chat_id INTEGER PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  error_code INTEGER,
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_update_dedup (
  scope TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  update_type TEXT,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fence INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, update_id)
);
CREATE INDEX idx_gb_update_dedup_prune ON gb_update_dedup (scope, status, update_id);

CREATE TABLE gb_update_dedup_watermarks (
  scope TEXT PRIMARY KEY NOT NULL,
  watermark_update_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_warn_rules (
  chat_id INTEGER PRIMARY KEY NOT NULL,
  threshold INTEGER NOT NULL,
  mode TEXT NOT NULL,
  duration_sec INTEGER,
  reset_on_punish INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_warn_states (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  total_count INTEGER NOT NULL,
  punish_status TEXT NOT NULL,
  punish_owner TEXT,
  punish_claimed_at INTEGER,
  last_punish_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE gb_warn_strikes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  event_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  cleared_at INTEGER,
  cleared_by INTEGER
);
CREATE INDEX idx_gb_warn_strikes_chat_user ON gb_warn_strikes (chat_id, user_id, status, id);
CREATE UNIQUE INDEX idx_gb_warn_strikes_event ON gb_warn_strikes (event_id);

CREATE TABLE gb_chat_memberships (
  chat_id INTEGER PRIMARY KEY NOT NULL,
  status TEXT NOT NULL,
  raw_status TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  is_member INTEGER NOT NULL,
  is_blocked INTEGER NOT NULL,
  can_send_messages INTEGER NOT NULL,
  update_id INTEGER,
  event_date INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_chat_memberships_status ON gb_chat_memberships (status, chat_type);
CREATE INDEX idx_gb_chat_memberships_blocked ON gb_chat_memberships (is_blocked, chat_id);

CREATE TABLE gb_join_requests (
  id TEXT PRIMARY KEY NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_chat_id INTEGER,
  request_date INTEGER NOT NULL,
  bio TEXT,
  invite_link TEXT,
  status TEXT NOT NULL,
  decision TEXT,
  decided_by INTEGER,
  decided_at INTEGER,
  open_key TEXT UNIQUE,
  outcome_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_join_requests_chat_status ON gb_join_requests (chat_id, status);

CREATE TABLE gb_join_captchas (
  id TEXT NOT NULL,
  event_id TEXT UNIQUE,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_join_captcha_subject ON gb_join_captchas (chat_id, user_id);

CREATE TABLE gb_outbox_dlq (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id INTEGER NOT NULL,
  fence INTEGER NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  quarantined_at INTEGER NOT NULL,
  requeued_at INTEGER
);
CREATE UNIQUE INDEX idx_gb_outbox_dlq_outbox_fence ON gb_outbox_dlq (outbox_id, fence);
CREATE INDEX idx_gb_outbox_dlq_status ON gb_outbox_dlq (status);
CREATE INDEX idx_gb_outbox_dlq_topic ON gb_outbox_dlq (topic, status);
CREATE INDEX idx_gb_outbox_dlq_outbox ON gb_outbox_dlq (outbox_id);

CREATE TABLE gb_start_deep_links (
  token TEXT PRIMARY KEY NOT NULL,
  workflow TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  target_user_id INTEGER,
  max_uses INTEGER,
  use_count INTEGER NOT NULL,
  idempotency_key TEXT UNIQUE,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_start_deep_links_status ON gb_start_deep_links (status);
CREATE INDEX idx_gb_start_deep_links_expires ON gb_start_deep_links (expires_at);
`;

/**
 * @param {ReturnType<typeof createSdkStyleDb>} db
 */
export function installDataBlockTables(db) {
  db.exec(DATA_BLOCK_DDL);
}
