import { db as sdkDb } from 'sdk';
import { and, desc, eq, inArray } from 'sdk/db';
import {
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { loadRefundChargeIds, refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsOrders } from './stars_orders_schema.js';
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
 * Map raw SQLite / `db.run` snake_case rows (or query-builder camelCase) to the entitlement shape.
 * @param {Record<string, any> | null | undefined} row
 */
function normalizeEntitlementRow(row) {
  if (!row) return null;
  if (row.entitlementKey !== undefined) return row;
  return {
    entitlementKey: row.entitlement_key,
    telegramUserId: row.telegram_user_id,
    entitlementId: row.entitlement_id,
    sourceChargeId: row.source_charge_id,
    rootChargeId: row.root_charge_id,
    sourceOrderId: row.source_order_id,
    status: row.status,
    grantedAt: row.granted_at,
    expiresAt: row.expires_at ?? null,
    revokedAt: row.revoked_at ?? null,
    revokeReason: row.revoke_reason ?? null,
    updatedAt: row.updated_at,
  };
}

/**
 * Deny access as soon as a refund marker exists for the charge that still
 * authorizes the row: the current source, or the root (initial) charge that
 * renewals must not leave behind.
 *
 * @param {Record<string, unknown>} projected
 * @param {Set<string>} refundedIds
 */
function overlayRefundedEntitlement(projected, refundedIds) {
  if (!projected) return projected;
  const rootRefunded = Boolean(projected.rootChargeId) && refundedIds.has(projected.rootChargeId);
  const sourceRefunded = Boolean(projected.sourceChargeId) && refundedIds.has(projected.sourceChargeId);
  if (!rootRefunded && !sourceRefunded) return projected;
  const initialOnly = rootRefunded && !sourceRefunded && projected.rootChargeId !== projected.sourceChargeId;
  return {
    ...projected,
    isActive: false,
    status: 'revoked',
    revokeReason: projected.revokeReason ?? (initialOnly ? 'initial_charge_refunded' : 'charge_refunded'),
  };
}

/**
 * @param {typeof sdkDb} db
 * @param {Record<string, unknown>[]} rows
 * @param {number} nowSec
 */
async function projectEntitlementsFailClosed(db, rows, nowSec) {
  const normalized = rows.map(normalizeEntitlementRow).filter(Boolean);
  const legacyOrderIds = [...new Set(normalized.filter((row) => !row.rootChargeId).map((row) => row.sourceOrderId))];
  const orders = legacyOrderIds.length
    ? await db.select().from(gbStarsOrders).where(inArray(gbStarsOrders.orderId, legacyOrderIds)).all()
    : [];
  const canonical = new Map(orders.map((row) => [row.orderId, row.telegramPaymentChargeId]));
  const projected = normalized.map((row) => projectEntitlement({
    ...row, rootChargeId: row.rootChargeId ?? canonical.get(row.sourceOrderId) ?? row.sourceChargeId,
  }, nowSec));
  const chargeIds = projected.flatMap((row) => [row.sourceChargeId, row.rootChargeId]);
  const refundedIds = await loadRefundChargeIds(db, chargeIds);
  return projected.map((row) => overlayRefundedEntitlement(row, refundedIds));
}

function projectEntitlement(row, nowSec) {
  const normalized = normalizeEntitlementRow(row);
  if (!normalized) return null;
  const isExpired =
    normalized.expiresAt !== null &&
    normalized.expiresAt !== undefined &&
    normalized.expiresAt <= nowSec;
  const isActive = normalized.status === 'active' && !isExpired;
  return {
    entitlementKey: normalized.entitlementKey,
    telegramUserId: normalized.telegramUserId,
    entitlementId: normalized.entitlementId,
    sourceChargeId: normalized.sourceChargeId,
    rootChargeId: normalized.rootChargeId,
    sourceOrderId: normalized.sourceOrderId,
    status: normalized.status === 'active' && isExpired ? 'expired' : normalized.status,
    isActive,
    grantedAt: normalized.grantedAt,
    expiresAt: normalized.expiresAt ?? null,
    revokedAt: normalized.revokedAt ?? null,
    revokeReason: normalized.revokeReason ?? null,
    updatedAt: normalized.updatedAt,
  };
}

/**
 * Grant or extend an entitlement ONLY when backed by a settled, non-refunded
 * ledger record for the same `(telegramUserId, sourceOrderId, sourceChargeId)`.
 *
 * Uses a single parameterized `db.run` `INSERT…SELECT…ON CONFLICT…WHERE RETURNING`
 * so the refund/settlement check is atomic with the grant (especially expiry monotonicity).
 * Avoids undocumented query-builder `setWhere` from `@grammyjs/tgcloud` types.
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
  if (typeof db?.run !== 'function') {
    throw new StarsOrderError('DB_RUN_REQUIRED', 'grantEntitlement requires sdk db.run');
  }

  const nowSec = now();
  const key = buildEntitlementKey(userId, entitlementId);
  const settlementKey = settlementEventKey(sourceChargeId);
  const refundKey = refundEventKey(sourceChargeId);

  const result = await db.run(
    `INSERT INTO "gb_stars_entitlements" (
       "entitlement_key", "telegram_user_id", "entitlement_id", "source_charge_id", "root_charge_id", "source_order_id",
       "status", "granted_at", "expires_at", "revoked_at", "revoke_reason", "updated_at"
     )
     SELECT
       :key, :userId, :entitlementId, :sourceChargeId,
       COALESCE(o.telegram_payment_charge_id, :sourceChargeId), :sourceOrderId,
       'active', :nowSec, :expiresAt, NULL, NULL, :nowSec
     FROM gb_stars_orders AS o
     WHERE o.order_id = :sourceOrderId AND o.telegram_user_id = :userId
     AND EXISTS (
       SELECT 1 FROM "gb_stars_ledger"
       WHERE "event_key" = :settlementKey
         AND "telegram_user_id" = :userId
         AND "order_id" = :sourceOrderId
         AND "grant_state" NOT IN ('rejected', 'superseded_by_refund')
     )
     AND NOT EXISTS (
       SELECT 1 FROM "gb_stars_ledger"
       WHERE "event_key" IN (:refundKey, 'refund:' || o.telegram_payment_charge_id)
     )
     ON CONFLICT("entitlement_key") DO UPDATE SET
       "source_charge_id" = excluded."source_charge_id",
       "root_charge_id" = excluded."root_charge_id",
       "source_order_id" = excluded."source_order_id",
       "status" = 'active',
       "expires_at" = excluded."expires_at",
       "revoked_at" = NULL,
       "revoke_reason" = NULL,
       "updated_at" = excluded."updated_at"
     WHERE "gb_stars_entitlements"."source_charge_id" != excluded."source_charge_id"
       AND (
         "gb_stars_entitlements"."status" != 'active'
         OR excluded."expires_at" IS NULL
         OR (
           "gb_stars_entitlements"."expires_at" IS NOT NULL
           AND excluded."expires_at" >= "gb_stars_entitlements"."expires_at"
         )
       )
       AND ("gb_stars_entitlements"."source_order_id" != excluded."source_order_id" OR NOT EXISTS (
         SELECT 1 FROM "gb_stars_ledger"
         WHERE "event_type" = 'refund'
           AND "event_key" = 'refund:' || "gb_stars_entitlements"."source_charge_id"
       ))
     RETURNING *`,
    {
      ':key': key,
      ':userId': userId,
      ':entitlementId': entitlementId,
      ':sourceChargeId': sourceChargeId,
      ':sourceOrderId': sourceOrderId,
      ':nowSec': nowSec,
      ':expiresAt': expiresAt,
      ':settlementKey': settlementKey,
      ':refundKey': refundKey,
    },
  );

  if (result.rows && result.rows.length > 0) {
    return {
      granted: true,
      duplicate: false,
      entitlement: projectEntitlement(result.rows[0], nowSec),
    };
  }

  // Insert suppressed: either unsettled/refunded (atomic WHERE) or monotonic/duplicate no-op.
  if (typeof db.get !== 'function') {
    throw new StarsOrderError('DB_GET_REQUIRED', 'grantEntitlement requires sdk db.get after a suppressed upsert');
  }

  const settlement = await db.get(
    `SELECT "event_key", "telegram_user_id", "order_id", "grant_state"
     FROM "gb_stars_ledger" WHERE "event_key" = :settlementKey`,
    { ':settlementKey': settlementKey },
  );

  const settlementNorm = settlement
    ? {
        telegramUserId: settlement.telegram_user_id ?? settlement.telegramUserId,
        orderId: settlement.order_id ?? settlement.orderId,
        grantState: settlement.grant_state ?? settlement.grantState,
      }
    : null;

  if (
    !settlementNorm ||
    settlementNorm.telegramUserId !== userId ||
    settlementNorm.orderId !== sourceOrderId ||
    settlementNorm.grantState === 'rejected' ||
    settlementNorm.grantState === 'superseded_by_refund'
  ) {
    throw new StarsOrderError(
      'UNSETTLED_GRANT_FORBIDDEN',
      `Cannot grant entitlement "${entitlementId}" without a matching settled ledger entry`,
    );
  }

  const refundRow = await db.get(
    `SELECT "event_key" FROM "gb_stars_ledger" WHERE "event_key" = :refundKey`,
    { ':refundKey': refundKey },
  );

  if (refundRow) {
    throw new StarsOrderError(
      'REFUNDED_CHARGE_CANNOT_GRANT',
      `Cannot grant entitlement "${entitlementId}" for refunded charge ${sourceChargeId}`,
    );
  }

  const existing = normalizeEntitlementRow(
    await db.get(`SELECT * FROM "gb_stars_entitlements" WHERE "entitlement_key" = :key`, { ':key': key }),
  );

  if (!existing) {
    throw new StarsOrderError(
      'UNSETTLED_GRANT_FORBIDDEN',
      `Cannot grant entitlement "${entitlementId}" without a matching settled ledger entry`,
    );
  }

  const [entitlement] = await projectEntitlementsFailClosed(db, [existing], nowSec);
  if (existing.sourceOrderId === sourceOrderId && entitlement.status === 'revoked') {
    throw new StarsOrderError(
      'REFUNDED_CHARGE_CANNOT_GRANT',
      `Cannot grant entitlement "${entitlementId}" after a refund of its initial or current charge`,
    );
  }

  return {
    granted: false,
    duplicate: true,
    entitlement,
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

  return projectEntitlementsFailClosed(db, rows ?? [], nowSec);
}

/**
 * Revoke the entitlement id a subscription still exposes after renewals replace
 * `sourceChargeId`. Idempotent when the row is already revoked.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.entitlementId
 * @param {string} [params.sourceOrderId] Require the entitlement to still be backed by this order
 * @param {string} [params.reason='refunded']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function revokeEntitlementById({
  telegramUserId,
  entitlementId,
  sourceOrderId,
  reason = 'refunded',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof entitlementId !== 'string' || entitlementId.length === 0) return [];
  const nowSec = now();
  const conditions = [
    eq(gbStarsEntitlements.entitlementKey, buildEntitlementKey(userId, entitlementId)),
    eq(gbStarsEntitlements.status, 'active'),
  ];
  if (sourceOrderId) conditions.push(eq(gbStarsEntitlements.sourceOrderId, sourceOrderId));
  const rows = await db
    .update(gbStarsEntitlements)
    .set({
      status: 'revoked',
      revokedAt: nowSec,
      revokeReason: reason,
      updatedAt: nowSec,
    })
    .where(and(...conditions))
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
  if (!row) return null;
  const [projected] = await projectEntitlementsFailClosed(db, [row], now());
  return projected;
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

  return projectEntitlementsFailClosed(db, rows, nowSec);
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
