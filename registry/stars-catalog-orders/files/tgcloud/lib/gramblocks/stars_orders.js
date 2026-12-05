import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, desc, eq, isNull } from 'sdk/db';
import { gbStarsOrders } from './stars_orders_schema.js';

export { gbStarsOrders };

export const STARS_CURRENCY = 'XTR';
export const STARS_PROVIDER_TOKEN = '';
export const STARS_SUBSCRIPTION_PERIOD_SECONDS = 2592000;
/** Telegram Bot API subscription price bounds, in Stars. */
export const SUBSCRIPTION_STARS_MIN = 1;
export const SUBSCRIPTION_STARS_MAX = 10000;
export const MAX_INVOICE_PAYLOAD_BYTES = 128;
export const INVOICE_PAYLOAD_PREFIX = 'gb1:';

let orderSeq = 0;

/**
 * Structured error for Stars catalog, order, and invoice issuance invariants.
 */
export class StarsOrderError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StarsOrderError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Compute UTF-8 byte length without Node-only Buffer dependency.
 * @param {string} value
 * @returns {number}
 */
export function utf8ByteLength(value) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).length;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * @param {number} [nowMs]
 * @returns {number}
 */
export function defaultNowSeconds(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000);
}

/**
 * Generate a compact, sandbox-safe unique order ID (no `crypto` module required).
 * @param {number} [nowMs]
 * @returns {string}
 */
export function generateOrderId(nowMs = Date.now()) {
  return generateToken('ord', nowMs);
}

/**
 * Generate a compare-and-swap claim token (no `crypto` module required).
 * @param {number} [nowMs]
 * @returns {string}
 */
export function generateClaimToken(nowMs = Date.now()) {
  return generateToken('clm', nowMs);
}

/**
 * @param {string} prefix
 * @param {number} nowMs
 * @returns {string}
 */
function generateToken(prefix, nowMs) {
  orderSeq = (orderSeq + 1) % 1679616;
  const ts = Math.max(0, Math.floor(nowMs)).toString(36);
  const seq = orderSeq.toString(36).padStart(4, '0');
  const rnd = Math.floor(Math.random() * 1679616)
    .toString(36)
    .padStart(4, '0');
  return `${prefix}_${ts}_${seq}_${rnd}`;
}

/**
 * Telegram subscription invoices accept 1..10000 Stars.
 * @param {string} sku
 * @param {number} amountStars
 * @returns {void}
 */
export function assertSubscriptionStars(sku, amountStars) {
  if (
    !Number.isSafeInteger(amountStars) ||
    amountStars < SUBSCRIPTION_STARS_MIN ||
    amountStars > SUBSCRIPTION_STARS_MAX
  ) {
    throw new StarsOrderError(
      'INVALID_AMOUNT',
      `SKU ${sku}: Telegram subscription prices must be an integer from 1 to 10000 Stars`,
    );
  }
}

/**
 * Encode an order ID into a Telegram-compliant 1..128 byte invoice payload.
 * @param {string} orderId
 * @returns {string}
 */
export function encodeInvoicePayload(orderId) {
  if (typeof orderId !== 'string' || orderId.length === 0 || /[\s:]/.test(orderId)) {
    throw new StarsOrderError('INVALID_ORDER_ID', 'Order ID must be a non-empty token without spaces or colons');
  }
  const payload = `${INVOICE_PAYLOAD_PREFIX}${orderId}`;
  const byteLen = utf8ByteLength(payload);
  if (byteLen > MAX_INVOICE_PAYLOAD_BYTES) {
    throw new StarsOrderError(
      'PAYLOAD_TOO_LONG',
      `Invoice payload exceeds Telegram ${MAX_INVOICE_PAYLOAD_BYTES}-byte limit (${byteLen} bytes)`,
    );
  }
  return payload;
}

/**
 * Decode a GramBlocks Stars invoice payload (`gb1:<orderId>`).
 * @param {string} payload
 * @returns {{ valid: true, orderId: string } | { valid: false, reason: string }}
 */
