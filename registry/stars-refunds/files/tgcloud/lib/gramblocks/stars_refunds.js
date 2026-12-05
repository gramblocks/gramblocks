import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, ne } from 'sdk/db';
import {
  STARS_CURRENCY,
  StarsOrderError,
  assertTelegramUserId,
  decodeInvoicePayload,
  defaultNowSeconds,
} from './stars_orders.js';
import { gbStarsOrders } from './stars_orders_schema.js';
import { refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsLedger } from './stars_settlement_schema.js';
import { revokeEntitlementByCharge } from './stars_entitlements.js';
import { gbStarsRefunds } from './stars_refunds_schema.js';

export { gbStarsRefunds };

/**
 * Issue a full Telegram Stars refund via `api.refundStarPayment`, record the reversal
 * in `gb_stars_ledger` and `gb_stars_refunds`, mark the order `'refunded'`, and revoke entitlements.
 * Prevents duplicate refunds and cross-user charge refunds. Leaves entitlements intact if Bot API fails.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.telegramPaymentChargeId
 * @param {string} [params.reason='merchant_refund']
 * @param {(ctx: { telegramUserId: number, telegramPaymentChargeId: string, orderId: string | null, amountStars: number, reason: string, nowSec: number }) => Promise<void> | void} [params.onRevoke]
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<{
 *   status: 'refunded' | 'already_refunded' | 'in_progress',
 *   duplicate: boolean,
 *   refund: Record<string, unknown>,
 *   revokedEntitlements: Record<string, unknown>[]
 * }>}
 */
