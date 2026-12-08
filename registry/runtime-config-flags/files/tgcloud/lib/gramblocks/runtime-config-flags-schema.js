import { table, integer, text, primaryKey } from 'sdk/db'
export const gbRuntimeFlags = table('gb_runtime_flags', {
  chatId: integer('chat_id').notNull(),
  name: text('name').notNull(),
  enabled: integer('enabled').notNull(),
  usersJson: text('users_json'),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.name] }) }))