export function decodeInvoicePayload(payload) {
  if (typeof payload !== 'string' || payload.length === 0) {
    return { valid: false, reason: 'empty_payload' };
  }
  if (utf8ByteLength(payload) > MAX_INVOICE_PAYLOAD_BYTES) {
    return { valid: false, reason: 'payload_exceeds_limit' };
  }
  if (!payload.startsWith(INVOICE_PAYLOAD_PREFIX)) {
    return { valid: false, reason: 'unrecognized_prefix' };
  }
  const orderId = payload.slice(INVOICE_PAYLOAD_PREFIX.length);
  if (!orderId || /[\s:]/.test(orderId)) {
    return { valid: false, reason: 'malformed_order_id' };
  }
  return { valid: true, orderId };
}

/**
 * @typedef {Object} StarsCatalogItemInput
 * @property {string} sku
 * @property {string} title - 1..32 characters per Telegram Bot API.
 * @property {string} description - 1..255 characters per Telegram Bot API.
 * @property {string} [label] - Price label shown in invoice.
 * @property {number} amountStars - Positive integer amount in Telegram Stars (`XTR`).
 * @property {'XTR'} [currency] - Must be `'XTR'` when specified; digital goods must use Stars.
 * @property {'one_time' | 'subscription' | 'metered_pack'} [kind]
 * @property {number} [subscriptionPeriod] - Must be `2592000` (30 days) for subscriptions.
 * @property {string} [entitlementId]
 * @property {number} [units]
 */

/**
 * @typedef {Object} StarsCatalogItem
 * @property {string} sku
 * @property {string} title
 * @property {string} description
 * @property {string} label
 * @property {number} amountStars
 * @property {'XTR'} currency
 * @property {'one_time' | 'subscription' | 'metered_pack'} kind
 * @property {number | null} subscriptionPeriod
 * @property {string | null} entitlementId
 * @property {number | null} units
 */

/**
 * Define and validate an immutable server-side Telegram Stars catalog.
 * Enforces Stars-only (`XTR`) currency for digital goods and Bot API field constraints.
 *
 * @param {StarsCatalogItemInput[]} items
 * @returns {ReadonlyMap<string, StarsCatalogItem>}
 */
export function defineStarsCatalog(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new StarsOrderError('INVALID_CATALOG', 'Catalog must be a non-empty array of items');
  }

  const catalog = new Map();

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      throw new StarsOrderError('INVALID_CATALOG_ITEM', 'Catalog item must be an object');
    }
    const { sku, title, description } = raw;
    if (typeof sku !== 'string' || sku.length === 0 || sku.length > 64 || /\s/.test(sku)) {
      throw new StarsOrderError('INVALID_SKU', 'SKU must be a non-empty string (<= 64 chars, no whitespace)');
    }
    if (catalog.has(sku)) {
      throw new StarsOrderError('DUPLICATE_SKU', `Duplicate SKU in catalog: ${sku}`);
    }
    if (typeof title !== 'string' || title.length < 1 || title.length > 32) {
      throw new StarsOrderError('INVALID_TITLE', `SKU ${sku}: title must be 1..32 characters`);
    }
    if (typeof description !== 'string' || description.length < 1 || description.length > 255) {
      throw new StarsOrderError('INVALID_DESCRIPTION', `SKU ${sku}: description must be 1..255 characters`);
    }
    if (raw.currency !== undefined && raw.currency !== STARS_CURRENCY) {
      throw new StarsOrderError(
        'UNSUPPORTED_CURRENCY',
        `SKU ${sku}: digital goods must use currency "${STARS_CURRENCY}" (no fiat or TON bypass)`,
      );
    }
    if (!Number.isSafeInteger(raw.amountStars) || raw.amountStars < 1) {
      throw new StarsOrderError('INVALID_AMOUNT', `SKU ${sku}: amountStars must be a positive integer`);
    }

    const kind = raw.kind ?? 'one_time';
    if (kind !== 'one_time' && kind !== 'subscription' && kind !== 'metered_pack') {
      throw new StarsOrderError('INVALID_KIND', `SKU ${sku}: unsupported kind "${String(kind)}"`);
    }

    let subscriptionPeriod = null;
    if (kind === 'subscription') {
      assertSubscriptionStars(sku, raw.amountStars);
      subscriptionPeriod = raw.subscriptionPeriod ?? STARS_SUBSCRIPTION_PERIOD_SECONDS;
      if (subscriptionPeriod !== STARS_SUBSCRIPTION_PERIOD_SECONDS) {
        throw new StarsOrderError(
          'INVALID_SUBSCRIPTION_PERIOD',
          `SKU ${sku}: Telegram Bot API requires subscriptionPeriod === ${STARS_SUBSCRIPTION_PERIOD_SECONDS} (30 days)`,
        );
      }
    } else if (raw.subscriptionPeriod !== undefined && raw.subscriptionPeriod !== null) {
      throw new StarsOrderError(
        'UNEXPECTED_SUBSCRIPTION_PERIOD',
        `SKU ${sku}: subscriptionPeriod is only valid for kind === "subscription"`,
      );
    }

    let units = null;
    if (kind === 'metered_pack') {
      if (!Number.isSafeInteger(raw.units) || raw.units < 1) {
        throw new StarsOrderError('INVALID_UNITS', `SKU ${sku}: metered_pack requires positive integer units`);
      }
      units = raw.units;
    } else if (raw.units !== undefined && raw.units !== null) {
      if (!Number.isSafeInteger(raw.units) || raw.units < 1) {
        throw new StarsOrderError('INVALID_UNITS', `SKU ${sku}: units must be a positive integer when provided`);
      }
      units = raw.units;
    }

    const label = typeof raw.label === 'string' && raw.label.length > 0 ? raw.label : title;

    catalog.set(
      sku,
      Object.freeze({
        sku,
        title,
        description,
        label,
        amountStars: raw.amountStars,
        currency: STARS_CURRENCY,
        kind,
        subscriptionPeriod,
        entitlementId: typeof raw.entitlementId === 'string' && raw.entitlementId.length > 0 ? raw.entitlementId : null,
        units,
      }),
    );
  }

  return catalog;
}