export async function issueStarRefund({
  telegramUserId,
  telegramPaymentChargeId,
  reason = 'merchant_refund',
  onRevoke,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof telegramPaymentChargeId !== 'string' || telegramPaymentChargeId.length === 0) {
    throw new StarsOrderError('INVALID_CHARGE_ID', 'telegramPaymentChargeId is required');
  }

  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(telegramPaymentChargeId)))
    .get();

  if (!settlement) {
    throw new StarsOrderError('SETTLEMENT_NOT_FOUND', `No settlement found for charge ${telegramPaymentChargeId}`);
  }
  if (settlement.telegramUserId !== userId) {
    throw new StarsOrderError('USER_MISMATCH', 'Charge ID belongs to a different Telegram user');
  }

  const priorRefundLedger = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(telegramPaymentChargeId)))
    .get();

  const existingRefundRow = await db
    .select()
    .from(gbStarsRefunds)
    .where(eq(gbStarsRefunds.telegramPaymentChargeId, telegramPaymentChargeId))
    .get();

  if (priorRefundLedger || existingRefundRow?.status === 'completed') {
    return {
      status: 'already_refunded',
      duplicate: true,
      refund: existingRefundRow ?? { telegramPaymentChargeId, status: 'completed' },
      revokedEntitlements: [],
    };
  }

  const nowSec = now();
  let claimRow = null;

  if (!existingRefundRow) {
    const inserted = await db
      .insert(gbStarsRefunds)
      .values({
        telegramPaymentChargeId,
        telegramUserId: userId,
        orderId: settlement.orderId ?? null,
        amountStars: settlement.amountStars,
        currency: STARS_CURRENCY,
        source: 'bot_api',
        status: 'requested',
        reason,
        errorMessage: null,
        requestedAt: nowSec,
        completedAt: null,
        updatedAt: nowSec,
      })
      .onConflictDoNothing()
      .returning()
      .run();
    claimRow = inserted[0] ?? null;
  } else if (existingRefundRow.status === 'failed') {
    const retried = await db
      .update(gbStarsRefunds)
      .set({
        status: 'requested',
        reason,
        errorMessage: null,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(gbStarsRefunds.telegramPaymentChargeId, telegramPaymentChargeId),
          eq(gbStarsRefunds.status, 'failed'),
        ),
      )
      .returning()
      .run();
    claimRow = retried[0] ?? null;
  } else if (existingRefundRow.status === 'requested') {
    return {
      status: 'in_progress',
      duplicate: true,
      refund: existingRefundRow,
      revokedEntitlements: [],
    };
  }

  if (!claimRow) {
    const latest = await db
      .select()
      .from(gbStarsRefunds)
      .where(eq(gbStarsRefunds.telegramPaymentChargeId, telegramPaymentChargeId))
      .get();
    return {
      status: latest?.status === 'completed' ? 'already_refunded' : 'in_progress',
      duplicate: true,
      refund: latest,
      revokedEntitlements: [],
    };
  }

  try {
    const ok = await api.refundStarPayment({
      user_id: userId,
      telegram_payment_charge_id: telegramPaymentChargeId,
    });
    if (!ok) {
      throw new StarsOrderError('REFUND_BOT_API_FALSE', 'Bot API refundStarPayment returned falsy result');
    }
  } catch (err) {
    await db
      .update(gbStarsRefunds)
      .set({
        status: 'failed',
        errorMessage: err?.message || String(err),
        updatedAt: now(),
      })
      .where(
        and(
          eq(gbStarsRefunds.telegramPaymentChargeId, telegramPaymentChargeId),
          eq(gbStarsRefunds.status, 'requested'),
        ),
      )
      .run();
    throw err;
  }

  const doneSec = now();

  await db
    .insert(gbStarsLedger)
    .values({
      eventKey: refundEventKey(telegramPaymentChargeId),
      eventType: 'refund',
      telegramPaymentChargeId,
      providerPaymentChargeId: settlement.providerPaymentChargeId ?? null,
      orderId: settlement.orderId ?? null,
      telegramUserId: userId,
      sku: settlement.sku ?? null,
      currency: STARS_CURRENCY,
      amountStars: settlement.amountStars,
      isRecurring: settlement.isRecurring ?? 0,
      isFirstRecurring: settlement.isFirstRecurring ?? 0,
      subscriptionExpirationDate: settlement.subscriptionExpirationDate ?? null,
      grantState: 'applied',
      lastError: null,
      occurredAt: doneSec,
      appliedAt: doneSec,
      updatedAt: doneSec,
    })
    .onConflictDoNothing()
    .run();

  const completedRefundRows = await db
    .update(gbStarsRefunds)
    .set({
      status: 'completed',
      completedAt: doneSec,
      updatedAt: doneSec,
    })
    .where(eq(gbStarsRefunds.telegramPaymentChargeId, telegramPaymentChargeId))
    .returning()
    .run();

  if (settlement.orderId) {
    await db
      .update(gbStarsOrders)
      .set({
        status: 'refunded',
        refundedAt: doneSec,
        updatedAt: doneSec,
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, settlement.orderId),
          eq(gbStarsOrders.telegramUserId, userId),
          ne(gbStarsOrders.status, 'refunded'),
        ),
      )
      .run();
  }

  const revokedEntitlements = await revokeEntitlementByCharge({
    telegramUserId: userId,
    sourceChargeId: telegramPaymentChargeId,
    reason,
    now: () => doneSec,
    db,
  });

  if (typeof onRevoke === 'function') {
    await onRevoke({
      telegramUserId: userId,
      telegramPaymentChargeId,
      orderId: settlement.orderId ?? null,
      amountStars: settlement.amountStars,
      reason,
      nowSec: doneSec,
    });
  }

  return {
    status: 'refunded',
    duplicate: false,
    refund: completedRefundRows[0] ?? claimRow,
    revokedEntitlements,
  };
}

/**
 * Handle an incoming Telegram `message.refunded_payment` service message.
 * Safely records `refund:<chargeId>` even if `successful_payment` has not arrived yet
 * (out-of-order / reordered events), revokes entitlements, and is idempotent on replay.
 *
 * @param {Object} message - Telegram `Message` object containing `refunded_payment`.
 * @param {Object} [options]
 * @param {Function} [options.onRevoke]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 * @returns {Promise<{
 *   status: 'reversed' | 'duplicate' | 'rejected',
 *   reversed: boolean,
 *   reason?: string,
 *   revokedEntitlements?: Record<string, unknown>[]
 * }>}
 */
