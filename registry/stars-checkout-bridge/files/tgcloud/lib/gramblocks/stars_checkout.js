import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, inArray, isNull, or, sql } from 'sdk/db';
import {
  STARS_CURRENCY,
  StarsOrderError,
  assertTelegramUserId,
  createStarsOrderAndInvoice,
  decodeInvoicePayload,
  defaultNowSeconds,
  generateClaimToken,
  resolveCatalogItem,
} from './stars_orders.js';
import { gbStarsOrders } from './stars_orders_schema.js';

export const DEFAULT_PRE_CHECKOUT_DEADLINE_MS = 8000;
const OPEN_PRECHECKOUT_STATUSES = ['created', 'invoice_issued'];

/**
 * Optional same-isolate convenience for demos/tests only.
 * Telegram Serverless isolates do not share module globals across invocations —
 * production RPC handlers must pass an app-owned catalog on every call:
 * `handleCheckoutEndpoint(input, ctx, { catalog })`.
 * Prefer a direct import of the app catalog over `configureStarsCheckout`.
 * @type {ReadonlyMap<string, import('./stars_orders.js').StarsCatalogItem> | null}
 */
let configuredCatalog = null;

/**
 * Register a server-side Stars catalog for the optional module-global checkout path.
 * Pure in-memory assignment with no I/O. Not durable across isolates — pass `catalog`
 * explicitly to `handleCheckoutEndpoint` / `handlePreCheckoutQuery` in production.
 *
 * @param {ReadonlyMap<string, import('./stars_orders.js').StarsCatalogItem>} catalog
 * @returns {void}
 */
export function configureStarsCheckout({ catalog }) {
  if (!(catalog instanceof Map)) {
    throw new StarsOrderError('INVALID_CATALOG', 'configureStarsCheckout requires a catalog from defineStarsCatalog');
  }
  configuredCatalog = catalog;
}

/**
 * @returns {ReadonlyMap<string, import('./stars_orders.js').StarsCatalogItem> | null}
 */
export function getConfiguredStarsCatalog() {
  return configuredCatalog;
}

/**
 * Handle a Telegram `pre_checkout_query` update.
 * Enforces the server catalog price, `XTR` currency, scoped Telegram user, and a strict
 * deadline budget (default 8000 ms inside Telegram's 10-second `BOT_PRECHECKOUT_TIMEOUT` limit).
 * Claims an immutable `preCheckoutQueryId` so a distinct query cannot approve the same
 * one-time order (double-charge guard). Same-query replays are allowed; if answer outcome
 * is unknown, create a fresh order only after receipt reconciliation — never a new query ID.
 * A post-claim budget release restores the open status only when this worker's claim token
 * still matches and `preCheckoutAnswerIntent` is null (approval was never committed by this
 * worker or a peer). Otherwise the claim stays and the query is left unanswered (fail closed).
 * Legacy `pre_checked` rows with a null claim token are never released.
 * Never grants entitlements or marks an order settled. There is no sleep in this handler.
 *
 * @param {Object} preCheckoutQuery - Telegram `PreCheckoutQuery` update object.
 * @param {Object} options
 * @param {ReadonlyMap<string, import('./stars_orders.js').StarsCatalogItem>} options.catalog
 * @param {number} [options.deadlineMs=8000]
 * @param {number} [options.startedAtMs]
 * @param {() => number} [options.nowMs]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 * @param {typeof sdkApi} [options.api]
 * @returns {Promise<{
 *   ok: boolean,
 *   answered: boolean,
 *   reason: string,
 *   orderId: string | null,
 *   telegramUserId: number | null,
 *   error?: string
 * }>}
 */
