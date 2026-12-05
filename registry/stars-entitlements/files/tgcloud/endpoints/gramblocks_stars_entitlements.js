import { handleEntitlementsEndpoint } from '../lib/gramblocks/stars_entitlements.js';

/**
 * Telegram Serverless Mini App endpoint: `gramblocks_stars_entitlements`.
 * Returns server-settled entitlements strictly for `ctx.initData.user.id`.
 *
 * @param {Record<string, unknown>} input
 * @param {{ initData?: { user?: { id: number } } }} ctx
 */
export default async function gramblocksStarsEntitlements(input, ctx) {
  return handleEntitlementsEndpoint(input, ctx);
}
