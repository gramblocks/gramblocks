import { db as sdkDb } from 'sdk';
import { sql } from 'sdk/db';
import { StarsOrderError, assertTelegramUserId, defaultNowSeconds } from './stars_orders.js';
import { mismatchEventKey, refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsCreditEntries } from './stars_usage_schema.js';

export { gbStarsCreditEntries };

function assertRawDb(db) {
  if (!db || typeof db.run !== 'function' || typeof db.get !== 'function' || typeof db.all !== 'function') {
    throw new StarsOrderError(
      'DB_ADAPTER_MISSING_RAW_METHODS',
      'db.run, db.get, and db.all are required for atomic usage metering',
    );
  }
}

function extractRows(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

function mapUsageEntry(row) {
  return {
    id: Number(row.id),
    entryKey: row.entry_key ?? row.entryKey,
    telegramUserId: Number(row.telegram_user_id ?? row.telegramUserId),
    entryType: row.entry_type ?? row.entryType,
    deltaUnits: Number(row.delta_units ?? row.deltaUnits),
    requestedUnits: Number(row.requested_units ?? row.requestedUnits ?? 0),
    unrecoveredUnits: Number(row.unrecovered_units ?? row.unrecoveredUnits ?? 0),
    status: row.status,
    sourceChargeId: row.source_charge_id ?? row.sourceChargeId ?? null,
    requestId: row.request_id ?? row.requestId ?? null,
    reason: row.reason ?? null,
    balanceUnits: Number(row.balance_units ?? row.balanceUnits ?? 0),
    lifetimeCreditedUnits: Number(row.lifetime_credited_units ?? row.lifetimeCreditedUnits ?? 0),
    lifetimeConsumedUnits: Number(row.lifetime_consumed_units ?? row.lifetimeConsumedUnits ?? 0),
    lifetimeReversedUnits: Number(row.lifetime_reversed_units ?? row.lifetimeReversedUnits ?? 0),
    createdAt: Number(row.created_at ?? row.createdAt ?? 0),
    updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0),
  };
}

function mapAccountSnapshot(userId, row) {
  if (!row) {
    return {
      telegramUserId: userId,
      balanceUnits: 0,
      lifetimeCreditedUnits: 0,
      lifetimeConsumedUnits: 0,
      lifetimeReversedUnits: 0,
      updatedAt: 0,
    };
  }
  return {
    telegramUserId: Number(row.telegram_user_id ?? row.telegramUserId ?? userId),
    balanceUnits: Number(row.balance_units ?? row.balanceUnits ?? 0),
    lifetimeCreditedUnits: Number(row.lifetime_credited_units ?? row.lifetimeCreditedUnits ?? 0),
    lifetimeConsumedUnits: Number(row.lifetime_consumed_units ?? row.lifetimeConsumedUnits ?? 0),
    lifetimeReversedUnits: Number(row.lifetime_reversed_units ?? row.lifetimeReversedUnits ?? 0),
    updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0),
  };
}

/**
 * Credit account-level usage units strictly from a settled, non-refunded Stars payment.
 * Atomically validates the settled `gb_stars_ledger` + `gb_stars_orders` state and appends
 * a single canonical result row with the updated user balance snapshot via
 * `INSERT ... SELECT ... ON CONFLICT DO NOTHING RETURNING`.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sourceChargeId
 * @param {number} params.units
 * @param {string} [params.reason='stars_pack_topup']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{ applied: boolean, duplicate: boolean, repaired: boolean, balanceUnits: number }>}
 */
