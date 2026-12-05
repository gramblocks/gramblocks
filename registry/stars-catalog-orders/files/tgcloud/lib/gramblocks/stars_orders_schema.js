import { integer, table, text } from 'sdk/db';

/**
 * Durable Stars order table (`gb_stars_orders`).
 * Re-export `gbStarsOrders` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsOrders = table('gb_stars_orders', {
  orderId: text('order_id').primaryKey(),
  telegramUserId: integer('telegram_user_id').notNull(),
  sku: text('sku').notNull(),
  kind: text('kind').notNull(),
  currency: text('currency').notNull(),
  expectedAmountStars: integer('expected_amount_stars').notNull(),
  subscriptionPeriod: integer('subscription_period'),
  status: text('status').notNull(),
  idempotencyKey: text('idempotency_key').unique(),
  payload: text('payload').notNull().unique(),
  invoiceUrl: text('invoice_url'),
  telegramPaymentChargeId: text('telegram_payment_charge_id').unique(),
  providerPaymentChargeId: text('provider_payment_charge_id'),
  metadataJson: text('metadata_json'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  settledAt: integer('settled_at'),
  refundedAt: integer('refunded_at'),
});
