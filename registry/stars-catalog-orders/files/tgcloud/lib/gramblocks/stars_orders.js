import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, desc, eq } from 'sdk/db';
import { gbStarsOrders } from './stars_orders_schema.js';

export { gbStarsOrders };

export const STARS_CURRENCY = 'XTR';
export const STARS_PROVIDER_TOKEN = '';
export const STARS_SUBSCRIPTION_PERIOD_SECONDS = 2592000;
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
  orderSeq = (orderSeq + 1) % 1679616;
  const ts = Math.max(0, Math.floor(nowMs)).toString(36);
  const seq = orderSeq.toString(36).padStart(4, '0');
  const rnd = Math.floor(Math.random() * 1679616)
    .toString(36)
    .padStart(4, '0');
  return `ord_${ts}_${seq}_${rnd}`;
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

/**
 * Create a durable server-priced order and issue a Telegram Stars invoice (`createInvoiceLink` or `sendInvoice`).
 * Price, currency (`XTR`), and `provider_token` (`""`) always originate from the server catalog.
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
 * @returns {Promise<{ order: Record<string, unknown>, invoiceUrl: string | null, reused: boolean }>}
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
    typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      ? `${userId}:${idempotencyKey}`
      : null;

  let orderId = generateOrderId(nowSec * 1000);
  let payload = encodeInvoicePayload(orderId);
  let existingCreatedOrder = null;

  if (normalizedIdempotencyKey) {
    const existing = await db
      .select()
      .from(gbStarsOrders)
      .where(eq(gbStarsOrders.idempotencyKey, normalizedIdempotencyKey))
      .get();

    if (existing) {
      if (existing.telegramUserId !== userId || existing.sku !== item.sku) {
        throw new StarsOrderError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another user or SKU');
      }
      if (existing.status === 'cancelled') {
        throw new StarsOrderError('ORDER_CANCELLED', 'Order for this idempotencyKey was cancelled; use a new key');
      }
      if (mode === 'link' && existing.invoiceUrl) {
        return { order: existing, invoiceUrl: existing.invoiceUrl, reused: true };
      }
      if (mode === 'chat' && existing.status !== 'created') {
        return { order: existing, invoiceUrl: existing.invoiceUrl ?? null, reused: true };
      }
      if (existing.status === 'created') {
        existingCreatedOrder = existing;
        orderId = existing.orderId;
        payload = existing.payload;
      }
    }
  }

  let initialOrderRow = existingCreatedOrder;
  if (!initialOrderRow) {
    const metadataJson = metadata ? JSON.stringify(metadata) : null;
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
        preCheckoutQueryId: null,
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

    if (!inserted || inserted.length === 0) {
      throw new StarsOrderError('ORDER_INSERT_CONFLICT', 'Failed to allocate unique order');
    }
    initialOrderRow = inserted[0];
  }

  const baseInvoiceParams = {
    title: item.title,
    description: item.description,
    payload,
    provider_token: STARS_PROVIDER_TOKEN,
    currency: STARS_CURRENCY,
    prices: [{ label: item.label, amount: item.amountStars }],
    ...(item.subscriptionPeriod ? { subscription_period: item.subscriptionPeriod } : {}),
  };

  let invoiceUrl = null;
  try {
    if (mode === 'link') {
      invoiceUrl = await api.createInvoiceLink(baseInvoiceParams);
      if (typeof invoiceUrl !== 'string' || invoiceUrl.length === 0) {
        throw new StarsOrderError('INVALID_INVOICE_URL', 'Bot API createInvoiceLink returned empty URL');
      }
    } else {
      await api.sendInvoice({
        chat_id: chatId ?? userId,
        ...baseInvoiceParams,
      });
    }
  } catch (err) {
    const failSec = now();
    await db
      .update(gbStarsOrders)
      .set({ status: 'cancelled', updatedAt: failSec })
      .where(and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.status, 'created')))
      .run();
    if (err instanceof StarsOrderError) throw err;
    throw new StarsOrderError('INVOICE_ISSUANCE_FAILED', `Bot API invoice call failed: ${err?.message || err}`);
  }

  const updateSec = now();
  const updated = await db
    .update(gbStarsOrders)
    .set({
      status: 'invoice_issued',
      invoiceUrl,
      updatedAt: updateSec,
    })
    .where(and(eq(gbStarsOrders.orderId, orderId), eq(gbStarsOrders.status, 'created')))
    .returning()
    .run();

  const order = updated[0] ?? {
    ...initialOrderRow,
    status: 'invoice_issued',
    invoiceUrl,
    updatedAt: updateSec,
  };

  return { order, invoiceUrl, reused: false };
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