export async function creditUsageFromSettlement({
  telegramUserId,
  sourceChargeId,
  units,
  reason = 'stars_pack_topup',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  assertRawDb(db);
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof sourceChargeId !== 'string' || sourceChargeId.length === 0) {
    throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'sourceChargeId is required');
  }
  if (!Number.isSafeInteger(units) || units < 1) {
    throw new StarsOrderError('INVALID_UNITS', 'units must be a positive integer');
  }

  const entryKey = `topup:${sourceChargeId}`;
  const sKey = settlementEventKey(sourceChargeId);
  const rKey = refundEventKey(sourceChargeId);
  const mKey = mismatchEventKey(sourceChargeId);
  const nowSec = now();
  const reasonText = typeof reason === 'string' && reason.length > 0 ? reason : 'stars_pack_topup';

  const insertResult = await db.run(sql`
    INSERT INTO gb_stars_credit_entries (
      entry_key,
      telegram_user_id,
      entry_type,
      delta_units,
      requested_units,
      unrecovered_units,
      status,
      source_charge_id,
      request_id,
      reason,
      balance_units,
      lifetime_credited_units,
      lifetime_consumed_units,
      lifetime_reversed_units,
      created_at,
      updated_at
    )
    SELECT
      ${entryKey},
      ${userId},
      'topup',
      ${units},
      ${units},
      0,
      'applied',
      ${sourceChargeId},
      NULL,
      ${reasonText},
      COALESCE(latest.balance_units, 0) + ${units},
      COALESCE(latest.lifetime_credited_units, 0) + ${units},
      COALESCE(latest.lifetime_consumed_units, 0),
      COALESCE(latest.lifetime_reversed_units, 0),
      ${nowSec},
      ${nowSec}
    FROM gb_stars_ledger s
    LEFT JOIN (
      SELECT
        balance_units,
        lifetime_credited_units,
        lifetime_consumed_units,
        lifetime_reversed_units
      FROM gb_stars_credit_entries
      WHERE telegram_user_id = ${userId}
      ORDER BY id DESC
      LIMIT 1
    ) AS latest ON 1 = 1
    WHERE s.event_key = ${sKey}
      AND s.event_type = 'settlement'
      AND s.telegram_payment_charge_id = ${sourceChargeId}
      AND s.telegram_user_id = ${userId}
      AND s.currency = 'XTR'
      AND s.amount_stars > 0
      AND s.grant_state IN ('pending', 'applied')
      AND s.order_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM gb_stars_ledger r
        WHERE r.event_key = ${rKey}
      )
      AND NOT EXISTS (
        SELECT 1 FROM gb_stars_ledger m
        WHERE m.event_key = ${mKey}
      )
      AND EXISTS (
        SELECT 1 FROM gb_stars_orders o
        WHERE o.order_id = s.order_id
          AND o.telegram_user_id = ${userId}
          AND o.currency = 'XTR'
          AND o.expected_amount_stars = s.amount_stars
          AND o.status = 'settled'
      )
    ON CONFLICT(entry_key) DO NOTHING
    RETURNING *
  `);

  const inserted = extractRows(insertResult);
  if (inserted.length > 0) {
    return {
      applied: true,
      duplicate: false,
      repaired: false,
      balanceUnits: Number(inserted[0].balance_units),
    };
  }

  const existing = await db.get(sql`
    SELECT * FROM gb_stars_credit_entries WHERE entry_key = ${entryKey}
  `);

  if (existing) {
    const existingUserId = Number(existing.telegram_user_id ?? existing.telegramUserId);
    const existingChargeId = existing.source_charge_id ?? existing.sourceChargeId;
    const existingUnits = Number(existing.requested_units ?? existing.requestedUnits);
    if (existingUserId !== userId || existingChargeId !== sourceChargeId || existingUnits !== units) {
      throw new StarsOrderError(
        'IDEMPOTENCY_CONFLICT',
        `sourceChargeId ${sourceChargeId} was already credited with different parameters`,
      );
    }
    const account = await getUsageAccount({ telegramUserId: userId, db });
    return {
      applied: false,
      duplicate: true,
      repaired: false,
      balanceUnits: account.balanceUnits,
    };
  }

  const refundRow = await db.get(sql`
    SELECT event_key FROM gb_stars_ledger WHERE event_key = ${rKey}
  `);
  const settlement = await db.get(sql`
    SELECT grant_state, order_id FROM gb_stars_ledger WHERE event_key = ${sKey}
  `);
  const order = settlement?.order_id
    ? await db.get(sql`SELECT status FROM gb_stars_orders WHERE order_id = ${settlement.order_id}`)
    : null;

  if (refundRow || settlement?.grant_state === 'superseded_by_refund' || order?.status === 'refunded') {
    throw new StarsOrderError(
      'REFUNDED_CHARGE_CANNOT_GRANT',
      `Cannot credit usage units for refunded charge ${sourceChargeId}`,
    );
  }

  throw new StarsOrderError(
    'UNSETTLED_GRANT_FORBIDDEN',
    `Cannot credit usage units without a valid settled ledger entry for ${sourceChargeId}`,
  );
}

