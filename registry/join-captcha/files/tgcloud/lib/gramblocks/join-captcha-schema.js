/**
 * Schema fragment for join captcha challenges.
 * Re-export `gbJoinCaptchas` from tgcloud/schema.js after reviewing the migration.
 *
 * One row per (chat, user) join challenge. `event_id` is the caller-stable
 * Telegram update identifier used to keep duplicate join updates on one
 * challenge; `status` is awaiting | admitting | admitted | expired.
 */
import { table, integer, text, uniqueIndex } from "sdk/db";

export const gbJoinCaptchas = table(
  "gb_join_captchas",
  {
    id: text("id").notNull(),
    eventId: text("event_id").unique(),
    chatId: integer("chat_id").notNull(),
    userId: integer("user_id").notNull(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    attempts: integer("attempts").notNull(),
  },
  (t) => ({
    idx_gb_join_captcha_subject: uniqueIndex("idx_gb_join_captcha_subject").on(t.chatId, t.userId),
  }),
);

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const JOIN_CAPTCHA_DDL = `
CREATE TABLE IF NOT EXISTS gb_join_captchas (
  id TEXT NOT NULL,
  event_id TEXT UNIQUE,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gb_join_captcha_subject ON gb_join_captchas (chat_id, user_id);
`;