/**
 * Resolve a SKU strictly from the server-side catalog.
 * @param {ReadonlyMap<string, StarsCatalogItem>} catalog
 * @param {string} sku
 * @returns {StarsCatalogItem}
 */
export function resolveCatalogItem(catalog, sku) {
  if (!(catalog instanceof Map)) {
    throw new StarsOrderError('INVALID_CATALOG', 'Expected a catalog created by defineStarsCatalog');
  }
  const item = catalog.get(sku);
  if (!item) {
    throw new StarsOrderError('UNKNOWN_SKU', `Unknown SKU: ${String(sku)}`);
  }
  return item;
}

/**
 * Assert a valid positive Telegram user ID.
 * @param {unknown} telegramUserId
 * @returns {number}
 */
export function assertTelegramUserId(telegramUserId) {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
    throw new StarsOrderError('INVALID_USER_ID', 'telegramUserId must be a positive integer');
  }
  return telegramUserId;
}

const TERMINAL_ORDER_STATUSES = new Set(['settled', 'refunded']);
const MAX_INSERT_ATTEMPTS = 5;

/**
 * @param {Record<string, unknown>} order
 * @returns {Record<string, unknown>}
 */
function withoutPayableLink(order) {
  if (!order || order.invoiceUrl == null) return order;
  return { ...order, invoiceUrl: null };
}

/**
 * @param {Record<string, unknown>} existing
 * @param {number} userId
 * @param {StarsCatalogItem} item
 * @returns {void}
 */
function assertIdempotentIdentity(existing, userId, item) {
  if (existing.telegramUserId !== userId || existing.sku !== item.sku) {
    throw new StarsOrderError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another user or SKU');
  }
}

/**
 * Stored pricing is immutable. Catalog title and description may be used for a
 * not-yet-issued legacy row, but amount, currency, kind, and period come from the row.
 * @param {Record<string, unknown>} order
 * @param {StarsCatalogItem} item
 * @returns {void}
 */