/**
 * Atomically consume account usage units in a single bound SQLite statement using
 * `INSERT ... SELECT ... ON CONFLICT DO NOTHING RETURNING`.
 * Records a canonical `'applied'` or `'rejected'` row so both successful and
 * insufficient-balance debits are strictly idempotent per `(telegramUserId, requestId)`
 * and reject parameter mismatches.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {number} params.units
 * @param {string} params.requestId
 * @param {string} [params.reason='usage']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{ ok: boolean, duplicate: boolean, reason?: string, remainingUnits: number }>}
 */
export async function consumeUsageUnits({
  telegramUserId,
  units,
  requestId,
  reason = 'usage',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  assertRawDb(db);
  const userId = assertTelegramUserId(telegramUserId);
  if (!Number.isSafeInteger(units) || units < 1) {
    throw new StarsOrderError('INVALID_UNITS', 'units must be a positive integer');
  }
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw new StarsOrderError('INVALID_REQUEST_ID', 'requestId is required for idempotent usage debit');
  }

  const entryKey = `debit:${userId}:${requestId}`;
  const nowSec = now();
  const reasonText = typeof reason === 'string' && reason.length > 0 ? reason : 'usage';
  const negativeUnits = -units;

  const insertResult = await db.run(sql`
    INSERT INTO gb_stars_credit_entries (
      entry_key,
      telegram_user_id,
      entry_type,
      delta_units,
      requested_units,
      unrecovered_units,
      status,
      source_charge_id,
      request_id,
      reason,
      balance_units,
      lifetime_credited_units,
      lifetime_consumed_units,
      lifetime_reversed_units,
      created_at,
      updated_at
    )
    SELECT
      ${entryKey},
      ${userId},
      'debit',
      CASE WHEN COALESCE(latest.balance_units, 0) >= ${units} THEN ${negativeUnits} ELSE 0 END,
      ${units},
      0,
      CASE WHEN COALESCE(latest.balance_units, 0) >= ${units} THEN 'applied' ELSE 'rejected' END,
      NULL,
      ${requestId},
      ${reasonText},
      CASE WHEN COALESCE(latest.balance_units, 0) >= ${units} THEN COALESCE(latest.balance_units, 0) - ${units} ELSE COALESCE(latest.balance_units, 0) END,
      COALESCE(latest.lifetime_credited_units, 0),
      CASE WHEN COALESCE(latest.balance_units, 0) >= ${units} THEN COALESCE(latest.lifetime_consumed_units, 0) + ${units} ELSE COALESCE(latest.lifetime_consumed_units, 0) END,
      COALESCE(latest.lifetime_reversed_units, 0),
      ${nowSec},
      ${nowSec}
    FROM (SELECT 1) AS _seed
    LEFT JOIN (
      SELECT
        balance_units,
        lifetime_credited_units,
        lifetime_consumed_units,
        lifetime_reversed_units
      FROM gb_stars_credit_entries
      WHERE telegram_user_id = ${userId}
      ORDER BY id DESC
      LIMIT 1
    ) AS latest ON 1 = 1
    WHERE 1 = 1
    ON CONFLICT(entry_key) DO NOTHING
    RETURNING *
  `);

  const inserted = extractRows(insertResult);
  if (inserted.length > 0) {
    const row = inserted[0];
    const remainingUnits = Number(row.balance_units);
    if (row.status === 'applied') {
      return { ok: true, duplicate: false, remainingUnits };
    }
    return {
      ok: false,
      duplicate: false,
      reason: 'insufficient_balance',
      remainingUnits,
    };
  }

  const existing = await db.get(sql`
    SELECT * FROM gb_stars_credit_entries WHERE entry_key = ${entryKey}
  `);

  if (
    !existing ||
    Number(existing.telegram_user_id ?? existing.telegramUserId) !== userId ||
    (existing.request_id ?? existing.requestId) !== requestId ||
    Number(existing.requested_units ?? existing.requestedUnits) !== units
  ) {
    throw new StarsOrderError('IDEMPOTENCY_CONFLICT', 'requestId was already used with different parameters');
  }

  const account = await getUsageAccount({ telegramUserId: userId, db });
  if (existing.status === 'applied') {
    return { ok: true, duplicate: true, remainingUnits: account.balanceUnits };
  }
  if (existing.status === 'rejected') {
    return {
      ok: false,
      duplicate: true,
      reason: 'insufficient_balance',
      remainingUnits: account.balanceUnits,
    };
  }

  throw new StarsOrderError('STORAGE_ERROR', `Unexpected credit entry status: ${String(existing.status)}`);
}

