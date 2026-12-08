import { integer, table, text } from 'sdk/db'
export const gbPaidMediaOffers = table('gb_paid_media_offers', {
  id: text('id').primaryKey().notNull(),
  requestJson: text('request_json').notNull(),
  messageId: integer('message_id'),
})
