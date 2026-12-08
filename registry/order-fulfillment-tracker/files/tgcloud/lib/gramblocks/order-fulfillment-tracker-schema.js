import { table, text, integer } from 'sdk/db'
export const gbOrderFulfillment = table('gb_order_fulfillment', {
  chargeId: text('charge_id').primaryKey().notNull(),
  chatId: integer('chat_id').notNull(),
  status: text('status').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
