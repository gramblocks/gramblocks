import { table, integer, primaryKey } from 'sdk/db'
export const gbDiscussionHeaders = table('gb_discussion_headers', {
  chatId: integer('chat_id').notNull(),
  rootId: integer('root_id').notNull(),
  headerId: integer('header_id'),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.rootId] }) }))
