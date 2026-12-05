/**
 * Schema fragment for moderation reports.
 * Re-export `gbModReports` from tgcloud/schema.js after reviewing the migration.
 *
 * `event_id` is a caller-stable identifier (e.g. `update:<update_id>` or
 * `msg:<chat_id>:<message_id>`) used to prevent duplicate staff notifications
 * on Telegram redelivery. `notified` records whether the external sendMessage
 * completed; incomplete notifies require explicit recovery — never auto-retry.
 */
import { table, integer, text } from "sdk/db";

export const gbModReports = table("gb_mod_reports", {
  id: text("id").primaryKey(),
  eventId: text("event_id").unique(),
  chatId: integer("chat_id").notNull(),
  staffChatId: integer("staff_chat_id").notNull(),
  reporterId: integer("reporter_id").notNull(),
  targetUserId: integer("target_user_id"),
  targetMessageId: integer("target_message_id"),
  reason: text("reason").notNull(),
  status: text("status").notNull(),
  notified: integer("notified").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const MOD_REPORT_DDL = `
CREATE TABLE IF NOT EXISTS gb_mod_reports (
  id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT UNIQUE,
  chat_id INTEGER NOT NULL,
  staff_chat_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  target_user_id INTEGER,
  target_message_id INTEGER,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  notified INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;
