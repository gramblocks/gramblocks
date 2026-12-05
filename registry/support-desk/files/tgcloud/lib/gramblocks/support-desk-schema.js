/**
 * Schema fragment for forum-topic support tickets.
 * Re-export `gbSupportTickets` from tgcloud/schema.js after reviewing the migration.
 *
 * `open_key` is `${staff_chat_id}:${user_id}` while status is open (unique claim),
 * and NULL when closed (SQLite allows many NULLs in a UNIQUE column).
 * Pending claims use message_thread_id = -user_id (non-routable) until adopt.
 */
import { table, integer, text, uniqueIndex } from "sdk/db";

export const gbSupportTickets = table(
  "gb_support_tickets",
  {
    id: text("id").primaryKey(),
    userId: integer("user_id").notNull(),
    staffChatId: integer("staff_chat_id").notNull(),
    messageThreadId: integer("message_thread_id").notNull(),
    status: text("status").notNull(),
    openKey: text("open_key").unique(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({idx_gb_support_thread: uniqueIndex("idx_gb_support_thread").on(t.staffChatId, t.messageThreadId)}),
);

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const SUPPORT_DESK_DDL = `
CREATE TABLE IF NOT EXISTS gb_support_tickets (
  id TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL,
  staff_chat_id INTEGER NOT NULL,
  message_thread_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  open_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gb_support_thread
  ON gb_support_tickets (staff_chat_id, message_thread_id);
`;
