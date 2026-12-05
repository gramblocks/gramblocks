import { db as sdkDb } from 'sdk';
import { and, desc, eq, isNotNull, ne, or, sql } from 'sdk/db';
import {
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsLedger } from './stars_settlement_schema.js';
import { gbStarsEntitlements } from './stars_entitlements_schema.js';

export { gbStarsEntitlements };

/**
 * @param {number} telegramUserId
 * @param {string} entitlementId
 * @returns {string}
 */
export function buildEntitlementKey(telegramUserId, entitlementId) {
  return `${telegramUserId}:${entitlementId}`;
}

/**
 * Compute read-model entitlement projection with effective expiration state.
 * @param {Record<string, any>} row
 * @param {number} nowSec
 */
function projectEntitlement(row, nowSec) {
  const isExpired = row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt <= nowSec;
  const isActive = row.status === 'active' && !isExpired;
  return {
    entitlementKey: row.entitlementKey,
    telegramUserId: row.telegramUserId,
    entitlementId: row.entitlementId,
    sourceChargeId: row.sourceChargeId,
    sourceOrderId: row.sourceOrderId,
    status: row.status === 'active' && isExpired ? 'expired' : row.status,
    isActive,
    grantedAt: row.grantedAt,
    expiresAt: row.expiresAt ?? null,
    revokedAt: row.revokedAt ?? null,
    revokeReason: row.revokeReason ?? null,
    updatedAt: row.updatedAt,
  };
}

/**
 * Grant or extend an entitlement ONLY when backed by a settled, non-refunded
 * ledger record for the same `(telegramUserId, sourceOrderId, sourceChargeId)`.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.entitlementId
 * @param {string} params.sourceChargeId
 * @param {string} params.sourceOrderId
 * @param {number | null} [params.expiresAt=null] - Unix seconds, or `null` for perpetual unlock.
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{ granted: boolean, duplicate: boolean, entitlement: Record<string, unknown> }>}
 */
export async function grantEntitlement({
  telegramUserId,
  entitlementId,
  sourceChargeId,
  sourceOrderId,
  expiresAt = null,
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof entitlementId !== 'string' || entitlementId.length === 0) {
    throw new StarsOrderError('INVALID_ENTITLEMENT_ID', 'entitlementId is required');
  }
  if (typeof sourceChargeId !== 'string' || sourceChargeId.length === 0) {
    throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'sourceChargeId is required to grant entitlement');
  }
  if (typeof sourceOrderId !== 'string' || sourceOrderId.length === 0) {
    throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'sourceOrderId is required to grant entitlement');
  }
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)) {
    throw new StarsOrderError('INVALID_EXPIRES_AT', 'expiresAt must be null or a positive Unix timestamp');
  }

  // Enforce "no successful grants before settlement" invariant at the entitlement boundary.
  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(sourceChargeId)))
    .get();

  if (
    !settlement ||
    settlement.telegramUserId !== userId ||
    settlement.orderId !== sourceOrderId ||
    settlement.grantState === 'rejected' ||
    settlement.grantState === 'superseded_by_refund'
  ) {
    throw new StarsOrderError(
      'UNSETTLED_GRANT_FORBIDDEN',
      `Cannot grant entitlement "${entitlementId}" without a matching settled ledger entry`,
    );
  }

  const refundRow = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(sourceChargeId)))
    .get();

  if (refundRow) {
    throw new StarsOrderError(
      'REFUNDED_CHARGE_CANNOT_GRANT',
      `Cannot grant entitlement "${entitlementId}" for refunded charge ${sourceChargeId}`,
    );
  }

  const nowSec = now();
  const key = buildEntitlementKey(userId, entitlementId);

  const upserted = await db
    .insert(gbStarsEntitlements)
    .values({
      entitlementKey: key,
      telegramUserId: userId,
      entitlementId,
      sourceChargeId,
      sourceOrderId,
      status: 'active',
      grantedAt: nowSec,
      expiresAt,
      revokedAt: null,
      revokeReason: null,
      updatedAt: nowSec,
    })
    .onConflictDoUpdate({
      target: gbStarsEntitlements.entitlementKey,
      set: {
        sourceChargeId,
        sourceOrderId,
        status: 'active',
        expiresAt,
        revokedAt: null,
        revokeReason: null,
        updatedAt: nowSec,
      },
      setWhere: and(
        ne(gbStarsEntitlements.sourceChargeId, sourceChargeId),
        or(
          ne(gbStarsEntitlements.status, 'active'),
          sql`excluded.expires_at IS NULL`,
          and(
            isNotNull(gbStarsEntitlements.expiresAt),
            sql`excluded.expires_at >= ${gbStarsEntitlements.expiresAt}`,
          ),
        ),
      ),
    })
    .returning()
    .run();

  if (!upserted || upserted.length === 0) {
    const existing = await db
      .select()
      .from(gbStarsEntitlements)
      .where(eq(gbStarsEntitlements.entitlementKey, key))
      .get();
    return {
      granted: false,
      duplicate: true,
      entitlement: projectEntitlement(existing, nowSec),
    };
  }

  return {
    granted: true,
    duplicate: false,
    entitlement: projectEntitlement(upserted[0], nowSec),
  };
}

