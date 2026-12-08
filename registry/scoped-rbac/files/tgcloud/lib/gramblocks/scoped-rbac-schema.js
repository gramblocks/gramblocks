import { table, integer, text, primaryKey } from 'sdk/db'
export const gbScopedRoles = table('gb_scoped_roles', {
  scope: text('scope').notNull(),
  userId: integer('user_id').notNull(),
  role: text('role').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.scope, t.userId, t.role] }) }))
