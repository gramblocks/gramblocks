import { handleCheckoutEndpoint } from '../lib/gramblocks/stars_checkout.js';

/**
 * Telegram Serverless Mini App endpoint: `gramblocks_stars_checkout`.
 * Creates a server-priced Stars invoice for `ctx.initData.user.id`.
 * Never grants entitlements and always returns `settled: false`.
 *
 * @param {{ sku: string, idempotencyKey?: string }} input
 * @param {{ initData?: { user?: { id: number } } }} ctx
 */
export default async function gramblocksStarsCheckout(input, ctx) {
  return handleCheckoutEndpoint(input, ctx);
}