/**
 * Reverse credited usage units on refund in a single atomic statement, validating both
 * the applied top-up and the scoped `refund:<sourceChargeId>` marker in `gb_stars_ledger`.
 * Clamps account balance at zero and stores exact `unrecoveredUnits` for support review.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sourceChargeId
 * @param {string} [params.reason='refunded']
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{
 *   reversed: boolean,
 *   duplicate: boolean,
 *   clawedBackUnits: number,
 *   unrecoveredUnits: number,
 *   balanceUnits: number
 * }>}
 */
export async function reverseUsageForRefund({
  telegramUserId,
  sourceChargeId,
  reason = 'refunded',
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  assertRawDb(db);
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof sourceChargeId !== 'string' || sourceChargeId.length === 0) {
    throw new StarsOrderError('INVALID_CHARGE_ID', 'sourceChargeId is required');
  }

  const topupKey = `topup:${sourceChargeId}`;
  const reversalKey = `refund:${sourceChargeId}`;
  const refundLedgerKey = refundEventKey(sourceChargeId);
  const nowSec = now();
  const reasonText = typeof reason === 'string' && reason.length > 0 ? reason : 'refunded';

  const insertResult = await db.run(sql`
    INSERT INTO gb_stars_credit_entries (
      entry_key,
      telegram_user_id,
      entry_type,
      delta_units,
      requested_units,
      unrecovered_units,
      status,
      source_charge_id,
      request_id,
      reason,
      balance_units,
      lifetime_credited_units,
      lifetime_consumed_units,
      lifetime_reversed_units,
      created_at,
      updated_at
    )
    SELECT
      ${reversalKey},
      ${userId},
      'refund_reversal',
      0 - CASE WHEN COALESCE(latest.balance_units, 0) >= t.delta_units THEN t.delta_units ELSE COALESCE(latest.balance_units, 0) END,
      t.delta_units,
      CASE WHEN COALESCE(latest.balance_units, 0) >= t.delta_units THEN 0 ELSE t.delta_units - COALESCE(latest.balance_units, 0) END,
      'applied',
      ${sourceChargeId},
      NULL,
      ${reasonText},
      CASE WHEN COALESCE(latest.balance_units, 0) >= t.delta_units THEN COALESCE(latest.balance_units, 0) - t.delta_units ELSE 0 END,
      COALESCE(latest.lifetime_credited_units, 0),
      COALESCE(latest.lifetime_consumed_units, 0),
      COALESCE(latest.lifetime_reversed_units, 0) + CASE WHEN COALESCE(latest.balance_units, 0) >= t.delta_units THEN t.delta_units ELSE COALESCE(latest.balance_units, 0) END,
      ${nowSec},
      ${nowSec}
    FROM gb_stars_credit_entries t
    INNER JOIN gb_stars_ledger r
      ON r.event_key = ${refundLedgerKey}
     AND r.event_type = 'refund'
     AND r.telegram_payment_charge_id = ${sourceChargeId}
     AND r.telegram_user_id = ${userId}
     AND r.grant_state = 'applied'
    LEFT JOIN (
      SELECT
        balance_units,
        lifetime_credited_units,
        lifetime_consumed_units,
        lifetime_reversed_units
      FROM gb_stars_credit_entries
      WHERE telegram_user_id = ${userId}
      ORDER BY id DESC
      LIMIT 1
    ) AS latest ON 1 = 1
    WHERE t.entry_key = ${topupKey}
      AND t.entry_type = 'topup'
      AND t.status = 'applied'
      AND t.telegram_user_id = ${userId}
      AND t.source_charge_id = ${sourceChargeId}
      AND t.delta_units > 0
    ON CONFLICT(entry_key) DO NOTHING
    RETURNING *
  `);

  const inserted = extractRows(insertResult);
  if (inserted.length > 0) {
    const row = inserted[0];
    return {
      reversed: true,
      duplicate: false,
      clawedBackUnits: Math.abs(Number(row.delta_units)),
      unrecoveredUnits: Number(row.unrecovered_units),
      balanceUnits: Number(row.balance_units),
    };
  }

  const existingReversal = await db.get(sql`
    SELECT * FROM gb_stars_credit_entries WHERE entry_key = ${reversalKey}
  `);

  if (existingReversal) {
    if (
      Number(existingReversal.telegram_user_id ?? existingReversal.telegramUserId) !== userId ||
      (existingReversal.source_charge_id ?? existingReversal.sourceChargeId) !== sourceChargeId
    ) {
      throw new StarsOrderError('USER_MISMATCH', 'Charge ID belongs to a different Telegram user');
    }
    const account = await getUsageAccount({ telegramUserId: userId, db });
    return {
      reversed: false,
      duplicate: true,
      clawedBackUnits: 0,
      unrecoveredUnits: 0,
      balanceUnits: account.balanceUnits,
    };
  }

  const topup = await db.get(sql`
    SELECT * FROM gb_stars_credit_entries WHERE entry_key = ${topupKey}
  `);

  if (!topup || topup.status !== 'applied') {
    const refundLedger = await db.get(sql`
      SELECT telegram_user_id FROM gb_stars_ledger WHERE event_key = ${refundLedgerKey}
    `);
    if (refundLedger && Number(refundLedger.telegram_user_id) !== userId) {
      throw new StarsOrderError('USER_MISMATCH', 'Refund ledger entry belongs to a different Telegram user');
    }
    const account = await getUsageAccount({ telegramUserId: userId, db });
    return {
      reversed: false,
      duplicate: false,
      clawedBackUnits: 0,
      unrecoveredUnits: 0,
      balanceUnits: account.balanceUnits,
    };
  }

  if (Number(topup.telegram_user_id ?? topup.telegramUserId) !== userId) {
    throw new StarsOrderError('USER_MISMATCH', 'Charge ID belongs to a different Telegram user');
  }

  const refundLedger = await db.get(sql`
    SELECT event_type, telegram_user_id, grant_state
    FROM gb_stars_ledger
    WHERE event_key = ${refundLedgerKey}
  `);

  if (!refundLedger || refundLedger.event_type !== 'refund' || refundLedger.grant_state !== 'applied') {
    throw new StarsOrderError(
      'REFUND_NOT_RECORDED',
      `Cannot reverse usage without a recorded refund for ${sourceChargeId}`,
    );
  }
  if (Number(refundLedger.telegram_user_id) !== userId) {
    throw new StarsOrderError('USER_MISMATCH', 'Refund ledger entry belongs to a different Telegram user');
  }

  throw new StarsOrderError('STORAGE_ERROR', `Failed to reverse usage for charge ${sourceChargeId}`);
}

