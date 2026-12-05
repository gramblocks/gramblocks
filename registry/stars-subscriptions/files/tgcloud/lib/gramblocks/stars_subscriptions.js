import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, ne, or } from 'sdk/db';
import {
  STARS_SUBSCRIPTION_PERIOD_SECONDS,
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { gbStarsLedger } from './stars_settlement_schema.js';
import { loadRefundChargeIds, refundEventKey, settlementEventKey } from './stars_settlement.js';
import { grantEntitlement, revokeEntitlementByCharge, revokeEntitlementById } from './stars_entitlements.js';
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
  const first = settledCtx?.isFirstRecurring === true ? 1 : 0;

  if (typeof sku !== 'string' || sku.length === 0) {
    throw new StarsOrderError('INVALID_SKU', 'settledCtx.sku is required');
  }
  if (typeof orderId !== 'string' || !orderId || typeof chargeId !== 'string' || !chargeId) {
    throw new StarsOrderError('INVALID_SUBSCRIPTION_PAYMENT', 'Subscription order and charge are required');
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
         AND "order_id" = :orderId
         AND "is_recurring" = 1
         AND "grant_state" NOT IN ('rejected', 'superseded_by_refund')
     )
     AND NOT EXISTS (
       SELECT 1 FROM "gb_stars_ledger"
       WHERE "event_key" = :refundKey
     )
     AND (:first = 1 OR EXISTS (
       SELECT 1 FROM gb_stars_subscriptions WHERE subscription_key = :subKey AND order_id = :orderId
     ))
     ON CONFLICT("subscription_key") DO UPDATE SET
       "entitlement_id" = excluded."entitlement_id",
       "order_id" = excluded."order_id",
       "initial_charge_id" = CASE WHEN gb_stars_subscriptions.order_id = excluded.order_id
         THEN gb_stars_subscriptions.initial_charge_id ELSE excluded.initial_charge_id END,
       "latest_charge_id" = excluded."latest_charge_id",
       "status" = 'active',
       "current_period_end" = excluded."current_period_end",
       "renewal_count" = CASE WHEN gb_stars_subscriptions.order_id = excluded.order_id
         THEN gb_stars_subscriptions.renewal_count + 1 ELSE 1 END,
       "canceled_at" = NULL,
       "updated_at" = excluded."updated_at"
     WHERE ("gb_stars_subscriptions"."order_id" != excluded."order_id" AND :first = 1
           AND ("gb_stars_subscriptions"."status" = 'revoked' OR "gb_stars_subscriptions"."current_period_end" <= :nowSec))
       OR ("gb_stars_subscriptions"."order_id" = excluded."order_id"
       AND "gb_stars_subscriptions"."latest_charge_id" != excluded."latest_charge_id"
       AND "gb_stars_subscriptions"."current_period_end" <= excluded."current_period_end"
       AND NOT EXISTS (
         SELECT 1 FROM "gb_stars_ledger"
         WHERE "event_type" = 'refund'
           AND "event_key" IN (
             'refund:' || "gb_stars_subscriptions"."initial_charge_id",
             'refund:' || "gb_stars_subscriptions"."latest_charge_id"
           )
       ))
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
      ':first': first,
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
    const blocked = await db.get(
      `SELECT "subscription_key" AS "subscription_key" FROM "gb_stars_subscriptions"
       WHERE "subscription_key" = :subKey AND "order_id" = :orderId
         AND (
           EXISTS (
             SELECT 1 FROM "gb_stars_ledger"
             WHERE "event_type" = 'refund'
               AND "event_key" = 'refund:' || "gb_stars_subscriptions"."initial_charge_id"
           )
           OR EXISTS (
             SELECT 1 FROM "gb_stars_ledger"
             WHERE "event_type" = 'refund'
               AND "event_key" = 'refund:' || "gb_stars_subscriptions"."latest_charge_id"
           )
         )`,
      { ':subKey': subKey, ':orderId': orderId },
    );
    if (blocked) {
      throw new StarsOrderError(
        'REFUNDED_CHARGE_CANNOT_GRANT',
        'Cannot renew a subscription whose initial or current charge is refunded',
      );
    }
  }

  const subscription =
    normalizeSubscriptionRow(upserted.rows?.[0]) ??
    normalizeSubscriptionRow(
      await db.get(`SELECT * FROM "gb_stars_subscriptions" WHERE "subscription_key" = :subKey`, {
        ':subKey': subKey,
      }),
    );

  if (subscription?.orderId !== orderId) {
    throw new StarsOrderError('SUBSCRIPTION_ORDER_MISMATCH',
      'A different subscription is active or the initial test charge has not been applied');
  }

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
 * Initial charge: the subscription's root payment. Refunding it ends access even
 * after a renewal moved `sourceChargeId` / `latestChargeId` forward.
 * Current charge: the latest period. Refunding it ends the access that charge funds.
 * Old renewal: a superseded period. Refunding it returns that charge only.
 *
 * @param {Record<string, any>} sub
 * @param {string} chargeId
 * @param {string | null} settlementOrderId
 * @param {boolean} settlementRecurring
 * @returns {'initial' | 'current' | 'old_renewal' | 'unrelated'}
 */
