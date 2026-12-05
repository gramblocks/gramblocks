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
  /**
   * Compare-and-swap token for Bot API invoice issuance.
   * Null on legacy `created` rows, which stay issuable. A non-null token while
   * `status` is still `created` means a worker owns the external call. Peers
   * must not call createInvoiceLink or sendInvoice. A crashed claim stays
   * fail-closed (`in_progress`) until reconciliation confirms whether Telegram
   * already created an invoice — do not clear the token to force a replay.
   */
  issuanceClaim: text('issuance_claim'),
  /**
   * Immutable Telegram `pre_checkout_query.id` once claimed.
   * Replays of the same query ID are allowed; a distinct query ID on the same
   * one-time order is rejected to prevent double charges. If `answerPreCheckoutQuery`
   * outcome is unknown, create a fresh order only after receipt reconciliation.
   */
  preCheckoutQueryId: text('pre_checkout_query_id'),
  /**
   * Exclusive token for the worker that moved the order to `pre_checked`.
   * A post-claim deadline release is valid only while this token still matches
   * and `preCheckoutAnswerIntent` is null. Legacy `pre_checked` rows keep this
   * null and are not released, because an earlier approval cannot be disproved.
   */
  preCheckoutClaimToken: text('pre_checkout_claim_token'),
  /**
   * `approve` once any worker commits to `answerPreCheckoutQuery({ ok: true })`.
   * `reject` is a short-lived fence on an otherwise open order so a peer cannot
   * approve during a pre-claim timeout answer. Null means no answer is committed.
   * Release of a pre-checkout claim requires this column to be null.
   */
  preCheckoutAnswerIntent: text('pre_checkout_answer_intent'),
  telegramPaymentChargeId: text('telegram_payment_charge_id').unique(),
  providerPaymentChargeId: text('provider_payment_charge_id'),
  metadataJson: text('metadata_json'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  settledAt: integer('settled_at'),
  refundedAt: integer('refunded_at'),
});