export async function handlePreCheckoutQuery(
  preCheckoutQuery,
  {
    catalog,
    deadlineMs = DEFAULT_PRE_CHECKOUT_DEADLINE_MS,
    startedAtMs,
    nowMs = () => Date.now(),
    now = defaultNowSeconds,
    db = sdkDb,
    api = sdkApi,
  } = {},
) {
  const start = typeof startedAtMs === 'number' ? startedAtMs : nowMs();
  const queryId = preCheckoutQuery?.id;
  if (typeof queryId !== 'string' || queryId.length === 0) {
    throw new StarsOrderError('INVALID_PRE_CHECKOUT_QUERY', 'pre_checkout_query.id is required');
  }

  const fromUserId = Number.isSafeInteger(preCheckoutQuery?.from?.id) ? preCheckoutQuery.from.id : null;

  function unanswered(reason, orderId = null) {
    return { ok: false, answered: false, reason, orderId, telegramUserId: fromUserId };
  }

  async function reject(reason, errorMessage, orderId = null) {
    try {
      await api.answerPreCheckoutQuery({
        pre_checkout_query_id: queryId,
        ok: false,
        error_message: errorMessage,
      });
      return { ok: false, answered: true, reason, orderId, telegramUserId: fromUserId };
    } catch (err) {
      return {
        ok: false,
        answered: false,
        reason: `${reason}_and_answer_failed`,
        orderId,
        telegramUserId: fromUserId,
        error: err?.message || String(err),
      };
    }
  }

  async function loadOrder(orderId) {
    const row = await db
      .select()
      .from(gbStarsOrders)
      .where(and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.telegramUserId, fromUserId)))
      .get();
    return row ?? null;
  }

  function approvalMayBeInFlight(snap) {
    if (!snap || snap.preCheckoutQueryId !== queryId) return false;
    if (snap.preCheckoutAnswerIntent === 'approve') return true;
    if (snap.status === 'pre_checked') return true;
    return typeof snap.preCheckoutClaimToken === 'string' && snap.preCheckoutClaimToken.length > 0;
  }

  async function noteRejectFence(orderId) {
    const updated = await db
      .update(gbStarsOrders)
      .set({ preCheckoutAnswerIntent: 'reject', updatedAt: now() })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          inArray(gbStarsOrders.status, OPEN_PRECHECKOUT_STATUSES),
          isNull(gbStarsOrders.preCheckoutClaimToken),
          isNull(gbStarsOrders.preCheckoutAnswerIntent),
          or(isNull(gbStarsOrders.preCheckoutQueryId), eq(gbStarsOrders.preCheckoutQueryId, queryId)),
        ),
      )
      .returning()
      .run();
    return Boolean(updated?.length);
  }

  async function clearRejectFence(orderId) {
    await db
      .update(gbStarsOrders)
      .set({ preCheckoutAnswerIntent: null, updatedAt: now() })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          inArray(gbStarsOrders.status, OPEN_PRECHECKOUT_STATUSES),
          isNull(gbStarsOrders.preCheckoutClaimToken),
          eq(gbStarsOrders.preCheckoutAnswerIntent, 'reject'),
        ),
      )
      .run();
  }

  async function rejectAndClearFence(orderId) {
    const result = await reject('pre_checkout_deadline_exceeded', 'Checkout confirmation timed out. Please try again.', orderId);
    try {
      await clearRejectFence(orderId);
    } catch {
      // Leave the order fenced if the storage result is unknown.
    }
    return result;
  }

  /**
   * Pre-claim timeout. Answers `ok: false` only when no claim token and no approve
   * intent are stored. A reject fence blocks a peer from claiming until this answer
   * finishes. If a peer already committed to approval, leave the row alone and do
   * not answer (fail closed).
   */
  async function handleBudgetExceeded(knownOrder) {
    let snap = knownOrder ?? null;
    let knownId = snap?.orderId ?? null;
    if (!snap && fromUserId) {
      const decoded = decodeInvoicePayload(preCheckoutQuery?.invoice_payload);
      if (decoded.valid) {
        knownId = decoded.orderId;
        try {
          snap = await loadOrder(decoded.orderId);
        } catch {
          return reject('pre_checkout_deadline_exceeded', 'Checkout confirmation timed out. Please try again.', knownId);
        }
      }
    }
    if (snap && approvalMayBeInFlight(snap)) {
      return unanswered('pre_checkout_deadline_fail_closed', snap.orderId);
    }
    if (snap && OPEN_PRECHECKOUT_STATUSES.includes(snap.status)) {
      try {
        const fenced = await noteRejectFence(snap.orderId);
        if (!fenced) {
          const again = await loadOrder(snap.orderId);
          if (again && (approvalMayBeInFlight(again) || again.preCheckoutAnswerIntent === 'approve')) {
            return unanswered('pre_checkout_deadline_fail_closed', snap.orderId);
          }
          if (again?.preCheckoutAnswerIntent === 'reject') {
            return unanswered('pre_checkout_reject_fenced', snap.orderId);
          }
        } else {
          return rejectAndClearFence(snap.orderId);
        }
      } catch {
        return unanswered('pre_checkout_deadline_fail_closed', snap.orderId);
      }
    }
    return reject(
      'pre_checkout_deadline_exceeded',
      'Checkout confirmation timed out. Please try again.',
      knownId,
    );
  }

  async function answerApproved(orderId) {
    if (nowMs() - start > deadlineMs) {
      return unanswered('pre_checkout_deadline_fail_closed', orderId);
    }
    try {
      await api.answerPreCheckoutQuery({
        pre_checkout_query_id: queryId,
        ok: true,
      });
      return { ok: true, answered: true, reason: 'approved', orderId, telegramUserId: fromUserId };
    } catch (err) {
      // Intent stays `approve` and the query ID stays claimed. Do not release.
      return {
        ok: false,
        answered: false,
        reason: 'answer_pre_checkout_failed',
        orderId,
        telegramUserId: fromUserId,
        error: err?.message || String(err),
      };
    }
  }

  /**
   * Commit to approval before calling Telegram. `claimToken` null is a same-query
   * replay: it may set the intent, but it cannot release another worker's claim.
   * @param {string | null} claimToken
   * @param {string} orderId
   */
  async function markApproval(claimToken, orderId) {
    const conds = [
      eq(gbStarsOrders.orderId, orderId),
      eq(gbStarsOrders.telegramUserId, fromUserId),
      eq(gbStarsOrders.status, 'pre_checked'),
      eq(gbStarsOrders.preCheckoutQueryId, queryId),
      isNull(gbStarsOrders.preCheckoutAnswerIntent),
    ];
    if (claimToken) conds.push(eq(gbStarsOrders.preCheckoutClaimToken, claimToken));
    const updated = await db
      .update(gbStarsOrders)
      .set({ preCheckoutAnswerIntent: 'approve', updatedAt: now() })
      .where(and(...conds))
      .returning()
      .run();
    if (updated?.length) return updated[0];
    const row = await loadOrder(orderId);
    if (
      row &&
      row.status === 'pre_checked' &&
      row.preCheckoutQueryId === queryId &&
      row.preCheckoutAnswerIntent === 'approve' &&
      (!claimToken || row.preCheckoutClaimToken === claimToken)
    ) {
      return row;
    }
    return null;
  }

  /**
   * Restore the open status only if this token still owns the row and nobody has
   * committed to `ok: true`. A failed release is fail-closed: the claim stays.
   * @param {string} claimToken
   * @param {string} orderId
   * @param {'created' | 'invoice_issued'} restoreStatus
   */
  async function releaseUntouchedClaim(claimToken, orderId, restoreStatus) {
    const updated = await db
      .update(gbStarsOrders)
      .set({
        status: restoreStatus,
        preCheckoutQueryId: null,
        preCheckoutClaimToken: null,
        preCheckoutAnswerIntent: 'reject',
        updatedAt: now(),
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          eq(gbStarsOrders.status, 'pre_checked'),
          eq(gbStarsOrders.preCheckoutQueryId, queryId),
          eq(gbStarsOrders.preCheckoutClaimToken, claimToken),
          isNull(gbStarsOrders.preCheckoutAnswerIntent),
        ),
      )
      .returning()
      .run();
    return Boolean(updated?.length);
  }

  if (nowMs() - start > deadlineMs) {
    return handleBudgetExceeded(null);
  }

  if (!fromUserId || fromUserId <= 0) {
    return reject('missing_user', 'Unable to verify Telegram account.');
  }

  if (preCheckoutQuery.currency !== STARS_CURRENCY) {
    return reject('invalid_currency', 'Only Telegram Stars (XTR) payments are accepted.');
  }

  const decoded = decodeInvoicePayload(preCheckoutQuery.invoice_payload);
  if (!decoded.valid) {
    return reject(`invalid_payload:${decoded.reason}`, 'Invalid invoice reference.', null);
  }

  const { orderId } = decoded;
  let order;
  try {
    order = await db
      .select()
      .from(gbStarsOrders)
      .where(and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.telegramUserId, fromUserId)))
      .get();
  } catch (err) {
    return reject('order_lookup_failed', 'Temporary checkout storage error. Please try again.', orderId);
  }

  if (nowMs() - start > deadlineMs) {
    return handleBudgetExceeded(order);
  }

  if (!order) {
    return reject('order_not_found_or_user_mismatch', 'Order could not be matched to your account.', orderId);
  }

  if (order.currency !== STARS_CURRENCY || preCheckoutQuery.total_amount !== order.expectedAmountStars) {
    return reject('amount_or_currency_mismatch', 'Invoice price does not match server order.', orderId);
  }

  if (catalog instanceof Map) {
    let item;
    try {
      item = resolveCatalogItem(catalog, order.sku);
    } catch {
      return reject('sku_unavailable', 'This item is no longer available.', orderId);
    }
    if (item.currency !== order.currency) {
      return reject('catalog_price_changed', 'Item price changed. Please start a new checkout.', orderId);
    }
    // Stored order amount stays authoritative after issuance. A later catalog
    // edit must not block payment of the invoice already created at that price.
  }

  if (order.status === 'settled' || order.status === 'refunded' || order.status === 'cancelled') {
    return reject(`ineligible_order_status:${order.status}`, 'This order is no longer open for payment.', orderId);
  }

  // Distinct query ID while another is already claimed locks the order against double charge.
  if (
    typeof order.preCheckoutQueryId === 'string' &&
    order.preCheckoutQueryId.length > 0 &&
    order.preCheckoutQueryId !== queryId
  ) {
    return reject(
      'pre_checkout_query_locked',
      'This order already has a pending checkout confirmation. Start a new order after reconciling any receipt.',
      orderId,
    );
  }

  if (!OPEN_PRECHECKOUT_STATUSES.includes(order.status) && order.status !== 'pre_checked') {
    return reject(`ineligible_order_status:${order.status}`, 'This order is no longer open for payment.', orderId);
  }

  const restoreStatus = order.invoiceUrl ? 'invoice_issued' : 'created';
  // Order claims fence the period before a successful payment creates a
  // subscription row. Pending settlement keeps that fence through delivery.
  const canStartSubscription = order.kind !== 'subscription' ? undefined : sql`
    NOT EXISTS (
      SELECT 1 FROM gb_stars_orders AS other
      WHERE other.telegram_user_id = ${fromUserId} AND other.sku = ${order.sku}
        AND other.kind = 'subscription' AND other.order_id <> ${orderId}
        AND (other.status = 'pre_checked' OR (other.status = 'settled' AND EXISTS (
          SELECT 1 FROM gb_stars_ledger
          WHERE event_key = 'settlement:' || other.telegram_payment_charge_id AND grant_state = 'pending'
        )))
    ) AND NOT EXISTS (
      SELECT 1 FROM gb_stars_subscriptions
      WHERE subscription_key = ${`${fromUserId}:${order.sku}`}
        AND order_id <> ${orderId} AND status <> 'revoked' AND current_period_end > ${now()}
    )
  `;

  async function finishReplayOrLostClaim() {
    const refreshed = await loadOrder(orderId);
    if (!refreshed) {
      return reject('order_state_raced', 'Order status changed during checkout. Please try again.', orderId);
    }
    if (refreshed.preCheckoutAnswerIntent === 'reject') {
      return unanswered('pre_checkout_reject_fenced', orderId);
    }
    if (refreshed.preCheckoutQueryId && refreshed.preCheckoutQueryId !== queryId) {
      return reject(
        'pre_checkout_query_locked',
        'This order already has a pending checkout confirmation. Start a new order after reconciling any receipt.',
        orderId,
      );
    }
    if (refreshed.status === 'settled' || refreshed.status === 'refunded' || refreshed.status === 'cancelled') {
      return reject(
        `ineligible_order_status:${refreshed.status}`,
        'This order is no longer open for payment.',
        orderId,
      );
    }
    if (refreshed.status === 'pre_checked' && refreshed.preCheckoutQueryId === queryId) {
      if (nowMs() - start > deadlineMs) {
        // This call does not hold an untouched claim. Do not release and do not answer false.
        return unanswered('pre_checkout_deadline_fail_closed', orderId);
      }
      const marked = await markApproval(null, orderId);
      if (!marked) {
        return reject('order_state_raced', 'Order status changed during checkout. Please try again.', orderId);
      }
      return answerApproved(orderId);
    }
    if (canStartSubscription && OPEN_PRECHECKOUT_STATUSES.includes(refreshed.status)) {
      return reject('subscription_checkout_blocked', 'A subscription for this item is active or has a pending checkout.', orderId);
    }
    return reject('order_state_raced', 'Order status changed during checkout. Please try again.', orderId);
  }

  let claimed = null;
  try {
    const claimToken = generateClaimToken(nowMs());
    const updated = await db
      .update(gbStarsOrders)
      .set({
        status: 'pre_checked',
        preCheckoutQueryId: queryId,
        preCheckoutClaimToken: claimToken,
        updatedAt: now(),
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          inArray(gbStarsOrders.status, OPEN_PRECHECKOUT_STATUSES),
          or(isNull(gbStarsOrders.preCheckoutQueryId), eq(gbStarsOrders.preCheckoutQueryId, queryId)),
          isNull(gbStarsOrders.preCheckoutClaimToken),
          isNull(gbStarsOrders.preCheckoutAnswerIntent),
          ...(canStartSubscription ? [canStartSubscription] : []),
        ),
      )
      .returning()
      .run();
    claimed = updated?.[0] ? claimToken : null;
  } catch {
    return reject('pre_check_write_failed', 'Temporary checkout error. Please try again.', orderId);
  }

  if (!claimed) {
    try {
      return await finishReplayOrLostClaim();
    } catch {
      return reject('pre_check_write_failed', 'Temporary checkout error. Please try again.', orderId);
    }
  }

  if (nowMs() - start > deadlineMs) {
    try {
      const released = await releaseUntouchedClaim(claimed, orderId, restoreStatus);
      if (released) {
        return rejectAndClearFence(orderId);
      }
    } catch {
      return unanswered('pre_checkout_deadline_fail_closed', orderId);
    }
    return unanswered('pre_checkout_deadline_fail_closed', orderId);
  }

  try {
    const marked = await markApproval(claimed, orderId);
    if (!marked) return unanswered('pre_checkout_approval_unproven', orderId);
  } catch {
    return unanswered('pre_checkout_approval_unproven', orderId);
  }

  return answerApproved(orderId);
}

