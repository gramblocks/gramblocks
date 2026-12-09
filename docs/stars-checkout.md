# Compose a Stars checkout

A Mini App requests an invoice by product ID. Your bot owns the catalogue, price, and entitlement decision. This example sells a one-time digital unlock with a server-side entitlement.

```bash
npx --no -- gramblocks add stars-checkout-bridge stars-entitlements stars-refunds
```

## Catalogue and schema

Create `tgcloud/lib/catalog.js` with your own product and price. This catalogue runs inside the bot.

```js
import { defineStarsCatalog } from './gramblocks/stars_orders.js'

export const catalog = defineStarsCatalog([{
  sku: 'pro_unlock',
  title: 'Pro unlock',
  description: 'Unlock Pro features in this app',
  amountStars: 250,
  kind: 'one_time',
  entitlementId: 'pro',
}])
```

Add these named exports to `tgcloud/schema.js`. Push the modules to a dedicated bot, review the deployed schema with `npx tgcloud migrate --dry-run`, and apply the reviewed additive migration before opening checkout. Follow the [live verification runbook](live-verification.md).

```js
export { gbStarsOrders } from './lib/gramblocks/stars_orders_schema.js'
export { gbStarsLedger } from './lib/gramblocks/stars_settlement_schema.js'
export { gbStarsEntitlements } from './lib/gramblocks/stars_entitlements_schema.js'
export { gbStarsRefunds } from './lib/gramblocks/stars_refunds_schema.js'
```

## Checkout and settlement

Create the app-owned endpoint `tgcloud/endpoints/gramblocks_stars_checkout.js`. It imports your catalogue and passes the verified platform context to the checkout block. Send an opaque retry key scoped to the checkout attempt from the browser and reuse it for retries of that attempt.

```js
import { catalog } from '../lib/catalog.js'
import { handleCheckoutEndpoint } from '../lib/gramblocks/stars_checkout.js'

export default (input, ctx) => handleCheckoutEndpoint(input, ctx, { catalog })
```

When upgrading from checkout bridge 0.1.x, replace an old unconfigured endpoint with the wrapper above and remove any calls to `configureStarsCheckout`. The installer preserves the retired path. To transfer it to app ownership while keeping the same RPC name, temporarily move your wrapper outside `tgcloud/`, run `gramblocks update stars-checkout-bridge` to drop the retired lock entry, and restore your wrapper before deploying. If you choose a new endpoint name, pass it as `endpoint` to `startStarsCheckout`.

In `tgcloud/handlers/pre_checkout_query.js`, compose the checkout handler for payloads issued by your GramBlocks catalogue. Respond within Telegram's 10-second deadline. On a failed or ambiguous checkout, reconcile the original order before offering a replacement invoice. [Bot API pre-checkout](https://core.telegram.org/bots/api#answerprecheckoutquery)

```js
import { catalog } from '../lib/catalog.js'
import { handlePreCheckoutQuery } from '../lib/gramblocks/stars_checkout.js'

export default (query) => handlePreCheckoutQuery(query, { catalog })
```

Dispatch payment messages before ordinary commands in your existing `message` handler. Reuse your fulfillment function for pending-settlement reconciliation so duplicates remain safe.

```js
import { catalog } from '../lib/catalog.js'
import { resolveCatalogItem } from '../lib/gramblocks/stars_orders.js'
import { handleSuccessfulPayment } from '../lib/gramblocks/stars_settlement.js'
import { grantEntitlement } from '../lib/gramblocks/stars_entitlements.js'
import { handleRefundedPayment } from '../lib/gramblocks/stars_refunds.js'

async function fulfill(payment) {
  const { entitlementId } = resolveCatalogItem(catalog, payment.sku)
  await grantEntitlement({
    telegramUserId: payment.telegramUserId,
    entitlementId,
    sourceChargeId: payment.telegramPaymentChargeId,
    sourceOrderId: payment.orderId,
  })
}

export default async function messageHandler(message) {
  if (message.successful_payment) {
    return handleSuccessfulPayment(message, { onSettle: fulfill })
  }
  if (message.refunded_payment) return handleRefundedPayment(message)
}
```

In the Mini App, use `startStarsCheckout` from `gramblocks-web/stars-checkout.js`. Refresh the server entitlement after a `paid` or `pending` sheet result. Check the stored entitlement for each protected action on the backend. [Successful payment](https://core.telegram.org/bots/api#successfulpayment) · [Mini App invoice events](https://core.telegram.org/bots/webapps#events-available-for-mini-apps)

Keep the same idempotency key while invoice issuance is in progress. An unknown response leaves a durable issuance claim. Check the order and Telegram's records before creating a replacement. For existing databases, the migration adds nullable issuance and pre-checkout columns to `gb_stars_orders` and a nullable `root_charge_id` to `gb_stars_entitlements`. Existing entitlement reads resolve the canonical charge from the stored order.

## Operations

- Configure a `/paysupport` route and a monitored support contact before taking payments. Use `getStarTransactions` auditing and an operator-triggered `reconcilePendingSettlements` run for incomplete delivery. A `successful_payment` message can be duplicated or arrive after the client closes. [Stars integration guide](https://core.telegram.org/bots/payments-stars) · [Developer terms](https://telegram.org/tos/bot-developers#6-2-digital-goods-and-services)
- Only a trusted operator route should call `issueStarRefund`. Use `recoverAmbiguousStarRefund` when the result is unknown. Recovery uses a verified refund event or a bounded Telegram transaction lookup. Built-in revocation and credit reversal run before the optional callback. Callback and fulfillment work can replay, so make their effects idempotent by charge ID. [Refund API](https://core.telegram.org/bots/api#refundstarpayment)
- Add `stars-subscriptions` for recurring access. Add `stars-channel-access` for Telegram-managed paid channel links. Add `stars-usage-metering` for prepaid credits, where an idempotent usage debit precedes each service request and a later refund records any credits that users already spent. See each block for its wiring and scope. [Subscription API](https://core.telegram.org/bots/api#createinvoicelink) · [Channel subscription links](https://core.telegram.org/bots/api#createchatsubscriptioninvitelink)
- Telegram requires Stars for digital goods and services sold in bots and Mini Apps. TON Connect handles separate blockchain features and wallet sessions under Telegram's platform rules. [Blockchain guidelines](https://core.telegram.org/bots/blockchain-guidelines)
