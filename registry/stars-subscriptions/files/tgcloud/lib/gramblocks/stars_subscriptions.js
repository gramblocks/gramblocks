import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, lte, ne, or, sql } from 'sdk/db';
import {
  STARS_SUBSCRIPTION_PERIOD_SECONDS,
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsLedger } from './stars_settlement_schema.js';
import { grantEntitlement, revokeEntitlementByCharge } from './stars_entitlements.js';
import { gbStarsSubscriptions } from './stars_subscriptions_schema.js';

export { gbStarsSubscriptions };

/**
 * @param {number} telegramUserId
 * @param {string} sku
 * @returns {string}
 */
export function buildSubscriptionKey(telegramUserId, sku) {
  return `${telegramUserId}:${sku}`;
}

/**
 * Apply a settled initial or renewal recurring Stars payment.
 * Enforces monotonic `currentPeriodEnd` (reordered older renewals cannot shrink active periods),
 * duplicate charge ID idempotency, and settlement/non-refund verification.
 *
 * @param {Object} settledCtx - Context passed to `stars-settlement-ledger`'s `onSettle`.
 * @param {Object} options
 * @param {string} options.entitlementId
 * @param {number} [options.subscriptionPeriod=2592000]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 * @returns {Promise<{ applied: boolean, duplicate: boolean, subscription: Record<string, unknown>, entitlement: Record<string, unknown> }>}
 */
export async function applySubscriptionPayment(
  settledCtx,
  {
    entitlementId,
    subscriptionPeriod = STARS_SUBSCRIPTION_PERIOD_SECONDS,
    now = defaultNowSeconds,
    db = sdkDb,
  },
) {
  const userId = assertTelegramUserId(settledCtx?.telegramUserId);
  const sku = settledCtx?.sku;
  const orderId = settledCtx?.orderId;
  const chargeId = settledCtx?.telegramPaymentChargeId;
  const expDate = settledCtx?.subscriptionExpirationDate;

  if (typeof sku !== 'string' || sku.length === 0) {
    throw new StarsOrderError('INVALID_SKU', 'settledCtx.sku is required');
  }
  if (typeof entitlementId !== 'string' || entitlementId.length === 0) {
    throw new StarsOrderError('INVALID_ENTITLEMENT_ID', 'entitlementId is required');
  }
  if (!settledCtx?.isRecurring) {
    throw new StarsOrderError('NOT_RECURRING_PAYMENT', 'applySubscriptionPayment requires isRecurring === true');
  }
  if (!Number.isSafeInteger(expDate) || expDate <= 0) {
    throw new StarsOrderError(
      'MISSING_SUBSCRIPTION_EXPIRATION',
      'subscriptionExpirationDate is required for recurring Stars payments',
    );
  }
  if (subscriptionPeriod !== STARS_SUBSCRIPTION_PERIOD_SECONDS) {
    throw new StarsOrderError(
      'INVALID_SUBSCRIPTION_PERIOD',
      `Telegram Bot API requires subscriptionPeriod === ${STARS_SUBSCRIPTION_PERIOD_SECONDS}`,
    );
  }

  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(chargeId)))
    .get();

  if (
    !settlement ||
    settlement.telegramUserId !== userId ||
    settlement.grantState === 'rejected' ||
    settlement.grantState === 'superseded_by_refund'
  ) {
    throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'Subscription payment is not backed by a valid settlement');
  }

  const refundRow = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(chargeId)))
    .get();
  if (refundRow) {
    throw new StarsOrderError('REFUNDED_CHARGE_CANNOT_GRANT', 'Cannot apply refunded subscription charge');
  }

  const nowSec = now();
  const subKey = buildSubscriptionKey(userId, sku);

  const upserted = await db
    .insert(gbStarsSubscriptions)
    .values({
      subscriptionKey: subKey,
      telegramUserId: userId,
      sku,
      entitlementId,
      orderId,
      initialChargeId: chargeId,
      latestChargeId: chargeId,
      status: 'active',
      subscriptionPeriod,
      currentPeriodEnd: expDate,
      renewalCount: 1,
      canceledAt: null,
      updatedAt: nowSec,
    })
    .onConflictDoUpdate({
      target: gbStarsSubscriptions.subscriptionKey,
      set: {
        entitlementId,
        latestChargeId: chargeId,
        status: 'active',
        currentPeriodEnd: expDate,
        renewalCount: sql`${gbStarsSubscriptions.renewalCount} + 1`,
        canceledAt: null,
        updatedAt: nowSec,
      },
      setWhere: and(
        ne(gbStarsSubscriptions.latestChargeId, chargeId),
        lte(gbStarsSubscriptions.currentPeriodEnd, expDate),
      ),
    })
    .returning()
    .run();

  const subscription =
    upserted[0] ??
    (await db
      .select()
      .from(gbStarsSubscriptions)
      .where(eq(gbStarsSubscriptions.subscriptionKey, subKey))
      .get());

  const entResult = await grantEntitlement({
    telegramUserId: userId,
    entitlementId,
    sourceChargeId: chargeId,
    sourceOrderId: orderId,
    expiresAt: expDate,
    now: () => nowSec,
    db,
  });

  return {
    applied: Boolean(upserted && upserted.length > 0),
    duplicate: !upserted || upserted.length === 0,
    subscription,
    entitlement: entResult.entitlement,
  };
}

