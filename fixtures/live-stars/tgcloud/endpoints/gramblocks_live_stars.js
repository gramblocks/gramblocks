import { EndpointError } from 'sdk';
import authorize from './gramblocks_live_auth.js';
import { catalog, subscriptionSku } from '../lib/live_stars.js';
import { handleCheckoutEndpoint } from '../lib/gramblocks/stars_checkout.js';
import { getEntitlement } from '../lib/gramblocks/stars_entitlements.js';
import { getSubscriptionStatus } from '../lib/gramblocks/stars_subscriptions.js';
import { getUsageAccount } from '../lib/gramblocks/stars_usage.js';

export default async function liveStars(input, ctx) {
  await authorize({}, ctx);
  const telegramUserId = ctx.initData.user.id;
  if (input?.action === 'checkout') {
    if (typeof input.idempotencyKey !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(input.idempotencyKey)) {
      throw new EndpointError('A test attempt key is required', { code: 'BAD_KEY' });
    }
    return handleCheckoutEndpoint(input, ctx, { catalog });
  }
  if (input?.action !== 'check') throw new EndpointError('Choose checkout or check', { code: 'BAD_ACTION' });
  const [unlock, subscription, account] = await Promise.all([
    getEntitlement({ telegramUserId, entitlementId: 'live_access' }),
    getSubscriptionStatus({ telegramUserId, sku: subscriptionSku }),
    getUsageAccount({ telegramUserId }),
  ]);
  return {
    unlock: unlock?.isActive === true,
    subscribed: subscription.isActive === true,
    autoRenew: subscription.autoRenewEnabled === true,
    credits: account.balanceUnits,
  };
}
