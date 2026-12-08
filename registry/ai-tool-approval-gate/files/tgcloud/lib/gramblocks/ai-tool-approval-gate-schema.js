import { table, integer, text } from 'sdk/db'
export const gbToolProposals = table('gb_tool_proposals', {
  id: text('id').primaryKey().notNull(),
  chatId: integer('chat_id').notNull(),
  tool: text('tool').notNull(),
  inputJson: text('input_json').notNull(),
  expiresAt: integer('expires_at').notNull(),
  status: text('status').notNull(),
  approvedBy: integer('approved_by'),
})