function assertCanIssueStoredOrder(order, item) {
  if (order.kind !== item.kind) {
    throw new StarsOrderError(
      'CATALOG_IDENTITY_MISMATCH',
      'Stored order kind does not match the current catalog SKU; refusing to issue a new invoice',
    );
  }
  if (order.currency !== STARS_CURRENCY) {
    throw new StarsOrderError(
      'UNSUPPORTED_CURRENCY',
      `Stored order currency must be "${STARS_CURRENCY}"`,
    );
  }
  if (!Number.isSafeInteger(order.expectedAmountStars) || order.expectedAmountStars < 1) {
    throw new StarsOrderError('INVALID_AMOUNT', `SKU ${order.sku}: stored amountStars must be a positive integer`);
  }
  if (order.kind === 'subscription') {
    assertSubscriptionStars(String(order.sku), order.expectedAmountStars);
    if (order.subscriptionPeriod !== STARS_SUBSCRIPTION_PERIOD_SECONDS) {
      throw new StarsOrderError(
        'INVALID_SUBSCRIPTION_PERIOD',
        `SKU ${order.sku}: Telegram Bot API requires subscriptionPeriod === ${STARS_SUBSCRIPTION_PERIOD_SECONDS} (30 days)`,
      );
    }
  }
}

/**
 * @param {Record<string, unknown>} order
 * @param {StarsCatalogItem} item
 * @returns {Record<string, unknown>}
 */
function invoiceParamsFromStoredOrder(order, item) {
  return {
    title: item.title,
    description: item.description,
    payload: order.payload,
    provider_token: STARS_PROVIDER_TOKEN,
    currency: order.currency,
    prices: [{ label: item.label, amount: order.expectedAmountStars }],
    ...(order.kind === 'subscription' ? { subscription_period: order.subscriptionPeriod } : {}),
  };
}

/**
 * @param {string | null | undefined} invoiceUrl
 * @returns {boolean}
 */
function hasInvoiceLink(invoiceUrl) {
  return typeof invoiceUrl === 'string' && invoiceUrl.length > 0;
}

/**
 * Classify a stored row without calling Telegram.
 * `null` means the row is an unclaimed `created` order and the caller may CAS-claim issuance.
 * A held `issuanceClaim` is fail-closed `in_progress` (peer in flight, or a crashed issuer).
 *
 * @param {Record<string, unknown>} existing
 * @param {'link' | 'chat'} mode
 * @returns {{ order: Record<string, unknown>, invoiceUrl: string | null, reused: boolean, issuance: string, payable: boolean } | null}
 */
function classifyStoredOrder(existing, mode) {
  if (existing.status === 'cancelled') {
    throw new StarsOrderError('ORDER_CANCELLED', 'Order for this idempotencyKey was cancelled; use a new key');
  }
  if (TERMINAL_ORDER_STATUSES.has(existing.status)) {
    return {
      order: withoutPayableLink(existing),
      invoiceUrl: null,
      reused: true,
      issuance: 'terminal',
      payable: false,
    };
  }
  if (existing.status === 'invoice_issued' || existing.status === 'pre_checked') {
    const link = hasInvoiceLink(existing.invoiceUrl) ? existing.invoiceUrl : null;
    if (mode === 'link' && !link) {
      return {
        order: existing,
        invoiceUrl: null,
        reused: true,
        issuance: 'unknown',
        payable: false,
      };
    }
    return {
      order: existing,
      invoiceUrl: link,
      reused: true,
      issuance: 'issued',
      payable: mode === 'chat' ? true : Boolean(link),
    };
  }
  if (existing.status === 'created' && hasInvoiceLink(existing.invoiceUrl)) {
    return {
      order: existing,
      invoiceUrl: existing.invoiceUrl,
      reused: true,
      issuance: 'issued',
      payable: true,
    };
  }
  if (existing.status === 'created' && existing.issuanceClaim) {
    return {
      order: existing,
      invoiceUrl: null,
      reused: false,
      issuance: 'in_progress',
      payable: false,
    };
  }
  if (existing.status === 'created') return null;
  return {
    order: withoutPayableLink(existing),
    invoiceUrl: null,
    reused: true,
    issuance: 'unknown',
    payable: false,
  };
}

