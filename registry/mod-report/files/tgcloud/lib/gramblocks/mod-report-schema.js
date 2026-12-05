/**
 * Schema fragment for moderation reports.
 * Re-export `gbModReports` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbModReports = table("gb_mod_reports", {
  id: text("id").primaryKey(),
  chatId: integer("chat_id").notNull(),
  reporterId: integer("reporter_id").notNull(),
  targetUserId: integer("target_user_id"),
  targetMessageId: integer("target_message_id"),
  reason: text("reason").notNull(),
  status: text("status").notNull(),
  createdAt: integer("created_at").notNull(),
});
