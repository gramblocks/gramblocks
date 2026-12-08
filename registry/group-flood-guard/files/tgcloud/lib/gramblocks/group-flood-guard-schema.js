import { table, integer, primaryKey, index } from 'sdk/db'
export const gbFloodMessages = table('gb_flood_messages', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  userId: integer('user_id').notNull(),
  eventAt: integer('event_at').notNull(),
  deleted: integer('deleted').notNull().default(0),
}, t => ({
  pk: primaryKey({ columns: [t.chatId, t.messageId] }),
  member: index('idx_gb_flood_messages_member').on(t.chatId, t.userId, t.eventAt),
  expiry: index('idx_gb_flood_messages_expiry').on(t.chatId, t.eventAt),
}))
