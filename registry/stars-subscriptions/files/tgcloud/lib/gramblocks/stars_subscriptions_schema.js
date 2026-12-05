import { integer, table, text } from 'sdk/db';

/**
 * Recurring Telegram Stars subscription state (`gb_stars_subscriptions`).
 * Re-export `gbStarsSubscriptions` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsSubscriptions = table('gb_stars_subscriptions', {
  subscriptionKey: text('subscription_key').primaryKey(),
  telegramUserId: integer('telegram_user_id').notNull(),
  sku: text('sku').notNull(),
  entitlementId: text('entitlement_id').notNull(),
  orderId: text('order_id').notNull(),
  initialChargeId: text('initial_charge_id').notNull(),
  latestChargeId: text('latest_charge_id').notNull(),
  status: text('status').notNull(),
  subscriptionPeriod: integer('subscription_period').notNull(),
  currentPeriodEnd: integer('current_period_end').notNull(),
  renewalCount: integer('renewal_count').notNull().default(1),
  canceledAt: integer('canceled_at'),
  updatedAt: integer('updated_at').notNull(),
});
