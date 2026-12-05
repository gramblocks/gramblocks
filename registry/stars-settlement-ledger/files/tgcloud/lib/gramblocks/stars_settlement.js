import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, inArray } from 'sdk/db';
import {
  STARS_CURRENCY,
  StarsOrderError,
  decodeInvoicePayload,
  defaultNowSeconds,
} from './stars_orders.js';
import { gbStarsOrders } from './stars_orders_schema.js';
import { gbStarsLedger } from './stars_settlement_schema.js';

export { gbStarsLedger };

const SETTLEABLE_ORDER_STATUSES = ['created', 'invoice_issued', 'pre_checked'];

/**
 * @param {string} chargeId
 * @returns {string}
 */
export function settlementEventKey(chargeId) {
  return `settlement:${chargeId}`;
}

/**
 * @param {string} chargeId
 * @returns {string}
 */
export function refundEventKey(chargeId) {
  return `refund:${chargeId}`;
}

/**
 * @param {string} chargeId
 * @returns {string}
 */
export function mismatchEventKey(chargeId) {
  return `mismatch:${chargeId}`;
}

/**
 * Process an incoming Telegram `message.successful_payment` update.
 * Enforces `XTR` currency, charge ID idempotency, scoped `(orderId, telegramUserId)` and
 * price match, out-of-order refund precedence, and repairable single-statement grant state.
 * Never grants before durable settlement writes succeed.
 *
 * @param {Object} message - Telegram `Message` object containing `successful_payment`.
 * @param {Object} [options]
 * @param {(ctx: {
 *   order: Record<string, unknown>,
 *   ledger: Record<string, unknown>,
 *   telegramUserId: number,
 *   sku: string,
 *   orderId: string,
 *   telegramPaymentChargeId: string,
 *   amountStars: number,
 *   isRecurring: boolean,
 *   isFirstRecurring: boolean,
 *   subscriptionExpirationDate: number | null,
 *   nowSec: number
 * }) => Promise<void> | void} [options.onSettle]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 * @returns {Promise<{
 *   status: 'settled' | 'repaired' | 'duplicate' | 'superseded_by_refund' | 'rejected',
 *   granted: boolean,
 *   alreadyApplied?: boolean,
 *   reason?: string,
 *   order?: Record<string, unknown> | null,
 *   ledger?: Record<string, unknown> | null
 * }>}
 */
