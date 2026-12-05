import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, eq, inArray } from 'sdk/db';
import {
  STARS_CURRENCY,
  StarsOrderError,
  assertTelegramUserId,
  createStarsOrderAndInvoice,
  decodeInvoicePayload,
  defaultNowSeconds,
  resolveCatalogItem,
} from './stars_orders.js';
import { gbStarsOrders } from './stars_orders_schema.js';

export const DEFAULT_PRE_CHECKOUT_DEADLINE_MS = 8000;
const ELIGIBLE_PRECHECKOUT_STATUSES = ['created', 'invoice_issued', 'pre_checked'];

let configuredCatalog = null;

/**
 * Register the server-side Stars catalog used by the `gramblocks_stars_checkout` RPC endpoint.
 * Pure in-memory assignment with no I/O.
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
 * Never grants entitlements or marks an order settled.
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

  if (nowMs() - start > deadlineMs) {
    return reject('pre_checkout_deadline_exceeded', 'Checkout confirmation timed out. Please try again.');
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
    return reject('pre_checkout_deadline_exceeded', 'Checkout confirmation timed out. Please try again.', orderId);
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
    if (item.amountStars !== order.expectedAmountStars || item.currency !== order.currency) {
      return reject('catalog_price_changed', 'Item price changed. Please start a new checkout.', orderId);
    }
  }

  if (!ELIGIBLE_PRECHECKOUT_STATUSES.includes(order.status)) {
    return reject(`ineligible_order_status:${order.status}`, 'This order is no longer open for payment.', orderId);
  }

  try {
    const updated = await db
      .update(gbStarsOrders)
      .set({ status: 'pre_checked', updatedAt: now() })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderId),
          eq(gbStarsOrders.telegramUserId, fromUserId),
          inArray(gbStarsOrders.status, ELIGIBLE_PRECHECKOUT_STATUSES),
        ),
      )
      .returning()
      .run();

    if (!updated || updated.length === 0) {
      return reject('order_state_raced', 'Order status changed during checkout. Please try again.', orderId);
    }
  } catch {
    return reject('pre_check_write_failed', 'Temporary checkout error. Please try again.', orderId);
  }

  if (nowMs() - start > deadlineMs) {
    return reject('pre_checkout_deadline_exceeded', 'Checkout confirmation timed out. Please try again.', orderId);
  }

  try {
    await api.answerPreCheckoutQuery({
      pre_checkout_query_id: queryId,
      ok: true,
    });
    return { ok: true, answered: true, reason: 'approved', orderId, telegramUserId: fromUserId };
  } catch (err) {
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
 * Mini App RPC endpoint handler for creating a server-priced Stars checkout invoice.
 * Derives `telegramUserId` strictly from platform-verified `ctx.initData.user.id` and
 * ignores any client-supplied price, currency, or user ID fields.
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
 *   reused: boolean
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
      'Call configureStarsCheckout({ catalog }) before invoking gramblocks_stars_checkout',
    );
  }

  const sku = typeof input?.sku === 'string' ? input.sku : '';
  const idempotencyKey = typeof input?.idempotencyKey === 'string' ? input.idempotencyKey : undefined;

  const { order, invoiceUrl, reused } = await createStarsOrderAndInvoice({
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
    invoiceUrl,
    status: order.status,
    settled: false,
    reused,
  };
}
