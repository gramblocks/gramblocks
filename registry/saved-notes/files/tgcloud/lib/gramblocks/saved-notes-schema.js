import { table, integer, text, primaryKey } from 'sdk/db'
export const gbSavedNotes = table('gb_saved_notes', {
  chatId: integer('chat_id').notNull(),
  name: text('name').notNull(),
  body: text('body').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.name] }) }))
