import { db as sdkDb } from 'sdk';
import { and, desc, eq, gte, sql } from 'sdk/db';
import { StarsOrderError, assertTelegramUserId, defaultNowSeconds } from './stars_orders.js';
import { refundEventKey, settlementEventKey } from './stars_settlement.js';
import { gbStarsLedger } from './stars_settlement_schema.js';
import { gbStarsCreditAccounts, gbStarsCreditEntries } from './stars_usage_schema.js';

export { gbStarsCreditAccounts, gbStarsCreditEntries };

/**
 * Credit account-level usage units strictly from a settled, non-refunded Stars payment.
 * Uses a two-step pending/applied entry state so partial write failures can safely recover on replay
 * without double-crediting.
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
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof sourceChargeId !== 'string' || sourceChargeId.length === 0) {
    throw new StarsOrderError('UNSETTLED_GRANT_FORBIDDEN', 'sourceChargeId is required');
  }
  if (!Number.isSafeInteger(units) || units < 1) {
    throw new StarsOrderError('INVALID_UNITS', 'units must be a positive integer');
  }

  const settlement = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, settlementEventKey(sourceChargeId)))
    .get();

  if (
    !settlement ||
    settlement.telegramUserId !== userId ||
    settlement.grantState === 'rejected' ||
    settlement.grantState === 'superseded_by_refund'
  ) {
    throw new StarsOrderError(
      'UNSETTLED_GRANT_FORBIDDEN',
      `Cannot credit usage units without a valid settled ledger entry for ${sourceChargeId}`,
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
      `Cannot credit usage units for refunded charge ${sourceChargeId}`,
    );
  }

  const entryKey = `topup:${sourceChargeId}`;
  const nowSec = now();

  const inserted = await db
    .insert(gbStarsCreditEntries)
    .values({
      entryKey,
      telegramUserId: userId,
      entryType: 'topup',
      deltaUnits: units,
      status: 'pending',
      sourceChargeId,
      requestId: null,
      reason,
      createdAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  let repaired = false;
  if (!inserted || inserted.length === 0) {
    const existing = await db
      .select()
      .from(gbStarsCreditEntries)
      .where(eq(gbStarsCreditEntries.entryKey, entryKey))
      .get();

    if (existing?.status === 'applied') {
      const account = await getUsageAccount({ telegramUserId: userId, db });
      return { applied: false, duplicate: true, repaired: false, balanceUnits: account.balanceUnits };
    }
    repaired = true;
  }

  const upsertedAccounts = await db
    .insert(gbStarsCreditAccounts)
    .values({
      telegramUserId: userId,
      balanceUnits: units,
      lifetimeCreditedUnits: units,
      lifetimeConsumedUnits: 0,
      lifetimeReversedUnits: 0,
      updatedAt: nowSec,
    })
    .onConflictDoUpdate({
      target: gbStarsCreditAccounts.telegramUserId,
      set: {
        balanceUnits: sql`${gbStarsCreditAccounts.balanceUnits} + excluded.balance_units`,
        lifetimeCreditedUnits: sql`${gbStarsCreditAccounts.lifetimeCreditedUnits} + excluded.lifetime_credited_units`,
        updatedAt: nowSec,
      },
    })
    .returning()
    .run();

  await db
    .update(gbStarsCreditEntries)
    .set({ status: 'applied', updatedAt: now() })
    .where(and(eq(gbStarsCreditEntries.entryKey, entryKey), eq(gbStarsCreditEntries.status, 'pending')))
    .run();

  return {
    applied: true,
    duplicate: false,
    repaired,
    balanceUnits: upsertedAccounts[0]?.balanceUnits ?? units,
  };
}

/**
 * Atomically consume account usage units using a single-statement conditional debit
 * (`balance_units >= units`) and caller-provided `requestId` idempotency.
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
  const userId = assertTelegramUserId(telegramUserId);
  if (!Number.isSafeInteger(units) || units < 1) {
    throw new StarsOrderError('INVALID_UNITS', 'units must be a positive integer');
  }
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw new StarsOrderError('INVALID_REQUEST_ID', 'requestId is required for idempotent usage debit');
  }

  const entryKey = `debit:${userId}:${requestId}`;
  const nowSec = now();

  const inserted = await db
    .insert(gbStarsCreditEntries)
    .values({
      entryKey,
      telegramUserId: userId,
      entryType: 'debit',
      deltaUnits: -units,
      status: 'pending',
      sourceChargeId: null,
      requestId,
      reason,
      createdAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  if (!inserted || inserted.length === 0) {
    const existing = await db
      .select()
      .from(gbStarsCreditEntries)
      .where(eq(gbStarsCreditEntries.entryKey, entryKey))
      .get();

    if (existing && (existing.telegramUserId !== userId || existing.deltaUnits !== -units)) {
      throw new StarsOrderError('IDEMPOTENCY_CONFLICT', 'requestId was already used with different parameters');
    }
    const account = await getUsageAccount({ telegramUserId: userId, db });
    if (existing?.status === 'applied') {
      return { ok: true, duplicate: true, remainingUnits: account.balanceUnits };
    }
    if (existing?.status === 'rejected') {
      return {
        ok: false,
        duplicate: true,
        reason: 'insufficient_balance',
        remainingUnits: account.balanceUnits,
      };
    }
  }

  const debited = await db
    .update(gbStarsCreditAccounts)
    .set({
      balanceUnits: sql`${gbStarsCreditAccounts.balanceUnits} - ${units}`,
      lifetimeConsumedUnits: sql`${gbStarsCreditAccounts.lifetimeConsumedUnits} + ${units}`,
      updatedAt: nowSec,
    })
    .where(
      and(
        eq(gbStarsCreditAccounts.telegramUserId, userId),
        gte(gbStarsCreditAccounts.balanceUnits, units),
      ),
    )
    .returning()
    .run();

  if (!debited || debited.length === 0) {
    await db
      .update(gbStarsCreditEntries)
      .set({ status: 'rejected', updatedAt: now() })
      .where(and(eq(gbStarsCreditEntries.entryKey, entryKey), eq(gbStarsCreditEntries.status, 'pending')))
      .run();

    const account = await getUsageAccount({ telegramUserId: userId, db });
    return {
      ok: false,
      duplicate: false,
      reason: 'insufficient_balance',
      remainingUnits: account.balanceUnits,
    };
  }

  await db
    .update(gbStarsCreditEntries)
    .set({ status: 'applied', updatedAt: now() })
    .where(and(eq(gbStarsCreditEntries.entryKey, entryKey), eq(gbStarsCreditEntries.status, 'pending')))
    .run();

  return {
    ok: true,
    duplicate: false,
    remainingUnits: debited[0].balanceUnits,
  };
}

/**
 * Reverse credited usage units on refund, clamping account balance at zero and reporting
 * any `unrecoveredUnits` already consumed prior to the refund for support review.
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
  const userId = assertTelegramUserId(telegramUserId);
  const topup = await db
    .select()
    .from(gbStarsCreditEntries)
    .where(eq(gbStarsCreditEntries.entryKey, `topup:${sourceChargeId}`))
    .get();

  if (!topup || topup.telegramUserId !== userId || topup.status !== 'applied') {
    const account = await getUsageAccount({ telegramUserId: userId, db });
    return {
      reversed: false,
      duplicate: false,
      clawedBackUnits: 0,
      unrecoveredUnits: 0,
      balanceUnits: account.balanceUnits,
    };
  }

  const reversalKey = `refund:${sourceChargeId}`;
  const nowSec = now();
  const unitsToReverse = topup.deltaUnits;

  const claimed = await db
    .insert(gbStarsCreditEntries)
    .values({
      entryKey: reversalKey,
      telegramUserId: userId,
      entryType: 'refund_reversal',
      deltaUnits: -unitsToReverse,
      status: 'pending',
      sourceChargeId,
      requestId: null,
      reason,
      createdAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  if (!claimed || claimed.length === 0) {
    const existing = await db
      .select()
      .from(gbStarsCreditEntries)
      .where(eq(gbStarsCreditEntries.entryKey, reversalKey))
      .get();
    if (existing?.status === 'applied') {
      const account = await getUsageAccount({ telegramUserId: userId, db });
      return {
        reversed: false,
        duplicate: true,
        clawedBackUnits: 0,
        unrecoveredUnits: 0,
        balanceUnits: account.balanceUnits,
      };
    }
  }

  const before = await getUsageAccount({ telegramUserId: userId, db });
  const updated = await db
    .update(gbStarsCreditAccounts)
    .set({
      balanceUnits: sql`CASE WHEN ${gbStarsCreditAccounts.balanceUnits} >= ${unitsToReverse} THEN ${gbStarsCreditAccounts.balanceUnits} - ${unitsToReverse} ELSE 0 END`,
      lifetimeReversedUnits: sql`${gbStarsCreditAccounts.lifetimeReversedUnits} + CASE WHEN ${gbStarsCreditAccounts.balanceUnits} >= ${unitsToReverse} THEN ${unitsToReverse} ELSE ${gbStarsCreditAccounts.balanceUnits} END`,
      updatedAt: nowSec,
    })
    .where(eq(gbStarsCreditAccounts.telegramUserId, userId))
    .returning()
    .run();

  const afterBalance = updated[0]?.balanceUnits ?? 0;
  const clawedBackUnits = Math.max(0, before.balanceUnits - afterBalance);
  const unrecoveredUnits = Math.max(0, unitsToReverse - clawedBackUnits);

  await db
    .update(gbStarsCreditEntries)
    .set({ status: 'applied', updatedAt: now() })
    .where(and(eq(gbStarsCreditEntries.entryKey, reversalKey), eq(gbStarsCreditEntries.status, 'pending')))
    .run();

  return {
    reversed: true,
    duplicate: false,
    clawedBackUnits,
    unrecoveredUnits,
    balanceUnits: afterBalance,
  };
}

/**
 * Read a Telegram user's usage credit balance and lifetime counters.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, number>>}
 */
export async function getUsageAccount({ telegramUserId, db = sdkDb }) {
  const userId = assertTelegramUserId(telegramUserId);
  const row = await db
    .select()
    .from(gbStarsCreditAccounts)
    .where(eq(gbStarsCreditAccounts.telegramUserId, userId))
    .get();

  return (
    row ?? {
      telegramUserId: userId,
      balanceUnits: 0,
      lifetimeCreditedUnits: 0,
      lifetimeConsumedUnits: 0,
      lifetimeReversedUnits: 0,
      updatedAt: 0,
    }
  );
}

/**
 * List recent usage credit/debit/reversal entries for a Telegram user.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {number} [params.limit=20]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function listUsageEntries({ telegramUserId, limit = 20, db = sdkDb }) {
  const userId = assertTelegramUserId(telegramUserId);
  return db
    .select()
    .from(gbStarsCreditEntries)
    .where(eq(gbStarsCreditEntries.telegramUserId, userId))
    .orderBy(desc(gbStarsCreditEntries.createdAt))
    .limit(limit)
    .all();
}
