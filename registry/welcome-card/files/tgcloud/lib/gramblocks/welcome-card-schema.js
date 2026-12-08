import { table, integer, primaryKey } from 'sdk/db'
export const gbWelcomeReceipts = table('gb_welcome_receipts', {
  chatId: integer('chat_id').notNull(),
  joinMessageId: integer('join_message_id').notNull(),
  userId: integer('user_id').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.joinMessageId, t.userId] }) }))
