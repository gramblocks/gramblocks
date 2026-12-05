/**
 * Schema fragment for the bot's chat membership lifecycle state (my_chat_member).
 * Re-export `gbChatMemberships` from tgcloud/schema.js after reviewing the migration.
 *
 * Private chats where Telegram reports `kicked` are stored with `status = 'blocked'`
 * and `is_blocked = 1`.
 */
import { table, integer, text, index } from "sdk/db";

export const gbChatMemberships = table(
  "gb_chat_memberships",
  {
    chatId: integer("chat_id").primaryKey(),
    chatType: text("chat_type").notNull(),
    status: text("status").notNull(),
    rawStatus: text("raw_status").notNull(),
    oldStatus: text("old_status"),
    isMember: integer("is_member").notNull(),
    isBlocked: integer("is_blocked").notNull(),
    canSendMessages: integer("can_send_messages"),
    actorUserId: integer("actor_user_id"),
    botUserId: integer("bot_user_id"),
    eventDate: integer("event_date").notNull(),
    lastUpdateId: integer("last_update_id"),
    chatTitle: text("chat_title"),
    metaJson: text("meta_json").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    idx_gb_chat_memberships_status: index("idx_gb_chat_memberships_status").on(t.status, t.chatType),
    idx_gb_chat_memberships_blocked: index("idx_gb_chat_memberships_blocked").on(t.isBlocked, t.chatId),
  }),
);
