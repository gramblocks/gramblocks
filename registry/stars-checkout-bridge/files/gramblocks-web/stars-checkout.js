/**
 * Browser helper for Telegram Mini App Stars checkout via `Telegram.WebApp.Serverless.call`
 * and `Telegram.WebApp.openInvoice`.
 *
 * IMPORTANT: `openInvoice` reporting `'paid'` is ONLY a client-side UI hint. It NEVER proves
 * financial finality and NEVER grants server-side entitlements. Poll `stars-entitlements`
 * after `'paid'` or `'pending'` to observe authoritative server settlement.
 */

/**
 * Call a Telegram Serverless endpoint as a Promise.
 * @param {any} webApp
 * @param {string} endpoint
 * @param {Record<string, unknown>} payload
 * @returns {Promise<any>}
 */
function callServerless(webApp, endpoint, payload) {
  return new Promise((resolve, reject) => {
    if (!webApp?.Serverless?.call) {
      reject(new Error('Telegram.WebApp.Serverless.call is unavailable'));
      return;
    }
    webApp.Serverless.call(endpoint, payload, (err, result) => {
      if (err) reject(err instanceof Error ? err : new Error(err?.message || String(err)));
      else resolve(result);
    });
  });
}

/**
 * Open a Telegram Stars invoice sheet and return a non-authoritative UI result.
 * @param {any} webApp
 * @param {string} invoiceUrl
 * @returns {Promise<'paid' | 'cancelled' | 'failed' | 'pending' | string>}
 */
function openInvoiceSheet(webApp, invoiceUrl) {
  return new Promise((resolve, reject) => {
    if (typeof webApp?.openInvoice !== 'function') {
      reject(new Error('Telegram.WebApp.openInvoice is unavailable'));
      return;
    }
    webApp.openInvoice(invoiceUrl, (status) => {
      resolve(status);
    });
  });
}

/**
 * Start a Mini App Stars checkout flow.
 *
 * @param {Object} params
 * @param {string} params.sku - Server catalog SKU identifier.
 * @param {string} [params.idempotencyKey] - Optional client retry key for invoice reuse.
 * @param {string} [params.endpoint='gramblocks_stars_checkout']
 * @param {any} [params.webApp]
 * @returns {Promise<{
 *   uiStatus: string,
 *   orderId: string,
 *   sku: string,
 *   currency: 'XTR',
 *   expectedAmountStars: number,
 *   invoiceUrl: string,
 *   settled: false,
 *   awaitingSettlement: boolean
 * }>}
 */
export async function startStarsCheckout({
  sku,
  idempotencyKey,
  endpoint = 'gramblocks_stars_checkout',
  webApp = globalThis.Telegram?.WebApp,
}) {
  if (typeof sku !== 'string' || sku.length === 0) {
    throw new Error('sku is required');
  }

  const checkout = await callServerless(webApp, endpoint, { sku, idempotencyKey });
  if (!checkout?.orderId) {
    throw new Error('Server checkout endpoint did not return orderId and invoiceUrl');
  }
  if (!checkout.invoiceUrl) {
    if (checkout.issuance === 'in_progress') {
      throw new Error('Invoice issuance is already in progress; retry the same idempotency key');
    }
    if (checkout.issuance === 'unknown') {
      throw new Error('Invoice issuance outcome is unknown; reconcile before retrying payment');
    }
    if (checkout.issuance === 'terminal') {
      throw new Error('This checkout is finished and has no payable invoice');
    }
    throw new Error('Server checkout endpoint did not return orderId and invoiceUrl');
  }

  const uiStatus = await openInvoiceSheet(webApp, checkout.invoiceUrl);
  const awaitingSettlement = uiStatus === 'paid' || uiStatus === 'pending';

  return {
    uiStatus,
    orderId: checkout.orderId,
    sku: checkout.sku,
    currency: checkout.currency,
    expectedAmountStars: checkout.expectedAmountStars,
    invoiceUrl: checkout.invoiceUrl,
    settled: false,
    awaitingSettlement,
  };
}
