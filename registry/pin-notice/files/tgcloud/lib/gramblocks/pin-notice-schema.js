import { table, integer, primaryKey } from 'sdk/db'
export const gbPinNotices = table('gb_pin_notices', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  pinned: integer('pinned').notNull(),
  pending: integer('pending').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.messageId] }) }))
