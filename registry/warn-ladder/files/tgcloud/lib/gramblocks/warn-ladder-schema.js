/**
 * Schema fragment for per-chat warn-ladder rules, per-user strike counters,
 * and individual warning strike records.
 * Re-export `gbWarnRules`, `gbWarnStates`, and `gbWarnStrikes` from
 * `tgcloud/schema.js` after reviewing the migration.
 */
import { table, integer, text, primaryKey, index, uniqueIndex } from "sdk/db";

export const gbWarnRules = table("gb_warn_rules", {
  chatId: integer("chat_id").primaryKey(),
  threshold: integer("threshold").notNull(),
  mode: text("mode").notNull(),
  durationSec: integer("duration_sec"),
  resetOnPunish: integer("reset_on_punish").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const gbWarnStates = table(
  "gb_warn_states",
  {
    chatId: integer("chat_id").notNull(),
    userId: integer("user_id").notNull(),
    activeCount: integer("active_count").notNull(),
    totalCount: integer("total_count").notNull(),
    punishStatus: text("punish_status").notNull(),
    punishOwner: text("punish_owner"),
    punishClaimedAt: integer("punish_claimed_at"),
    lastPunishError: text("last_punish_error"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.chatId, t.userId] }),
  }),
);

export const gbWarnStrikes = table(
  "gb_warn_strikes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id").notNull(),
    userId: integer("user_id").notNull(),
    actorId: integer("actor_id").notNull(),
    reason: text("reason").notNull(),
    eventId: text("event_id"),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
    clearedAt: integer("cleared_at"),
    clearedBy: integer("cleared_by"),
  },
  (t) => ({
    chatUserIdx: index("idx_gb_warn_strikes_chat_user").on(t.chatId, t.userId, t.status, t.id),
    eventIdx: uniqueIndex("idx_gb_warn_strikes_event").on(t.eventId),
  }),
);

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const WARN_LADDER_DDL = `
CREATE TABLE IF NOT EXISTS gb_warn_rules (
  chat_id INTEGER PRIMARY KEY NOT NULL,
  threshold INTEGER NOT NULL,
  mode TEXT NOT NULL,
  duration_sec INTEGER,
  reset_on_punish INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gb_warn_states (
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

CREATE TABLE IF NOT EXISTS gb_warn_strikes (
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
CREATE INDEX IF NOT EXISTS idx_gb_warn_strikes_chat_user ON gb_warn_strikes (chat_id, user_id, status, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gb_warn_strikes_event ON gb_warn_strikes (event_id);
`;
