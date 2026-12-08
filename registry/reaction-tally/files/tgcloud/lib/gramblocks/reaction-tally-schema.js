import { table, integer, text, primaryKey } from 'sdk/db'
export const gbReactionState = table('gb_reaction_state', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  actor: text('actor').notNull(),
  eventAt: integer('event_at').notNull(),
  updateId: integer('update_id').notNull(),
  countsJson: text('counts_json').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.messageId, t.actor] }) }))