export async function handleSuccessfulPayment(
  message,
  { onSettle, now = defaultNowSeconds, db = sdkDb } = {},
) {
  const sp = message?.successful_payment;
  if (!sp || typeof sp !== 'object') {
    throw new StarsOrderError('MISSING_SUCCESSFUL_PAYMENT', 'message.successful_payment is required');
  }

  const fromUserId = message?.from?.id;
  const chargeId = sp.telegram_payment_charge_id;
  if (!Number.isSafeInteger(fromUserId) || fromUserId <= 0) {
    return { status: 'rejected', granted: false, reason: 'missing_user_id' };
  }
  if (typeof chargeId !== 'string' || chargeId.length === 0) {
    return { status: 'rejected', granted: false, reason: 'missing_charge_id' };
  }

  const nowSec = now();
  const isRecurring = Boolean(sp.is_recurring);
  const isFirstRecurring = Boolean(sp.is_first_recurring);
  const subscriptionExpirationDate = Number.isSafeInteger(sp.subscription_expiration_date)
    ? sp.subscription_expiration_date
    : null;

  async function recordMismatch(reason, order = null) {
    await db
      .insert(gbStarsLedger)
      .values({
        eventKey: mismatchEventKey(chargeId),
        eventType: 'mismatch_rejected',
        telegramPaymentChargeId: chargeId,
        providerPaymentChargeId: sp.provider_payment_charge_id ?? null,
        orderId: order?.orderId ?? null,
        telegramUserId: fromUserId,
        sku: order?.sku ?? null,
        currency: String(sp.currency ?? ''),
        amountStars: Number.isSafeInteger(sp.total_amount) ? sp.total_amount : 0,
        isRecurring: isRecurring ? 1 : 0,
        isFirstRecurring: isFirstRecurring ? 1 : 0,
        subscriptionExpirationDate,
        grantState: 'rejected',
        lastError: reason,
        occurredAt: nowSec,
        appliedAt: null,
        updatedAt: nowSec,
      })
      .onConflictDoNothing()
      .run();
    return { status: 'rejected', granted: false, reason, order };
  }

  if (sp.currency !== STARS_CURRENCY) {
    return recordMismatch('invalid_currency');
  }
  if (!Number.isSafeInteger(sp.total_amount) || sp.total_amount < 1) {
    return recordMismatch('invalid_amount');
  }

  const decoded = decodeInvoicePayload(sp.invoice_payload);
  if (!decoded.valid) {
    return recordMismatch(`invalid_payload:${decoded.reason}`);
  }

  const order = await db
    .select()
    .from(gbStarsOrders)
    .where(eq(gbStarsOrders.orderId, decoded.orderId))
    .get();

  if (!order) {
    return recordMismatch('order_not_found');
  }

  if (order.telegramUserId !== fromUserId) {
    return recordMismatch('user_mismatch', order);
  }
  if (order.currency !== STARS_CURRENCY || sp.total_amount !== order.expectedAmountStars) {
    return recordMismatch('amount_or_currency_mismatch', order);
  }

  const isRenewal = isRecurring && !isFirstRecurring;
  if (!isRenewal && order.status === 'settled' && order.telegramPaymentChargeId !== chargeId) {
    return recordMismatch('order_already_settled_different_charge', order);
  }
  if (order.status === 'cancelled') {
    return recordMismatch('order_cancelled', order);
  }

  // Reordered event check: if a refund event already arrived for this charge ID or order, never grant.
  const priorRefund = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(chargeId)))
    .get();

  if (priorRefund || order.status === 'refunded') {
    const supersededRows = await db
      .insert(gbStarsLedger)
      .values({
        eventKey: settlementEventKey(chargeId),
        eventType: 'settlement',
        telegramPaymentChargeId: chargeId,
        providerPaymentChargeId: sp.provider_payment_charge_id ?? null,
        orderId: order.orderId,
        telegramUserId: fromUserId,
        sku: order.sku,
        currency: STARS_CURRENCY,
        amountStars: sp.total_amount,
        isRecurring: isRecurring ? 1 : 0,
        isFirstRecurring: isFirstRecurring ? 1 : 0,
        subscriptionExpirationDate,
        grantState: 'superseded_by_refund',
        lastError: 'refund_recorded_before_settlement',
        occurredAt: nowSec,
        appliedAt: null,
        updatedAt: nowSec,
      })
      .onConflictDoNothing()
      .returning()
      .run();

    const ledgerRow =
      supersededRows[0] ??
      (await db
        .select()
        .from(gbStarsLedger)
        .where(eq(gbStarsLedger.eventKey, settlementEventKey(chargeId)))
        .get());

    return { status: 'superseded_by_refund', granted: false, order, ledger: ledgerRow };
  }

  const sKey = settlementEventKey(chargeId);
  const insertedLedger = await db
    .insert(gbStarsLedger)
    .values({
      eventKey: sKey,
      eventType: 'settlement',
      telegramPaymentChargeId: chargeId,
      providerPaymentChargeId: sp.provider_payment_charge_id ?? null,
      orderId: order.orderId,
      telegramUserId: fromUserId,
      sku: order.sku,
      currency: STARS_CURRENCY,
      amountStars: sp.total_amount,
      isRecurring: isRecurring ? 1 : 0,
      isFirstRecurring: isFirstRecurring ? 1 : 0,
      subscriptionExpirationDate,
      grantState: 'pending',
      lastError: null,
      occurredAt: nowSec,
      appliedAt: null,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  let ledgerRow = insertedLedger[0];
  let repaired = false;

  if (!ledgerRow) {
    ledgerRow = await db
      .select()
      .from(gbStarsLedger)
      .where(eq(gbStarsLedger.eventKey, sKey))
      .get();

    if (!ledgerRow) {
      throw new StarsOrderError('LEDGER_READ_FAILED', `Missing ledger row for ${sKey}`);
    }
    if (ledgerRow.grantState === 'applied') {
      return { status: 'duplicate', granted: false, alreadyApplied: true, order, ledger: ledgerRow };
    }
    if (ledgerRow.grantState === 'superseded_by_refund') {
      return { status: 'superseded_by_refund', granted: false, order, ledger: ledgerRow };
    }
    if (ledgerRow.grantState === 'rejected') {
      return { status: 'rejected', granted: false, reason: ledgerRow.lastError || 'rejected', order, ledger: ledgerRow };
    }
    repaired = true;
  }

  // Transition order to settled (for initial / one-time payments).
  let settledOrder = order;
  if (!isRenewal && order.status !== 'settled') {
    const updatedOrders = await db
      .update(gbStarsOrders)
      .set({
        status: 'settled',
        telegramPaymentChargeId: chargeId,
        providerPaymentChargeId: sp.provider_payment_charge_id ?? null,
        settledAt: nowSec,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, order.orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          inArray(gbStarsOrders.status, SETTLEABLE_ORDER_STATUSES),
        ),
      )
      .returning()
      .run();

    if (updatedOrders && updatedOrders.length > 0) {
      settledOrder = updatedOrders[0];
    } else {
      const refreshed = await db
        .select()
        .from(gbStarsOrders)
        .where(eq(gbStarsOrders.orderId, order.orderId))
        .get();

      if (refreshed?.status === 'refunded') {
        await db
          .update(gbStarsLedger)
          .set({ grantState: 'superseded_by_refund', updatedAt: now() })
          .where(and(eq(gbStarsLedger.eventKey, sKey), eq(gbStarsLedger.grantState, 'pending')))
          .run();
        return { status: 'superseded_by_refund', granted: false, order: refreshed, ledger: ledgerRow };
      }

      if (!(refreshed?.status === 'settled' && refreshed?.telegramPaymentChargeId === chargeId)) {
        return { status: 'rejected', granted: false, reason: 'order_state_ineligible', order: refreshed };
      }
      settledOrder = refreshed;
    }
  }

  // Re-check refund right before invoking downstream grants.
  const raceRefund = await db
    .select()
    .from(gbStarsLedger)
    .where(eq(gbStarsLedger.eventKey, refundEventKey(chargeId)))
    .get();
  if (raceRefund) {
    await db
      .update(gbStarsLedger)
      .set({ grantState: 'superseded_by_refund', updatedAt: now() })
      .where(and(eq(gbStarsLedger.eventKey, sKey), eq(gbStarsLedger.grantState, 'pending')))
      .run();
    return { status: 'superseded_by_refund', granted: false, order: settledOrder, ledger: ledgerRow };
  }

  if (typeof onSettle === 'function') {
    try {
      await onSettle({
        order: settledOrder,
        ledger: ledgerRow,
        telegramUserId: fromUserId,
        sku: settledOrder.sku,
        orderId: settledOrder.orderId,
        telegramPaymentChargeId: chargeId,
        amountStars: sp.total_amount,
        isRecurring,
        isFirstRecurring,
        subscriptionExpirationDate,
        nowSec,
      });
    } catch (err) {
      await db
        .update(gbStarsLedger)
        .set({
          lastError: err?.message || String(err),
          updatedAt: now(),
        })
        .where(and(eq(gbStarsLedger.eventKey, sKey), eq(gbStarsLedger.grantState, 'pending')))
        .run();
      throw err;
    }
  }

  const appliedAt = now();
  const appliedRows = await db
    .update(gbStarsLedger)
    .set({
      grantState: 'applied',
      appliedAt,
      lastError: null,
      updatedAt: appliedAt,
    })
    .where(and(eq(gbStarsLedger.eventKey, sKey), eq(gbStarsLedger.grantState, 'pending')))
    .returning()
    .run();

  return {
    status: repaired ? 'repaired' : 'settled',
    granted: true,
    order: settledOrder,
    ledger: appliedRows[0] ?? ledgerRow,
  };
}

/**
 * Repair pending settlements left behind by partial write failures after settlement was recorded.
 *
 * @param {Object} params
 * @param {Function} params.onSettle
 * @param {number} [params.limit=50]
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<{ processed: number, repaired: number, superseded: number, failed: Array<{ chargeId: string, error: string }> }>}
 */
export async function reconcilePendingSettlements({
  onSettle,
  limit = 50,
  now = defaultNowSeconds,
  db = sdkDb,
}) {
  if (typeof onSettle !== 'function') {
    throw new StarsOrderError('MISSING_ON_SETTLE', 'reconcilePendingSettlements requires an onSettle callback');
  }

  const pendingRows = await db
    .select()
    .from(gbStarsLedger)
    .where(and(eq(gbStarsLedger.eventType, 'settlement'), eq(gbStarsLedger.grantState, 'pending')))
    .limit(limit)
    .all();

  let repaired = 0;
  let superseded = 0;
  const failed = [];

  for (const row of pendingRows) {
    const refundRow = await db
      .select()
      .from(gbStarsLedger)
      .where(eq(gbStarsLedger.eventKey, refundEventKey(row.telegramPaymentChargeId)))
      .get();

    if (refundRow) {
      await db
        .update(gbStarsLedger)
        .set({ grantState: 'superseded_by_refund', updatedAt: now() })
        .where(and(eq(gbStarsLedger.eventKey, row.eventKey), eq(gbStarsLedger.grantState, 'pending')))
        .run();
      superseded += 1;
      continue;
    }

    const order = row.orderId
      ? await db.select().from(gbStarsOrders).where(eq(gbStarsOrders.orderId, row.orderId)).get()
      : null;

    if (!order || order.status === 'refunded') {
      await db
        .update(gbStarsLedger)
        .set({ grantState: 'superseded_by_refund', updatedAt: now() })
        .where(and(eq(gbStarsLedger.eventKey, row.eventKey), eq(gbStarsLedger.grantState, 'pending')))
        .run();
      superseded += 1;
      continue;
    }

    try {
      await onSettle({
        order,
        ledger: row,
        telegramUserId: row.telegramUserId,
        sku: order.sku,
        orderId: order.orderId,
        telegramPaymentChargeId: row.telegramPaymentChargeId,
        amountStars: row.amountStars,
        isRecurring: Boolean(row.isRecurring),
        isFirstRecurring: Boolean(row.isFirstRecurring),
        subscriptionExpirationDate: row.subscriptionExpirationDate ?? null,
        nowSec: now(),
      });

      const appliedAt = now();
      await db
        .update(gbStarsLedger)
        .set({ grantState: 'applied', appliedAt, lastError: null, updatedAt: appliedAt })
        .where(and(eq(gbStarsLedger.eventKey, row.eventKey), eq(gbStarsLedger.grantState, 'pending')))
        .run();
      repaired += 1;
    } catch (err) {
      await db
        .update(gbStarsLedger)
        .set({ lastError: err?.message || String(err), updatedAt: now() })
        .where(and(eq(gbStarsLedger.eventKey, row.eventKey), eq(gbStarsLedger.grantState, 'pending')))
        .run();
      failed.push({ chargeId: row.telegramPaymentChargeId, error: err?.message || String(err) });
    }
  }

  return { processed: pendingRows.length, repaired, superseded, failed };
}

/**
 * Reconcile Bot API `getStarTransactions` output against the local `gb_stars_ledger`.
 * Read-only audit: detects missed incoming payments, amount mismatches, pending grants,
 * and platform refunds missing locally.
 *
 * @param {Object} [params]
 * @param {number} [params.offset=0]
 * @param {number} [params.limit=100]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<{
 *   checkedCount: number,
 *   matched: number,
 *   missingLocally: Array<Record<string, unknown>>,
 *   amountMismatches: Array<Record<string, unknown>>,
 *   pendingGrants: Array<Record<string, unknown>>,
 *   missingRefundsLocally: Array<Record<string, unknown>>
 * }>}
 */
export async function reconcileStarTransactions({
  offset = 0,
  limit = 100,
  db = sdkDb,
  api = sdkApi,
} = {}) {
  const res = await api.getStarTransactions({ offset, limit });
  const txs = Array.isArray(res?.transactions) ? res.transactions : [];

  let matched = 0;
  const missingLocally = [];
  const amountMismatches = [];
  const pendingGrants = [];
  const missingRefundsLocally = [];

  for (const tx of txs) {
    if (!tx || typeof tx.id !== 'string') continue;

    if (tx.source) {
      const local = await db
        .select()
        .from(gbStarsLedger)
        .where(eq(gbStarsLedger.eventKey, settlementEventKey(tx.id)))
        .get();

      if (!local) {
        missingLocally.push({
          chargeId: tx.id,
          amount: tx.amount,
          date: tx.date,
          userId: tx.source?.user?.id ?? null,
          invoicePayload: tx.source?.invoice_payload ?? null,
        });
      } else if (local.amountStars !== tx.amount) {
        amountMismatches.push({
          chargeId: tx.id,
          botApiAmount: tx.amount,
          localAmount: local.amountStars,
          orderId: local.orderId,
        });
      } else if (local.grantState === 'pending') {
        pendingGrants.push({
          chargeId: tx.id,
          orderId: local.orderId,
          telegramUserId: local.telegramUserId,
          lastError: local.lastError,
        });
      } else {
        matched += 1;
      }
    }

    if (tx.receiver) {
      const localRefund = await db
        .select()
        .from(gbStarsLedger)
        .where(eq(gbStarsLedger.eventKey, refundEventKey(tx.id)))
        .get();

      if (!localRefund) {
        missingRefundsLocally.push({
          chargeId: tx.id,
          amount: tx.amount,
          date: tx.date,
          userId: tx.receiver?.user?.id ?? null,
        });
      } else if (!tx.source) {
        matched += 1;
      }
    }
  }

  return {
    checkedCount: txs.length,
    matched,
    missingLocally,
    amountMismatches,
    pendingGrants,
    missingRefundsLocally,
  };
}
