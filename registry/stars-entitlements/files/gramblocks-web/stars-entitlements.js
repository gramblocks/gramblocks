/**
 * Browser helper for reading server-settled Stars entitlements in a Telegram Mini App.
 * Used after `startStarsCheckout` completes with `awaitingSettlement: true`.
 */

/**
 * Fetch the authenticated user's entitlements from the serverless backend.
 *
 * @param {Object} [options]
 * @param {string} [options.endpoint='gramblocks_stars_entitlements']
 * @param {any} [options.webApp]
 * @returns {Promise<{ telegramUserId: number, entitlements: Array<Record<string, any>>, checkedAt: number }>}
 */
export function fetchEntitlements({
  endpoint = 'gramblocks_stars_entitlements',
  webApp = globalThis.Telegram?.WebApp,
} = {}) {
  return new Promise((resolve, reject) => {
    if (!webApp?.Serverless?.call) {
      reject(new Error('Telegram.WebApp.Serverless.call is unavailable'));
      return;
    }
    webApp.Serverless.call(endpoint, {}, (err, result) => {
      if (err) reject(err instanceof Error ? err : new Error(err?.message || String(err)));
      else resolve(result);
    });
  });
}

/**
 * Poll server entitlements until `entitlementId` becomes active or attempts/timeout exhaust.
 *
 * @param {Object} params
 * @param {string} params.entitlementId
 * @param {string} [params.endpoint='gramblocks_stars_entitlements']
 * @param {any} [params.webApp]
 * @param {() => Promise<{ entitlements: Array<Record<string, any>> }>} [params.fetcher]
 * @param {number} [params.intervalMs=1000]
 * @param {number} [params.maxAttempts=10]
 * @param {(ms: number) => Promise<void>} [params.sleep]
 * @returns {Promise<{ settled: boolean, entitlement: Record<string, any> | null, attempts: number }>}
 */
export async function waitForEntitlement({
  entitlementId,
  endpoint = 'gramblocks_stars_entitlements',
  webApp = globalThis.Telegram?.WebApp,
  fetcher,
  intervalMs = 1000,
  maxAttempts = 10,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const runFetch = fetcher ?? (() => fetchEntitlements({ endpoint, webApp }));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await runFetch();
    const match = (res?.entitlements ?? []).find(
      (item) => item.entitlementId === entitlementId && item.isActive === true,
    );
    if (match) {
      return { settled: true, entitlement: match, attempts: attempt };
    }
    if (attempt < maxAttempts) {
      await sleep(intervalMs);
    }
  }
  return { settled: false, entitlement: null, attempts: maxAttempts };
}
