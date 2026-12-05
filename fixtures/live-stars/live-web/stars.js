import { startStarsCheckout } from './stars-checkout.js';

const webApp = globalThis.Telegram?.WebApp;
const endpoint = 'gramblocks_live_stars';
const output = document.getElementById('status');
const invoices = [...document.querySelectorAll('[data-sku]')];
const attempts = new Map();
let authorized = false;
let busy = false;

function refresh() {
  return new Promise((resolve, reject) => {
    if (typeof webApp?.Serverless?.call !== 'function') {
      reject(new Error('Open the test app from inside Telegram.'));
      return;
    }
    webApp.Serverless.call(endpoint, { action: 'check' }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

async function showServerState(message = '') {
  try {
    const state = await refresh();
    authorized = true;
    output.textContent = [message, `Unlock: ${state.unlock ? 'active' : 'inactive'}`,
      `Subscription: ${state.subscribed ? 'active' : 'inactive'}`,
      `Auto-renew: ${state.autoRenew ? 'on' : 'off'}`, `Credits: ${state.credits}`].filter(Boolean).join('\n');
  } catch (error) {
    authorized = false;
    output.textContent = error?.message ?? 'Unable to verify server state.';
  } finally {
    for (const button of invoices) button.disabled = !authorized || busy;
  }
}

for (const button of invoices) {
  button.addEventListener('click', async () => {
    if (!authorized || busy) return;
    busy = true;
    for (const item of invoices) item.disabled = true;
    const sku = button.dataset.sku;
    let message;
    try {
      if (!attempts.has(sku)) attempts.set(sku, crypto.randomUUID());
      const checkout = await startStarsCheckout({
        webApp,
        sku,
        idempotencyKey: attempts.get(sku),
        endpoint,
      });
      message = `Invoice sheet: ${checkout.uiStatus}. Server state below.`;
    } catch (error) {
      message = error.message;
    } finally {
      busy = false;
      await showServerState(message);
    }
  });
}
document.getElementById('refresh').addEventListener('click', () => showServerState());
webApp?.ready?.();
void showServerState();