/**
 * Cancel or re-enable auto-renewal of a user's Stars subscription via `editUserStarSubscription`.
 * Uses the initial subscription `telegram_payment_charge_id` as required by the Bot API.
 * Canceling preserves access until `currentPeriodEnd`.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sku
 * @param {boolean} [params.isCanceled=true]
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<{ ok: boolean, subscription: Record<string, unknown> }>}
 */
export async function setSubscriptionAutoRenew({
  telegramUserId,
  sku,
  isCanceled = true,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  const subKey = buildSubscriptionKey(userId, sku);

  const sub = await db
    .select()
    .from(gbStarsSubscriptions)
    .where(eq(gbStarsSubscriptions.subscriptionKey, subKey))
    .get();

  if (!sub) {
    throw new StarsOrderError('SUBSCRIPTION_NOT_FOUND', `No subscription found for user ${userId} and sku ${sku}`);
  }
  if (sub.status === 'revoked') {
    throw new StarsOrderError('SUBSCRIPTION_REVOKED', 'Cannot toggle auto-renewal on a refunded/revoked subscription');
  }

  await api.editUserStarSubscription({
    user_id: userId,
    telegram_payment_charge_id: sub.initialChargeId,
    is_canceled: Boolean(isCanceled),
  });

  const nowSec = now();
  const nextStatus = isCanceled ? 'canceled_pending_expiry' : 'active';
  const updated = await db
    .update(gbStarsSubscriptions)
    .set({
      status: nextStatus,
      canceledAt: isCanceled ? nowSec : null,
      updatedAt: nowSec,
    })
    .where(and(eq(gbStarsSubscriptions.subscriptionKey, subKey), ne(gbStarsSubscriptions.status, 'revoked')))
    .returning()
    .run();

  return {
    ok: true,
    subscription: updated[0] ?? { ...sub, status: nextStatus, canceledAt: isCanceled ? nowSec : null },
  };
}

/**
 * Revoke a subscription and its linked entitlement when a charge is refunded.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.telegramPaymentChargeId
 * @param {string} [params.reason='refunded']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{ revokedSubscriptions: Record<string, unknown>[], revokedEntitlements: Record<string, unknown>[] }>}
 */
export async function revokeSubscriptionByCharge({
  telegramUserId,
  telegramPaymentChargeId,
  reason = 'refunded',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  const nowSec = now();

  const revokedSubscriptions = await db
    .update(gbStarsSubscriptions)
    .set({
      status: 'revoked',
      canceledAt: nowSec,
      updatedAt: nowSec,
    })
    .where(
      and(
        eq(gbStarsSubscriptions.telegramUserId, userId),
        ne(gbStarsSubscriptions.status, 'revoked'),
        or(
          eq(gbStarsSubscriptions.initialChargeId, telegramPaymentChargeId),
          eq(gbStarsSubscriptions.latestChargeId, telegramPaymentChargeId),
        ),
      ),
    )
    .returning()
    .run();

  const revokedEntitlements = await revokeEntitlementByCharge({
    telegramUserId: userId,
    sourceChargeId: telegramPaymentChargeId,
    reason,
    now: () => nowSec,
    db,
  });

  return {
    revokedSubscriptions: revokedSubscriptions ?? [],
    revokedEntitlements,
  };
}

/**
 * Read current subscription status with time-evaluated expiry.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sku
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{
 *   found: boolean,
 *   isActive: boolean,
 *   autoRenewEnabled: boolean,
 *   status: string | null,
 *   currentPeriodEnd: number | null,
 *   renewalCount: number
 * }>}
 */
export async function getSubscriptionStatus({
  telegramUserId,
  sku,
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  const sub = await db
    .select()
    .from(gbStarsSubscriptions)
    .where(eq(gbStarsSubscriptions.subscriptionKey, buildSubscriptionKey(userId, sku)))
    .get();

  if (!sub) {
    return {
      found: false,
      isActive: false,
      autoRenewEnabled: false,
      status: null,
      currentPeriodEnd: null,
      renewalCount: 0,
    };
  }

  const nowSec = now();
  const isExpired = sub.currentPeriodEnd <= nowSec;
  const isActive = sub.status !== 'revoked' && !isExpired;

  return {
    found: true,
    isActive,
    autoRenewEnabled: sub.status === 'active' && !isExpired,
    status: isExpired && sub.status !== 'revoked' ? 'expired' : sub.status,
    currentPeriodEnd: sub.currentPeriodEnd,
    renewalCount: sub.renewalCount,
  };
}
