import { catalog, fulfill, replyToPaySupport } from '../lib/live_stars.js';
import { ALLOWED_TEST_USER_IDS, isAllowlistedTestUser } from '../lib/gramblocks/live_allowlist.js';
import { decodeInvoicePayload, getOrderForUser } from '../lib/gramblocks/stars_orders.js';
import { handleSuccessfulPayment } from '../lib/gramblocks/stars_settlement.js';
import { handleRefundedPayment } from '../lib/gramblocks/stars_refunds.js';

export default async function messageHandler(message) {
  const payment = message?.successful_payment ?? message?.refunded_payment;
  if (!payment) {
    if (isAllowlistedTestUser(message?.from?.id)) return replyToPaySupport(message);
    return;
  }
  const decoded = decodeInvoicePayload(payment.invoice_payload);
  if (!decoded.valid) return;
  if (message.successful_payment) {
    if (!isAllowlistedTestUser(message.from?.id)) return;
    const order = await getOrderForUser({ orderId: decoded.orderId, telegramUserId: message.from.id });
    if (order && catalog.has(order.sku)) return handleSuccessfulPayment(message, { onSettle: fulfill });
    return;
  }
  // The refund service message sender is not necessarily the payer.
  for (const telegramUserId of ALLOWED_TEST_USER_IDS) {
    const order = await getOrderForUser({ orderId: decoded.orderId, telegramUserId });
    if (order && catalog.has(order.sku)) return handleRefundedPayment(message);
  }
}
