import { integer, table, text } from 'sdk/db';

/**
 * Immutable Stars settlement and payment event ledger (`gb_stars_ledger`).
 * Re-export `gbStarsLedger` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsLedger = table('gb_stars_ledger', {
  eventKey: text('event_key').primaryKey(),
  eventType: text('event_type').notNull(),
  telegramPaymentChargeId: text('telegram_payment_charge_id').notNull(),
  providerPaymentChargeId: text('provider_payment_charge_id'),
  orderId: text('order_id'),
  telegramUserId: integer('telegram_user_id').notNull(),
  sku: text('sku'),
  currency: text('currency').notNull(),
  amountStars: integer('amount_stars').notNull(),
  isRecurring: integer('is_recurring').notNull().default(0),
  isFirstRecurring: integer('is_first_recurring').notNull().default(0),
  subscriptionExpirationDate: integer('subscription_expiration_date'),
  grantState: text('grant_state').notNull(),
  lastError: text('last_error'),
  occurredAt: integer('occurred_at').notNull(),
  appliedAt: integer('applied_at'),
  updatedAt: integer('updated_at').notNull(),
});