/**
 * Mini App RPC endpoint handler for creating a server-priced Stars checkout invoice.
 * Derives `telegramUserId` strictly from platform-verified `ctx.initData.user.id` and
 * ignores any client-supplied price, currency, or user ID fields.
 *
 * Always pass an app-owned `catalog` on every invocation. `configureStarsCheckout` is a
 * same-isolate convenience only and is not ready without that explicit initialize.
 *
 * @param {Object} input
 * @param {string} input.sku
 * @param {string} [input.idempotencyKey]
 * @param {Object} ctx
 * @param {Object} [options]
 * @param {ReadonlyMap<string, import('./stars_orders.js').StarsCatalogItem>} [options.catalog]
 * @param {() => number} [options.now]
 * @param {typeof sdkDb} [options.db]
 * @param {typeof sdkApi} [options.api]
 * @returns {Promise<{
 *   orderId: string,
 *   sku: string,
 *   currency: 'XTR',
 *   expectedAmountStars: number,
 *   invoiceUrl: string | null,
 *   status: string,
 *   settled: false,
 *   reused: boolean,
 *   issuance: 'issued' | 'in_progress' | 'unknown' | 'terminal',
 *   payable: boolean
 * }>}
 */
export async function handleCheckoutEndpoint(
  input,
  ctx,
  { catalog = configuredCatalog, now = defaultNowSeconds, db = sdkDb, api = sdkApi } = {},
) {
  const verifiedUserId = ctx?.initData?.user?.id;
  if (!Number.isSafeInteger(verifiedUserId) || verifiedUserId <= 0) {
    throw new StarsOrderError('UNAUTHORIZED', 'Verified ctx.initData.user.id is required');
  }
  assertTelegramUserId(verifiedUserId);

  if (!catalog) {
    throw new StarsOrderError(
      'CATALOG_NOT_CONFIGURED',
      'Pass an app-owned catalog to handleCheckoutEndpoint(input, ctx, { catalog }) on every RPC invocation (configureStarsCheckout is same-isolate only)',
    );
  }

  const sku = typeof input?.sku === 'string' ? input.sku : '';
  const idempotencyKey = typeof input?.idempotencyKey === 'string' ? input.idempotencyKey : undefined;

  const { order, invoiceUrl, reused, issuance, payable } = await createStarsOrderAndInvoice({
    telegramUserId: verifiedUserId,
    sku,
    catalog,
    mode: 'link',
    idempotencyKey,
    now,
    db,
    api,
  });

  return {
    orderId: order.orderId,
    sku: order.sku,
    currency: STARS_CURRENCY,
    expectedAmountStars: order.expectedAmountStars,
    invoiceUrl: payable ? invoiceUrl : null,
    status: order.status,
    settled: false,
    reused,
    issuance,
    payable,
  };
}