/**
 * @param {typeof sdkDb} db
 * @param {string} idempotencyKey
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function selectByIdempotency(db, idempotencyKey) {
  const row = await db
    .select()
    .from(gbStarsOrders)
    .where(eq(gbStarsOrders.idempotencyKey, idempotencyKey))
    .get();
  return row ?? null;
}

/**
 * @param {typeof sdkDb} db
 * @param {string} orderId
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function selectByOrderId(db, orderId) {
  const row = await db.select().from(gbStarsOrders).where(eq(gbStarsOrders.orderId, orderId)).get();
  return row ?? null;
}

/**
 * @param {typeof sdkDb} db
 * @param {string} orderId
 * @param {string} token
 * @param {number} nowSec
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function takeIssuanceClaim(db, orderId, token, nowSec) {
  const updated = await db
    .update(gbStarsOrders)
    .set({ issuanceClaim: token, updatedAt: nowSec })
    .where(
      and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.status, 'created'), isNull(gbStarsOrders.issuanceClaim)),
    )
    .returning()
    .run();
  return updated?.[0] ?? null;
}

/**
 * @param {typeof sdkDb} db
 * @param {string} orderId
 * @param {string} token
 * @param {number} nowSec
 * @returns {Promise<void>}
 */
async function cancelClaimedIssue(db, orderId, token, nowSec) {
  await db
    .update(gbStarsOrders)
    .set({ status: 'cancelled', updatedAt: nowSec })
    .where(
      and(
        eq(gbStarsOrders.orderId, orderId),
        eq(gbStarsOrders.status, 'created'),
        eq(gbStarsOrders.issuanceClaim, token),
      ),
    )
    .run();
}

/**
 * @param {Object} args
 * @param {typeof sdkDb} args.db
 * @param {number} args.userId
 * @param {StarsCatalogItem} args.item
 * @param {string | null} args.normalizedIdempotencyKey
 * @param {number} args.nowSec
 * @param {Record<string, unknown> | undefined} args.metadata
 * @returns {Promise<{ inserted?: Record<string, unknown>, existing?: Record<string, unknown> }>}
 */
async function insertNewOrder({ db, userId, item, normalizedIdempotencyKey, nowSec, metadata }) {
  const metadataJson = metadata ? JSON.stringify(metadata) : null;
  for (let attempt = 0; attempt < MAX_INSERT_ATTEMPTS; attempt += 1) {
    const orderId = generateOrderId(nowSec * 1000 + attempt);
    const payload = encodeInvoicePayload(orderId);
    try {
      const inserted = await db
        .insert(gbStarsOrders)
        .values({
          orderId,
          telegramUserId: userId,
          sku: item.sku,
          kind: item.kind,
          currency: STARS_CURRENCY,
          expectedAmountStars: item.amountStars,
          subscriptionPeriod: item.subscriptionPeriod,
          status: 'created',
          idempotencyKey: normalizedIdempotencyKey,
          payload,
          invoiceUrl: null,
          issuanceClaim: null,
          preCheckoutQueryId: null,
          preCheckoutClaimToken: null,
          preCheckoutAnswerIntent: null,
          telegramPaymentChargeId: null,
          providerPaymentChargeId: null,
          metadataJson,
          createdAt: nowSec,
          updatedAt: nowSec,
          settledAt: null,
          refundedAt: null,
        })
        .onConflictDoNothing()
        .returning()
        .run();
      if (inserted?.length) return { inserted: inserted[0] };
    } catch (err) {
      if (err instanceof StarsOrderError) throw err;
      if (normalizedIdempotencyKey) {
        const winner = await selectByIdempotency(db, normalizedIdempotencyKey);
        if (winner) return { existing: winner };
      }
      const message = String(err?.message || err);
      if (!/constraint|UNIQUE/i.test(message)) throw err;
    }
    if (normalizedIdempotencyKey) {
      const winner = await selectByIdempotency(db, normalizedIdempotencyKey);
      if (winner) return { existing: winner };
    }
  }
  throw new StarsOrderError('ORDER_INSERT_CONFLICT', 'Failed to allocate unique order');
}

/**
 * @param {Record<string, unknown>} orderRow
 * @param {StarsCatalogItem} item
 * @param {string} token
 * @param {{ mode: 'link' | 'chat', chatId: number | string | undefined, now: () => number, db: typeof sdkDb, api: typeof sdkApi }} ctx
 * @returns {Promise<{ order: Record<string, unknown>, invoiceUrl: string | null, reused: boolean, issuance: string, payable: boolean }>}
 */
