import { integer, table, text } from 'sdk/db';

/**
 * Stars refund and reversal state (`gb_stars_refunds`).
 * Re-export `gbStarsRefunds` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsRefunds = table('gb_stars_refunds', {
  telegramPaymentChargeId: text('telegram_payment_charge_id').primaryKey(),
  telegramUserId: integer('telegram_user_id').notNull(),
  orderId: text('order_id'),
  amountStars: integer('amount_stars').notNull(),
  currency: text('currency').notNull(),
  source: text('source').notNull(),
  status: text('status').notNull(),
  reason: text('reason'),
  errorMessage: text('error_message'),
  requestedAt: integer('requested_at').notNull(),
  completedAt: integer('completed_at'),
  updatedAt: integer('updated_at').notNull(),
});
