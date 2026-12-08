/** Ask the device for biometric confirmation without exposing its token to the application. */
export async function checkMiniAppBiometrics(webApp, { reason = 'Confirm to continue', timeoutMs = 5000 } = {}) {
  if (typeof reason !== 'string' || [...reason].length > 128 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('Invalid biometric reason or timeout')
  }
  const manager = webApp?.BiometricManager
  if (!manager?.init || !manager?.requestAccess || !manager?.authenticate || webApp?.isVersionAtLeast?.('7.2') === false) return 'unsupported'
  function call(method, ...args) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve('timeout'), timeoutMs)
      try {
        manager[method](...args, ok => {
          clearTimeout(timer)
          resolve(method === 'init' || ok === true ? 'complete' : 'denied')
        })
      } catch {
        clearTimeout(timer)
        resolve('unavailable')
      }
    })
  }
  if (!manager.isInited) {
    const initialized = await call('init')
    if (initialized !== 'complete') return initialized
  }
  if (!manager.isBiometricAvailable) return 'unsupported'
  if (!manager.isAccessGranted) {
    const access = await call('requestAccess', { reason })
    if (access !== 'complete') return access
    if (!manager.isAccessGranted) return 'denied'
  }
  const confirmed = await call('authenticate', { reason })
  return confirmed === 'complete' ? 'authenticated' : confirmed
}
