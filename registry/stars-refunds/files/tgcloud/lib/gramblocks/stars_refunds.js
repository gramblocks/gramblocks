import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, isNull, or } from 'sdk/db';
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
 * Mark the initial order refunded only when this charge is the order's accepted
 * settlement charge (or the order has not yet recorded a charge — early refund).
 * Renewal charge refunds must not flip the whole initial order to `refunded`.
 *
 * @param {Object} params
 * @param {string} params.orderId
 * @param {number} params.telegramUserId
 * @param {string} params.chargeId
 * @param {number} params.nowSec
 * @param {typeof sdkDb} params.db
 */
async function markOrderRefundedForCharge({ orderId, telegramUserId, chargeId, nowSec, db }) {
  await db
    .update(gbStarsOrders)
    .set({
      status: 'refunded',
      refundedAt: nowSec,
      updatedAt: nowSec,
    })
    .where(
      and(
        eq(gbStarsOrders.orderId, orderId),
        eq(gbStarsOrders.telegramUserId, telegramUserId),
        or(
          eq(gbStarsOrders.telegramPaymentChargeId, chargeId),
          isNull(gbStarsOrders.telegramPaymentChargeId),
        ),
      ),
    )
    .run();
}

/**
 * Complete idempotent local refund effects (ledger marker assumed present).
 * Safe to replay after mid-write failure.
 */
async function completeLocalRefundEffects({
  telegramUserId,
  chargeId,
  orderId,
  amountStars,
  reason,
  nowSec,
  onRevoke,
  db,
}) {
  if (orderId) {
    await markOrderRefundedForCharge({
      orderId,
      telegramUserId,
      chargeId,
      nowSec,
      db,
    });
  }

  const revokedEntitlements = await revokeEntitlementByCharge({
    telegramUserId,
    sourceChargeId: chargeId,
    reason,
    now: () => nowSec,
    db,
  });

  if (typeof onRevoke === 'function') {
    await onRevoke({
      telegramUserId,
      telegramPaymentChargeId: chargeId,
      orderId: orderId ?? null,
      amountStars,
      reason,
      nowSec,
    });
  }

  return revokedEntitlements;
}

/**
 * Issue a full Telegram Stars refund via `api.refundStarPayment`, record the reversal
 * in `gb_stars_ledger` and `gb_stars_refunds`, mark the order `'refunded'` only when the
 * charge matches the order's accepted settlement charge, and revoke entitlements.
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
    // Replay after mid-write: ensure idempotent downstream effects still complete.
    const doneSec = now();
    const revokedEntitlements = await completeLocalRefundEffects({
      telegramUserId: userId,
      chargeId: telegramPaymentChargeId,
      orderId: settlement.orderId ?? existingRefundRow?.orderId ?? null,
      amountStars: settlement.amountStars,
      reason: existingRefundRow?.reason || reason,
      nowSec: doneSec,
      onRevoke,
      db,
    });
    return {
      status: 'already_refunded',
      duplicate: true,
      refund: existingRefundRow ?? { telegramPaymentChargeId, status: 'completed' },
      revokedEntitlements,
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
    if (latest?.status === 'completed') {
      const doneSec = now();
      const revokedEntitlements = await completeLocalRefundEffects({
        telegramUserId: userId,
        chargeId: telegramPaymentChargeId,
        orderId: settlement.orderId ?? latest.orderId ?? null,
        amountStars: settlement.amountStars,
        reason: latest.reason || reason,
        nowSec: doneSec,
        onRevoke,
        db,
      });
      return {
        status: 'already_refunded',
        duplicate: true,
        refund: latest,
        revokedEntitlements,
      };
    }
    return {
      status: 'in_progress',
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

  const revokedEntitlements = await completeLocalRefundEffects({
    telegramUserId: userId,
    chargeId: telegramPaymentChargeId,
    orderId: settlement.orderId ?? null,
    amountStars: settlement.amountStars,
    reason,
    nowSec: doneSec,
    onRevoke,
    db,
  });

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
 * Buyer identity is resolved from the matched local settlement/order and verified amount —
 * never from `message.from` (often the bot for bot-initiated refunds; see aiogram#1692).
 * Refunding a renewal charge does not mark the whole initial order refunded (charge match).
 * Replays complete idempotent downstream effects after mid-write failure.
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

  const chargeId = rp.telegram_payment_charge_id;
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

  const decodedPayload =
    typeof rp.invoice_payload === 'string' ? decodeInvoicePayload(rp.invoice_payload) : { valid: false };
  const resolvedOrderId = settlement?.orderId ?? (decodedPayload.valid ? decodedPayload.orderId : null);

  const order = resolvedOrderId
    ? await db.select().from(gbStarsOrders).where(eq(gbStarsOrders.orderId, resolvedOrderId)).get()
    : null;

  // Never trust message.from as the buyer (bot-initiated refunds set from = bot).
  const buyerUserId = settlement?.telegramUserId ?? order?.telegramUserId ?? null;
  if (!Number.isSafeInteger(buyerUserId) || buyerUserId <= 0) {
    return { status: 'rejected', reversed: false, reason: 'buyer_unresolvable' };
  }

  if (settlement && settlement.amountStars !== rp.total_amount) {
    return { status: 'rejected', reversed: false, reason: 'amount_mismatch' };
  }
  if (order && order.expectedAmountStars !== rp.total_amount) {
    return { status: 'rejected', reversed: false, reason: 'order_amount_mismatch' };
  }
  if (settlement && order && settlement.telegramUserId !== order.telegramUserId) {
    return { status: 'rejected', reversed: false, reason: 'settlement_order_user_mismatch' };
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
      telegramUserId: buyerUserId,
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
      telegramUserId: buyerUserId,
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

  const firstCompletion = Boolean(insertedRefund && insertedRefund.length > 0);
  if (!firstCompletion) {
    await db
      .update(gbStarsRefunds)
      .set({
        status: 'completed',
        source: 'platform_update',
        telegramUserId: buyerUserId,
        completedAt: nowSec,
        updatedAt: nowSec,
      })
      .where(eq(gbStarsRefunds.telegramPaymentChargeId, chargeId))
      .run();
  }

  // Always complete idempotent downstream effects (order charge-match + revoke), including replays.
  const revokedEntitlements = await completeLocalRefundEffects({
    telegramUserId: buyerUserId,
    chargeId,
    orderId: resolvedOrderId,
    amountStars: rp.total_amount,
    reason: 'telegram_refunded_payment',
    nowSec,
    onRevoke,
    db,
  });

  if (!firstCompletion) {
    return { status: 'duplicate', reversed: false, revokedEntitlements };
  }

  return {
    status: 'reversed',
    reversed: true,
    revokedEntitlements,
  };
}
