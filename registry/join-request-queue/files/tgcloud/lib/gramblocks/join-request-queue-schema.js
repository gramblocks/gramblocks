/**
 * Schema fragment for durable chat join requests.
 * Re-export `gbJoinRequests` from tgcloud/schema.js after reviewing the migration.
 *
 * `open_key` is `${chat_id}:${user_id}` while the row is pending, deciding, or
 * outcome_unknown, and NULL once the decision is approved or declined.
 * SQLite allows many NULLs in a UNIQUE column, so a later request can open
 * a new row after a definite decision. It cannot open a second row beside
 * an unresolved one.
 */
import { table, integer, text, index } from "sdk/db";

export const gbJoinRequests = table(
  "gb_join_requests",
  {
    id: text("id").primaryKey(),
    chatId: integer("chat_id").notNull(),
    userId: integer("user_id").notNull(),
    userChatId: integer("user_chat_id"),
    requestDate: integer("request_date").notNull(),
    bio: text("bio"),
    inviteLink: text("invite_link"),
    status: text("status").notNull(),
    decision: text("decision"),
    decidedBy: integer("decided_by"),
    decidedAt: integer("decided_at"),
    openKey: text("open_key").unique(),
    outcomeError: text("outcome_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    chatStatusIdx: index("idx_gb_join_requests_chat_status").on(t.chatId, t.status),
  }),
);

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const JOIN_REQUEST_QUEUE_DDL = `
CREATE TABLE IF NOT EXISTS gb_join_requests (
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
CREATE INDEX IF NOT EXISTS idx_gb_join_requests_chat_status
  ON gb_join_requests (chat_id, status);
`;
