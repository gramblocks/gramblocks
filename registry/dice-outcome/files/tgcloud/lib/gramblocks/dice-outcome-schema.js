import { table, integer, text, primaryKey } from 'sdk/db'
export const gbDiceOutcomes = table('gb_dice_outcomes', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  emoji: text('emoji').notNull(),
  value: integer('value').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.messageId] }) }))