/**
 * Read a Telegram user's latest usage credit balance and lifetime counters from the
 * canonical append-only ledger using the `(telegram_user_id, id)` index.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{
 *   telegramUserId: number,
 *   balanceUnits: number,
 *   lifetimeCreditedUnits: number,
 *   lifetimeConsumedUnits: number,
 *   lifetimeReversedUnits: number,
 *   updatedAt: number
 * }>}
 */
export async function getUsageAccount({ telegramUserId, db = sdkDb }) {
  assertRawDb(db);
  const userId = assertTelegramUserId(telegramUserId);
  const row = await db.get(sql`
    SELECT
      telegram_user_id,
      balance_units,
      lifetime_credited_units,
      lifetime_consumed_units,
      lifetime_reversed_units,
      updated_at
    FROM gb_stars_credit_entries
    WHERE telegram_user_id = ${userId}
    ORDER BY id DESC
    LIMIT 1
  `);

  return mapAccountSnapshot(userId, row);
}

/**
 * List recent usage credit/debit/reversal entries for a Telegram user in reverse
 * monotonic insertion order.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {number} [params.limit=20]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function listUsageEntries({ telegramUserId, limit = 20, db = sdkDb }) {
  assertRawDb(db);
  const userId = assertTelegramUserId(telegramUserId);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new StarsOrderError('INVALID_LIMIT', 'limit must be a positive integer');
  }
  const safeLimit = Math.min(limit, 1000);
  const rows = await db.all(sql`
    SELECT *
    FROM gb_stars_credit_entries
    WHERE telegram_user_id = ${userId}
    ORDER BY id DESC
    LIMIT ${safeLimit}
  `);

  return (rows || []).map(mapUsageEntry);
}
