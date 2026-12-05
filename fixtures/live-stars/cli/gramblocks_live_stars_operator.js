import { db, EndpointError } from 'sdk';
import { catalog, fulfill, subscriptionSku } from '../lib/live_stars.js';
import { isAllowlistedTestUser } from '../lib/gramblocks/live_allowlist.js';
import { listOrdersForUser } from '../lib/gramblocks/stars_orders.js';
import { issueStarRefund, recoverAmbiguousStarRefund } from '../lib/gramblocks/stars_refunds.js';
import { reconcilePendingSettlements, reconcileStarTransactions } from '../lib/gramblocks/stars_settlement.js';
import { setSubscriptionAutoRenew } from '../lib/gramblocks/stars_subscriptions.js';
import { consumeUsageUnits } from '../lib/gramblocks/stars_usage.js';

// Temporary tgcloud run target. Keep this file outside deployed endpoints.
export default async function liveStarsOperator(input, ctx) {
  // The Telegram Mini App platform always supplies verified initData.
  if (ctx?.initData) throw new EndpointError('CLI only', { code: 'CLI_ONLY' });
  const { action, telegramUserId, chargeId, requestId } = input ?? {};
  if (!isAllowlistedTestUser(telegramUserId)) throw new Error('Test payer is outside the allowlist');
  const orders = () => listOrdersForUser({ telegramUserId, limit: 20 });
  switch (action) {
    case 'orders':
      return (await orders()).filter((order) => catalog.has(order.sku)).map((order) => ({
        sku: order.sku, status: order.status, chargeId: order.telegramPaymentChargeId,
      }));
    case 'settle':
      return reconcilePendingSettlements({ onSettle: fulfill, limit: 20 });
    case 'audit':
      return reconcileStarTransactions({ limit: 20 });
    case 'refund':
    case 'recover': {
      if (typeof chargeId !== 'string' || chargeId.length === 0) throw new Error('A charge ID is required');
      const charge = await db.get(
        'SELECT sku FROM gb_stars_ledger WHERE event_key = :event_key AND telegram_user_id = :user',
        { ':event_key': `settlement:${chargeId}`, ':user': telegramUserId },
      );
      if (!catalog.has(charge?.sku)) throw new Error('Charge is outside the known test orders');
      const params = { telegramUserId, telegramPaymentChargeId: chargeId };
      return action === 'refund' ? issueStarRefund(params) : recoverAmbiguousStarRefund(params);
    }
    case 'cancel':
    case 'resume':
      return setSubscriptionAutoRenew({ telegramUserId, sku: subscriptionSku, isCanceled: action === 'cancel' });
    case 'consume':
      return consumeUsageUnits({ telegramUserId, units: 1, requestId });
    default:
      throw new Error('Unknown operator action');
  }
}
