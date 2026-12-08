/** Read launch capabilities and optional navigator performance hints. */
export function inspectMiniAppLaunch(webApp, { minimumVersion = '6.0', deviceMemory, hardwareConcurrency } = {}) {
  if (typeof minimumVersion !== 'string' || !/^\d+(\.\d+){1,2}$/.test(minimumVersion)) throw new TypeError('Invalid minimum version')
  const platform = typeof webApp?.platform === 'string' && webApp.platform !== 'unknown' ? webApp.platform : null
  const inTelegram = Boolean(platform || webApp?.initData)
  const version = typeof webApp?.version === 'string' ? webApp.version : null
  const supported = inTelegram && webApp?.isVersionAtLeast?.(minimumVersion) === true
  const constrained = (Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= 2) ||
    (Number.isFinite(hardwareConcurrency) && hardwareConcurrency > 0 && hardwareConcurrency <= 2)
  const hasHint = (deviceMemory > 0 && Number.isFinite(deviceMemory)) || (hardwareConcurrency > 0 && Number.isFinite(hardwareConcurrency))
  return {
    mode: inTelegram ? (supported ? 'telegram' : 'limited') : 'browser',
    platform,
    version,
    performance: constrained ? 'constrained' : hasHint ? 'standard' : 'unknown',
  }
}
