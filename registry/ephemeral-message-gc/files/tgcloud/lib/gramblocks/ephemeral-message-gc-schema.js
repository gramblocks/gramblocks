import { table, integer, primaryKey, index } from 'sdk/db'
export const gbMessageCleanup = table('gb_message_cleanup', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  dueAt: integer('due_at').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.chatId, t.messageId] }),
  due: index('idx_gb_message_cleanup_due').on(t.chatId, t.dueAt),
}))
