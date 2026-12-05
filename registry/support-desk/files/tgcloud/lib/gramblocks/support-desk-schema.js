/**
 * Schema fragment for forum-topic support tickets.
 * Re-export `gbSupportTickets` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbSupportTickets = table("gb_support_tickets", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull(),
  staffChatId: integer("staff_chat_id").notNull(),
  messageThreadId: integer("message_thread_id").notNull(),
  status: text("status").notNull(),
  createdAt: integer("created_at").notNull(),
});
