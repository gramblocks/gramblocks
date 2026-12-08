import { table, integer, text, primaryKey, index } from 'sdk/db'
export const gbRaidJoins = table('gb_raid_joins', {
  chatId: integer('chat_id').notNull(),
  eventId: integer('event_id').notNull(),
  userId: integer('user_id').notNull(),
  eventAt: integer('event_at').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.chatId, t.eventId, t.userId] }),
  recent: index('idx_gb_raid_joins_recent').on(t.chatId, t.eventAt),
}))
export const gbRaidLocks = table('gb_raid_locks', {
  chatId: integer('chat_id').primaryKey(),
  lockId: text('lock_id').notNull(),
  status: text('status').notNull(),
  previousJson: text('previous_json').notNull(),
  lockedJson: text('locked_json').notNull(),
})