export function classifySubscriptionRefundCharge(sub, chargeId, settlementOrderId, settlementRecurring) {
  if (!sub) return 'unrelated';
  if (sub.initialChargeId === chargeId) return 'initial';
  if (sub.latestChargeId === chargeId) return 'current';
  if (settlementRecurring && settlementOrderId && sub.orderId === settlementOrderId) return 'old_renewal';
  return 'unrelated';
}

/**
 * Revoke subscription access for an initial or current charge refund.
 * Requires a durable matching refund marker. An old renewal refund records no
 * subscription or entitlement change. Does not call the Bot API.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.telegramPaymentChargeId
 * @param {string} [params.reason='refunded']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{
 *   revokedSubscriptions: Record<string, unknown>[],
 *   revokedEntitlements: Record<string, unknown>[],
 *   refundRoles: Array<{ subscriptionKey: string, role: string, revoked: boolean }>
 * }>}
 */
export async function revokeSubscriptionByCharge({
  telegramUserId,
  telegramPaymentChargeId,
  reason = 'refunded',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof telegramPaymentChargeId !== 'string' || telegramPaymentChargeId.length === 0) {
    throw new StarsOrderError('INVALID_CHARGE_ID', 'telegramPaymentChargeId is required');
  }
  const nowSec = now();

  const marker = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(telegramPaymentChargeId)))
    .get();
  if (!marker || marker.eventType !== 'refund') {
    throw new StarsOrderError(
      'REFUND_NOT_RECORDED',
      `Cannot revoke a subscription without a durable refund marker for ${telegramPaymentChargeId}`,
    );
  }
  if (marker.telegramUserId !== userId) {
    throw new StarsOrderError('USER_MISMATCH', 'Refund marker belongs to a different Telegram user');
  }

  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(telegramPaymentChargeId)))
    .get();

  const matchers = [
    eq(gbStarsSubscriptions.initialChargeId, telegramPaymentChargeId),
    eq(gbStarsSubscriptions.latestChargeId, telegramPaymentChargeId),
  ];
  if (settlement?.orderId) matchers.push(eq(gbStarsSubscriptions.orderId, settlement.orderId));

  const subs = await db
    .select()
    .from(gbStarsSubscriptions)
    .where(and(eq(gbStarsSubscriptions.telegramUserId, userId), or(...matchers)))
    .all();

  const revokedSubscriptions = [];
  const revokedEntitlements = [];
  const refundRoles = [];
  const seenEntitlements = new Set();

  for (const sub of subs) {
    const role = classifySubscriptionRefundCharge(
      sub,
      telegramPaymentChargeId,
      settlement?.orderId ?? null,
      Boolean(settlement?.isRecurring),
    );
    if (role === 'unrelated') continue;
    if (role === 'old_renewal') {
      refundRoles.push({ subscriptionKey: sub.subscriptionKey, role, revoked: false });
      continue;
    }

    const chargeColumn = role === 'initial' ? gbStarsSubscriptions.initialChargeId : gbStarsSubscriptions.latestChargeId;
    const matches = and(
      eq(gbStarsSubscriptions.subscriptionKey, sub.subscriptionKey),
      eq(gbStarsSubscriptions.telegramUserId, userId),
      eq(gbStarsSubscriptions.orderId, sub.orderId),
      eq(chargeColumn, telegramPaymentChargeId),
    );
    const updated = await db
      .update(gbStarsSubscriptions)
      .set({
        status: 'revoked',
        canceledAt: nowSec,
        updatedAt: nowSec,
      })
      .where(and(matches, ne(gbStarsSubscriptions.status, 'revoked')))
      .returning()
      .run();
    revokedSubscriptions.push(...(updated ?? []));
    if (!updated?.length && !await db.select().from(gbStarsSubscriptions).where(matches).get()) continue;

    const byId = await revokeEntitlementById({
      telegramUserId: userId,
      entitlementId: sub.entitlementId,
      sourceOrderId: sub.orderId,
      reason,
      now: () => nowSec,
      db,
    });
    const byCharge = await revokeEntitlementByCharge({
      telegramUserId: userId,
      sourceChargeId: telegramPaymentChargeId,
      reason,
      now: () => nowSec,
      db,
    });
    for (const row of [...byId, ...byCharge]) {
      const key = row?.entitlementKey || `${row?.telegramUserId}:${row?.entitlementId}`;
      if (seenEntitlements.has(key)) continue;
      seenEntitlements.add(key);
      revokedEntitlements.push(row);
    }
    refundRoles.push({ subscriptionKey: sub.subscriptionKey, role, revoked: true });
  }

  return { revokedSubscriptions, revokedEntitlements, refundRoles };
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
  const refundedCharges = await loadRefundChargeIds(db, [sub.initialChargeId, sub.latestChargeId]);
  const refundClosed = refundedCharges.size > 0;
  const isExpired = sub.currentPeriodEnd <= nowSec;
  const isActive = !refundClosed && sub.status !== 'revoked' && !isExpired;

  return {
    found: true,
    isActive,
    autoRenewEnabled: !refundClosed && sub.status === 'active' && !isExpired,
    status: refundClosed ? 'revoked' : isExpired && sub.status !== 'revoked' ? 'expired' : sub.status,
    currentPeriodEnd: sub.currentPeriodEnd,
    renewalCount: sub.renewalCount,
  };
}
