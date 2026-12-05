import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, ne, or } from 'sdk/db';
import {
  STARS_SUBSCRIPTION_PERIOD_SECONDS,
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { refundEventKey, settlementEventKey } from './stars_settlement.js';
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
 * @param {Record<string, any> | null | undefined} row
 */
function normalizeSubscriptionRow(row) {
  if (!row) return null;
  if (row.subscriptionKey !== undefined) return row;
  return {
    subscriptionKey: row.subscription_key,
    telegramUserId: row.telegram_user_id,
    sku: row.sku,
    entitlementId: row.entitlement_id,
    orderId: row.order_id,
    initialChargeId: row.initial_charge_id,
    latestChargeId: row.latest_charge_id,
    status: row.status,
    subscriptionPeriod: row.subscription_period,
    currentPeriodEnd: row.current_period_end,
    renewalCount: row.renewal_count,
    canceledAt: row.canceled_at ?? null,
    updatedAt: row.updated_at,
  };
}

/**
 * Apply a settled initial or renewal recurring Stars payment.
 * Enforces monotonic `currentPeriodEnd` (reordered older renewals cannot shrink active periods),
 * duplicate charge ID idempotency, and settlement/non-refund verification via a single
 * parameterized `db.run` `INSERT…SELECT…ON CONFLICT…WHERE RETURNING` (no undocumented setWhere).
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
  if (typeof db?.run !== 'function' || typeof db?.get !== 'function') {
    throw new StarsOrderError('DB_RUN_REQUIRED', 'applySubscriptionPayment requires sdk db.run/db.get');
  }

  const nowSec = now();
  const subKey = buildSubscriptionKey(userId, sku);
  const settlementKey = settlementEventKey(chargeId);
  const refundKey = refundEventKey(chargeId);

  const upserted = await db.run(
    `INSERT INTO "gb_stars_subscriptions" (
       "subscription_key", "telegram_user_id", "sku", "entitlement_id", "order_id",
       "initial_charge_id", "latest_charge_id", "status", "subscription_period",
       "current_period_end", "renewal_count", "canceled_at", "updated_at"
     )
     SELECT
       :subKey, :userId, :sku, :entitlementId, :orderId,
       :chargeId, :chargeId, 'active', :subscriptionPeriod,
       :expDate, 1, NULL, :nowSec
     WHERE EXISTS (
       SELECT 1 FROM "gb_stars_ledger"
       WHERE "event_key" = :settlementKey
         AND "telegram_user_id" = :userId
         AND "grant_state" NOT IN ('rejected', 'superseded_by_refund')
     )
     AND NOT EXISTS (
       SELECT 1 FROM "gb_stars_ledger"
       WHERE "event_key" = :refundKey
     )
     ON CONFLICT("subscription_key") DO UPDATE SET
       "entitlement_id" = excluded."entitlement_id",
       "latest_charge_id" = excluded."latest_charge_id",
       "status" = 'active',
       "current_period_end" = excluded."current_period_end",
       "renewal_count" = "gb_stars_subscriptions"."renewal_count" + 1,
       "canceled_at" = NULL,
       "updated_at" = excluded."updated_at"
     WHERE "gb_stars_subscriptions"."latest_charge_id" != excluded."latest_charge_id"
       AND "gb_stars_subscriptions"."current_period_end" <= excluded."current_period_end"
     RETURNING *`,
    {
      ':subKey': subKey,
      ':userId': userId,
      ':sku': sku,
      ':entitlementId': entitlementId,
      ':orderId': orderId,
      ':chargeId': chargeId,
      ':subscriptionPeriod': subscriptionPeriod,
      ':expDate': expDate,
      ':nowSec': nowSec,
      ':settlementKey': settlementKey,
      ':refundKey': refundKey,
    },
  );

  if (!upserted.rows || upserted.rows.length === 0) {
    const settlement = await db.get(
      `SELECT "telegram_user_id", "grant_state" FROM "gb_stars_ledger" WHERE "event_key" = :settlementKey`,
      { ':settlementKey': settlementKey },
    );
    const settlementUserId = settlement?.telegram_user_id ?? settlement?.telegramUserId;
    const grantState = settlement?.grant_state ?? settlement?.grantState;
    if (
      !settlement ||
      settlementUserId !== userId ||
      grantState === 'rejected' ||
      grantState === 'superseded_by_refund'
    ) {
      throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'Subscription payment is not backed by a valid settlement');
    }
    const refundRow = await db.get(
      `SELECT "event_key" FROM "gb_stars_ledger" WHERE "event_key" = :refundKey`,
      { ':refundKey': refundKey },
    );
    if (refundRow) {
      throw new StarsOrderError('REFUNDED_CHARGE_CANNOT_GRANT', 'Cannot apply refunded subscription charge');
    }
  }

  const subscription =
    normalizeSubscriptionRow(upserted.rows?.[0]) ??
    normalizeSubscriptionRow(
      await db.get(`SELECT * FROM "gb_stars_subscriptions" WHERE "subscription_key" = :subKey`, {
        ':subKey': subKey,
      }),
    );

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
    applied: Boolean(upserted.rows && upserted.rows.length > 0),
    duplicate: !upserted.rows || upserted.rows.length === 0,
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
