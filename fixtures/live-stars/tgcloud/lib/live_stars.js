import { api } from 'sdk';
import { isAllowlistedTestUser } from './gramblocks/live_allowlist.js';
import { defineStarsCatalog, resolveCatalogItem } from './gramblocks/stars_orders.js';
import { grantEntitlement } from './gramblocks/stars_entitlements.js';
import { applySubscriptionPayment } from './gramblocks/stars_subscriptions.js';
import { creditUsageFromSettlement } from './gramblocks/stars_usage.js';

export const subscriptionSku = 'live_subscription';
export const catalog = defineStarsCatalog([
  { sku: 'live_unlock', title: 'Test unlock', description: 'Disposable GramBlocks test', amountStars: 1, entitlementId: 'live_access' },
  { sku: 'live_credits', title: 'Test credits', description: 'Ten test credits', amountStars: 1, kind: 'metered_pack', units: 10 },
  { sku: subscriptionSku, title: 'Test subscription', description: 'Renews every 30 days until canceled', amountStars: 1, kind: 'subscription', entitlementId: 'live_subscription' },
]);

export async function fulfill(payment) {
  if (!isAllowlistedTestUser(payment.telegramUserId)) throw new Error('Test payer is outside the allowlist');
  const item = resolveCatalogItem(catalog, payment.sku);
  if (item.kind === 'subscription') {
    await applySubscriptionPayment(payment, { entitlementId: item.entitlementId });
  } else if (item.kind === 'metered_pack') {
    await creditUsageFromSettlement({
      telegramUserId: payment.telegramUserId,
      sourceChargeId: payment.telegramPaymentChargeId,
      units: item.units,
    });
  } else {
    await grantEntitlement({
      telegramUserId: payment.telegramUserId,
      entitlementId: item.entitlementId,
      sourceChargeId: payment.telegramPaymentChargeId,
      sourceOrderId: payment.orderId,
    });
  }
}

export async function replyToPaySupport(message) {
  const command = message.text?.split(/\s/, 1)[0];
  if (command?.split('@', 1)[0] !== '/paysupport' || message.chat?.type !== 'private') return;
  await api.sendMessage({
    chat_id: message.chat.id,
    text: 'Contact the maintainer who invited you to this disposable test to reconcile a checkout or request a refund.',
  });
}