export async function handleRefundedPayment(
  message,
  { onRevoke, now = defaultNowSeconds, db = sdkDb } = {},
) {
  const rp = message?.refunded_payment;
  if (!rp || typeof rp !== 'object') {
    throw new StarsOrderError('MISSING_REFUNDED_PAYMENT', 'message.refunded_payment is required');
  }

  const fromUserId = message?.from?.id;
  const chargeId = rp.telegram_payment_charge_id;
  if (!Number.isSafeInteger(fromUserId) || fromUserId <= 0) {
    return { status: 'rejected', reversed: false, reason: 'missing_user_id' };
  }
  if (typeof chargeId !== 'string' || chargeId.length === 0) {
    return { status: 'rejected', reversed: false, reason: 'missing_charge_id' };
  }
  if (rp.currency !== STARS_CURRENCY) {
    return { status: 'rejected', reversed: false, reason: 'invalid_currency' };
  }
  if (!Number.isSafeInteger(rp.total_amount) || rp.total_amount < 1) {
    return { status: 'rejected', reversed: false, reason: 'invalid_amount' };
  }

  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(chargeId)))
    .get();

  const decodedPayload = typeof rp.invoice_payload === 'string' ? decodeInvoicePayload(rp.invoice_payload) : { valid: false };
  const resolvedOrderId = settlement?.orderId ?? (decodedPayload.valid ? decodedPayload.orderId : null);

  const order = resolvedOrderId
    ? await db.select().from(gbStarsOrders).where(eq(gbStarsOrders.orderId, resolvedOrderId)).get()
    : null;

  if (settlement && settlement.telegramUserId !== fromUserId) {
    return { status: 'rejected', reversed: false, reason: 'user_mismatch' };
  }
  if (order && order.telegramUserId !== fromUserId) {
    return { status: 'rejected', reversed: false, reason: 'order_user_mismatch' };
  }

  const nowSec = now();

  // Record refund marker first so late-arriving successful_payment cannot grant.
  await db
    .insert(gbStarsLedger)
    .values({
      eventKey: refundEventKey(chargeId),
      eventType: 'refund',
      telegramPaymentChargeId: chargeId,
      providerPaymentChargeId: rp.provider_payment_charge_id ?? null,
      orderId: resolvedOrderId,
      telegramUserId: fromUserId,
      sku: order?.sku ?? settlement?.sku ?? null,
      currency: STARS_CURRENCY,
      amountStars: rp.total_amount,
      isRecurring: settlement?.isRecurring ?? 0,
      isFirstRecurring: settlement?.isFirstRecurring ?? 0,
      subscriptionExpirationDate: settlement?.subscriptionExpirationDate ?? null,
      grantState: 'applied',
      lastError: null,
      occurredAt: nowSec,
      appliedAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .run();

  const insertedRefund = await db
    .insert(gbStarsRefunds)
    .values({
      telegramPaymentChargeId: chargeId,
      telegramUserId: fromUserId,
      orderId: resolvedOrderId,
      amountStars: rp.total_amount,
      currency: STARS_CURRENCY,
      source: 'platform_update',
      status: 'completed',
      reason: 'telegram_refunded_payment',
      errorMessage: null,
      requestedAt: nowSec,
      completedAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  let claimedCompletion = insertedRefund && insertedRefund.length > 0;
  if (!claimedCompletion) {
    const updatedExisting = await db
      .update(gbStarsRefunds)
      .set({
        status: 'completed',
        source: 'platform_update',
        completedAt: nowSec,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(gbStarsRefunds.telegramPaymentChargeId, chargeId),
          ne(gbStarsRefunds.status, 'completed'),
        ),
      )
      .returning()
      .run();
    claimedCompletion = Boolean(updatedExisting && updatedExisting.length > 0);
  }

  if (!claimedCompletion) {
    return { status: 'duplicate', reversed: false, revokedEntitlements: [] };
  }

  if (resolvedOrderId) {
    await db
      .update(gbStarsOrders)
      .set({
        status: 'refunded',
        refundedAt: nowSec,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, resolvedOrderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          ne(gbStarsOrders.status, 'refunded'),
        ),
      )
      .run();
  }

  const revokedEntitlements = await revokeEntitlementByCharge({
    telegramUserId: fromUserId,
    sourceChargeId: chargeId,
    reason: 'telegram_refunded_payment',
    now: () => nowSec,
    db,
  });

  if (typeof onRevoke === 'function') {
    await onRevoke({
      telegramUserId: fromUserId,
      telegramPaymentChargeId: chargeId,
      orderId: resolvedOrderId,
      amountStars: rp.total_amount,
      reason: 'telegram_refunded_payment',
      nowSec,
    });
  }

  return {
    status: 'reversed',
    reversed: true,
    revokedEntitlements,
  };
}