async function performExternalIssue(orderRow, item, token, { mode, chatId, now, db, api }) {
  const params = invoiceParamsFromStoredOrder(orderRow, item);
  let invoiceUrl = null;
  try {
    if (mode === 'link') {
      invoiceUrl = await api.createInvoiceLink(params);
      if (typeof invoiceUrl !== 'string' || invoiceUrl.length === 0) {
        throw new StarsOrderError('INVALID_INVOICE_URL', 'Bot API createInvoiceLink returned empty URL');
      }
    } else {
      const message = await api.sendInvoice({
        chat_id: chatId ?? orderRow.telegramUserId,
        ...params,
      });
      if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) {
        throw new StarsOrderError('INVALID_INVOICE_MESSAGE', 'Bot API sendInvoice returned no message ID');
      }
    }
  } catch (err) {
    const code = err?.error_code ?? err?.code;
    if (!Number.isInteger(code) || code < 400 || code >= 500) {
      return { order: orderRow, invoiceUrl: null, reused: false, issuance: 'unknown', payable: false };
    }
    try {
      await cancelClaimedIssue(db, orderRow.orderId, token, now());
    } catch {
      // Leave issuanceClaim held so a retry cannot start a second Bot API call.
    }
    if (err instanceof StarsOrderError) throw err;
    throw new StarsOrderError('INVOICE_ISSUANCE_FAILED', `Bot API invoice call failed: ${err?.message || err}`);
  }

  const updateSec = now();
  try {
    const updated = await db
      .update(gbStarsOrders)
      .set({
        status: 'invoice_issued',
        invoiceUrl,
        updatedAt: updateSec,
      })
      .where(
        and(
          eq(gbStarsOrders.orderId, orderRow.orderId),
          eq(gbStarsOrders.status, 'created'),
          eq(gbStarsOrders.issuanceClaim, token),
        ),
      )
      .returning()
      .run();
    if (updated?.length) {
      return {
        order: updated[0],
        invoiceUrl,
        reused: false,
        issuance: 'issued',
        payable: mode === 'chat' || hasInvoiceLink(invoiceUrl),
      };
    }
    const refreshed = await selectByOrderId(db, orderRow.orderId);
    if (refreshed && TERMINAL_ORDER_STATUSES.has(refreshed.status)) {
      return classifyStoredOrder(refreshed, mode);
    }
    if (
      refreshed &&
      (refreshed.status === 'invoice_issued' || refreshed.status === 'pre_checked') &&
      (mode === 'chat' || hasInvoiceLink(refreshed.invoiceUrl))
    ) {
      const link = hasInvoiceLink(refreshed.invoiceUrl) ? refreshed.invoiceUrl : null;
      return {
        order: refreshed,
        invoiceUrl: link,
        reused: true,
        issuance: 'issued',
        payable: mode === 'chat' ? true : Boolean(link),
      };
    }
    return {
      order: refreshed ?? { ...orderRow, invoiceUrl },
      invoiceUrl,
      reused: false,
      issuance: 'unknown',
      payable: false,
    };
  } catch {
    // The Bot API call already happened. Do not replay it. The claim stays held.
    return {
      order: { ...orderRow, invoiceUrl, status: 'created' },
      invoiceUrl,
      reused: false,
      issuance: 'unknown',
      payable: false,
    };
  }
}

/**
 * @param {Record<string, unknown>} orderRow
 * @param {StarsCatalogItem} item
 * @param {{ mode: 'link' | 'chat', chatId: number | string | undefined, now: () => number, db: typeof sdkDb, api: typeof sdkApi, userId: number }} ctx
 * @returns {Promise<{ order: Record<string, unknown>, invoiceUrl: string | null, reused: boolean, issuance: string, payable: boolean }>}
 */
async function claimAndIssue(orderRow, item, ctx) {
  assertCanIssueStoredOrder(orderRow, item);
  const token = generateClaimToken(ctx.now() * 1000);
  const claimed = await takeIssuanceClaim(ctx.db, orderRow.orderId, token, ctx.now());
  if (!claimed) {
    const refreshed = await selectByOrderId(ctx.db, orderRow.orderId);
    if (refreshed) {
      assertIdempotentIdentity(refreshed, ctx.userId, item);
      const ready = classifyStoredOrder(refreshed, ctx.mode);
      if (ready) return ready;
    }
    return {
      order: refreshed ?? orderRow,
      invoiceUrl: null,
      reused: false,
      issuance: 'in_progress',
      payable: false,
    };
  }
  return performExternalIssue(claimed, item, token, ctx);
}

