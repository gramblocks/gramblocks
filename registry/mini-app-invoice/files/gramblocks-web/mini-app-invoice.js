/**
 * Mini App invoice UX around Telegram.WebApp.openInvoice.
 *
 * Invoice closed statuses (paid | cancelled | failed | pending) are advisory UI
 * signals only. Entitlements must be refreshed from the server — the bot receives
 * successful_payment / Stars updates independently of the client callback.
 */

/** @typedef {'paid' | 'cancelled' | 'failed' | 'pending'} InvoiceStatus */

export const INVOICE_STATUSES = Object.freeze([
  "paid",
  "cancelled",
  "failed",
  "pending",
]);

const STATUS_SET = new Set(INVOICE_STATUSES);

/**
 * @param {unknown} status
 * @returns {status is InvoiceStatus}
 */
export function isInvoiceStatus(status) {
  return typeof status === "string" && STATUS_SET.has(status);
}

/**
 * @param {InvoiceStatus} status
 * @returns {boolean}
 */
export function shouldRefreshEntitlements(status) {
  // paid: client believes payment completed; still verify server-side.
  // pending: payment may complete after the sheet closes.
  return status === "paid" || status === "pending";
}

/**
 * Open an invoice and resolve with the advisory status from openInvoice / invoiceClosed.
 *
 * @param {object} webApp Telegram.WebApp fake or real
 * @param {string} url Invoice deep link from the bot (createInvoiceLink / Stars link)
 * @returns {Promise<{ status: InvoiceStatus, url: string }>}
 */
export function openInvoice(webApp, url) {
  if (!webApp || typeof webApp.openInvoice !== "function") {
    return Promise.reject(new Error("Telegram.WebApp.openInvoice is unavailable"));
  }
  if (typeof url !== "string" || url.length === 0) {
    return Promise.reject(new Error("invoice url is required"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      if (!isInvoiceStatus(status)) {
        reject(new Error(`unexpected invoice status: ${String(status)}`));
        return;
      }
      resolve({ status, url });
    };

    try {
      webApp.openInvoice(url, (status) => finish(status));
    } catch (error) {
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * @typedef {object} InvoiceClient
 * @property {(url: string) => Promise<{ status: InvoiceStatus, url: string, entitlements?: unknown, refreshed: boolean }>} openInvoice
 */

/**
 * Create an invoice client that refreshes entitlements after advisory paid/pending.
 *
 * @param {object} options
 * @param {object} options.webApp
 * @param {() => Promise<unknown> | unknown} options.refreshEntitlements
 *   Server-backed entitlement read (e.g. Serverless.call / callEndpoint). Required.
 * @returns {InvoiceClient}
 */
export function createInvoiceClient(options) {
  const { webApp, refreshEntitlements } = options || {};
  if (!webApp) {
    throw new Error("createInvoiceClient requires options.webApp");
  }
  if (typeof refreshEntitlements !== "function") {
    throw new Error(
      "createInvoiceClient requires options.refreshEntitlements (server entitlement refresh)",
    );
  }

  return {
    async openInvoice(url) {
      const closed = await openInvoice(webApp, url);
      if (!shouldRefreshEntitlements(closed.status)) {
        return { ...closed, refreshed: false };
      }
      const entitlements = await refreshEntitlements();
      return { ...closed, entitlements, refreshed: true };
    },
  };
}
