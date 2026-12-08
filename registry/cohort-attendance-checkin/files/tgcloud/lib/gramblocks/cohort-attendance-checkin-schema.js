import { table, integer, text, primaryKey } from 'sdk/db'
export const gbCohortSessions = table('gb_cohort_sessions', {
  id: text('id').primaryKey().notNull(),
  chatId: integer('chat_id').notNull(),
  token: text('token').notNull().unique(),
  expiresAt: integer('expires_at').notNull(),
})
export const gbCohortAttendance = table('gb_cohort_attendance', {
  sessionId: text('session_id').notNull(),
  userId: integer('user_id').notNull(),
  checkedAt: integer('checked_at').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.sessionId, t.userId] }) }))