/**
 * Create a durable server-priced order and issue a Telegram Stars invoice (`createInvoiceLink` or `sendInvoice`).
 * The insert for an idempotency key is winner-only. External issuance runs only after a compare-and-swap
 * on `issuanceClaim`, and it reuses the row's amount, currency, payload, and subscription period.
 * Peers receive `issuance: 'in_progress'` or `'unknown'` and must not call the Bot API again.
 * There is no sleep or poll in this function.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {string} params.sku
 * @param {ReadonlyMap<string, StarsCatalogItem>} params.catalog
 * @param {'link' | 'chat'} [params.mode='link']
 * @param {number | string} [params.chatId] - Target chat for `mode === 'chat'` (defaults to `telegramUserId`).
 * @param {string} [params.idempotencyKey] - Optional caller-scoped idempotency key.
 * @param {Record<string, unknown>} [params.metadata]
 * @param {() => number} [params.now] - Clock returning Unix seconds.
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<{
 *   order: Record<string, unknown>,
 *   invoiceUrl: string | null,
 *   reused: boolean,
 *   issuance: 'issued' | 'in_progress' | 'unknown' | 'terminal',
 *   payable: boolean
 * }>}
 */
export async function createStarsOrderAndInvoice({
  telegramUserId,
  sku,
  catalog,
  mode = 'link',
  chatId,
  idempotencyKey,
  metadata,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const userId = assertTelegramUserId(telegramUserId);
  if (mode !== 'link' && mode !== 'chat') {
    throw new StarsOrderError('INVALID_INVOICE_MODE', `Unsupported invoice mode: ${String(mode)}`);
  }

  const item = resolveCatalogItem(catalog, sku);
  const nowSec = now();
  const normalizedIdempotencyKey =
    typeof idempotencyKey === 'string' && idempotencyKey.length > 0 ? `${userId}:${idempotencyKey}` : null;
  const issueCtx = { mode, chatId, now, db, api, userId };

  if (normalizedIdempotencyKey) {
    const existing = await selectByIdempotency(db, normalizedIdempotencyKey);
    if (existing) {
      assertIdempotentIdentity(existing, userId, item);
      const ready = classifyStoredOrder(existing, mode);
      if (ready) return ready;
      return claimAndIssue(existing, item, issueCtx);
    }
  }

  if (item.kind === 'subscription') {
    assertSubscriptionStars(item.sku, item.amountStars);
  }

  const created = await insertNewOrder({
    db,
    userId,
    item,
    normalizedIdempotencyKey,
    nowSec,
    metadata,
  });
  if (created.existing) {
    assertIdempotentIdentity(created.existing, userId, item);
    const ready = classifyStoredOrder(created.existing, mode);
    if (ready) return ready;
    return claimAndIssue(created.existing, item, issueCtx);
  }
  return claimAndIssue(created.inserted, item, issueCtx);
}

/**
 * Fetch an order strictly scoped to its owning Telegram user.
 *
 * @param {Object} params
 * @param {string} params.orderId
 * @param {number} params.telegramUserId
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function getOrderForUser({ orderId, telegramUserId, db = sdkDb }) {
  const userId = assertTelegramUserId(telegramUserId);
  if (typeof orderId !== 'string' || orderId.length === 0) return null;
  const row = await db
    .select()
    .from(gbStarsOrders)
    .where(and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.telegramUserId, userId)))
    .get();
  return row ?? null;
}

/**
 * List recent Stars orders scoped to a Telegram user.
 *
 * @param {Object} params
 * @param {number} params.telegramUserId
 * @param {number} [params.limit=20]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function listOrdersForUser({ telegramUserId, limit = 20, db = sdkDb }) {
  const userId = assertTelegramUserId(telegramUserId);
  return db
    .select()
    .from(gbStarsOrders)
    .where(eq(gbStarsOrders.telegramUserId, userId))
    .orderBy(desc(gbStarsOrders.createdAt))
    .limit(limit)
    .all();
}