/**
 * Revoke any active entitlements tied to a refunded or reversed Telegram charge ID.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sourceChargeId
 * @param {string} [params.reason='refunded']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function revokeEntitlementByCharge({
  telegramUserId,
  sourceChargeId,
  reason = 'refunded',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof sourceChargeId !== 'string' || sourceChargeId.length === 0) {
    return [];
  }
  const nowSec = now();
  const rows = await db
    .update(gbStarsEntitlements)
    .set({
      status: 'revoked',
      revokedAt: nowSec,
      revokeReason: reason,
      updatedAt: nowSec,
    })
    .where(
      and(
        eq(gbStarsEntitlements.telegramUserId, userId),
        eq(gbStarsEntitlements.sourceChargeId, sourceChargeId),
        eq(gbStarsEntitlements.status, 'active'),
      ),
    )
    .returning()
    .run();

  return (rows ?? []).map((r) => projectEntitlement(r, nowSec));
}

/**
 * Read a single entitlement for a Telegram user.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.entitlementId
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function getEntitlement({
  telegramUserId,
  entitlementId,
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof entitlementId !== 'string' || entitlementId.length === 0) return null;
  const row = await db
    .select()
    .from(gbStarsEntitlements)
    .where(eq(gbStarsEntitlements.entitlementKey, buildEntitlementKey(userId, entitlementId)))
    .get();
  return row ? projectEntitlement(row, now()) : null;
}

/**
 * List all entitlements for a Telegram user as a read-only projection.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function listUserEntitlements({
  telegramUserId,
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  const nowSec = now();
  const rows = await db
    .select()
    .from(gbStarsEntitlements)
    .where(eq(gbStarsEntitlements.telegramUserId, userId))
    .orderBy(desc(gbStarsEntitlements.updatedAt))
    .all();

  return rows.map((r) => projectEntitlement(r, nowSec));
}

/**
 * Verified Mini App endpoint helper for reading the caller's settled entitlements.
 *
 * @param {unknown} _input
 * @param {{ initData?: { user?: { id: number } } }} ctx
 * @param {Object} [options]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 */
export async function handleEntitlementsEndpoint(
  _input,
  ctx,
  { now = defaultNowSeconds, db = sdkDb } = {},
) {
  const verifiedUserId = ctx?.initData?.user?.id;
  if (!Number.isSafeInteger(verifiedUserId) || verifiedUserId <= 0) {
    throw new StarsOrderError('UNAUTHORIZED', 'Verified ctx.initData.user.id is required');
  }
  const nowSec = now();
  const entitlements = await listUserEntitlements({
    telegramUserId: verifiedUserId,
    now: () => nowSec,
    db,
  });

  return {
    telegramUserId: verifiedUserId,
    entitlements,
    checkedAt: nowSec,
  };
}
