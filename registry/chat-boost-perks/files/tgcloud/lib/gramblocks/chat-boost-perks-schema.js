import { table, text, integer, index, primaryKey } from 'sdk/db'
export const gbBoostPerks = table('gb_boost_perks', {
  chatId: integer('chat_id').notNull(),
  boostId: text('boost_id').notNull(),
  userId: integer('user_id'),
  eventAt: integer('event_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  removed: integer('removed').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.chatId, t.boostId] }),
  user: index('idx_gb_boost_perks_user').on(t.chatId, t.userId, t.expiresAt),
}))
