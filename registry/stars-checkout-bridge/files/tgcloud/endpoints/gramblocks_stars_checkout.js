import { handleCheckoutEndpoint } from '../lib/gramblocks/stars_checkout.js';

/**
 * Telegram Serverless Mini App endpoint: `gramblocks_stars_checkout`.
 * Creates a server-priced Stars invoice for `ctx.initData.user.id`.
 * Never grants entitlements and always returns `settled: false`.
 *
 * Production wiring must pass an app-owned catalog on every invocation — do not rely on
 * module-global `configureStarsCheckout` across isolates. Replace this file with:
 *
 * ```js
 * import { handleCheckoutEndpoint } from '../lib/gramblocks/stars_checkout.js';
 * import { catalog } from '../lib/my_stars_catalog.js';
 * export default (input, ctx) => handleCheckoutEndpoint(input, ctx, { catalog });
 * ```
 *
 * The default export below only works after same-isolate `configureStarsCheckout({ catalog })`
 * (tests/demos). Without that initialize it throws `CATALOG_NOT_CONFIGURED`.
 *
 * @param {{ sku: string, idempotencyKey?: string }} input
 * @param {{ initData?: { user?: { id: number } } }} ctx
 */
export default async function gramblocksStarsCheckout(input, ctx) {
  return handleCheckoutEndpoint(input, ctx);
}
