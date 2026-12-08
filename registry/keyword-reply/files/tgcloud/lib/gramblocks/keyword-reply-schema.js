import { table, integer, text, primaryKey } from 'sdk/db'
export const gbKeywordCooldowns = table('gb_keyword_cooldowns', {
  chatId: integer('chat_id').notNull(),
  phrase: text('phrase').notNull(),
  lastMessageId: integer('last_message_id').notNull(),
  nextAt: integer('next_at').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.phrase] }) }))
