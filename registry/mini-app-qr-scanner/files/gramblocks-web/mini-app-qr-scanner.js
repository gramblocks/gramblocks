/** Return accepted untrusted text, or null on dismissal, cancellation, or invalid manual input. */
export async function scanMiniAppCode(webApp, { prompt, accept = () => true, manual, signal } = {}) {
  if (prompt != null && (typeof prompt !== 'string' || [...prompt].length > 64)) throw new TypeError('Invalid scanner prompt')
  const valid = text => typeof text === 'string' && text.length > 0 && text.length <= 4096 && accept(text) === true
  async function readManually() {
    const text = typeof manual === 'function' ? await manual() : null
    return !signal?.aborted && valid(text) ? text : null
  }
  if (signal?.aborted) return null
  if (!['tdesktop', 'web', 'weba', 'webk'].includes(webApp?.platform) &&
      webApp?.isVersionAtLeast?.('7.7') !== false && webApp?.onEvent && webApp?.offEvent &&
      webApp?.showScanQrPopup && webApp?.closeScanQrPopup) {
    return new Promise((resolve, reject) => {
      let settled = false
      function finish(value, error) {
        if (settled) return
        settled = true
        webApp.offEvent('scanQrPopupClosed', closed)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value)
      }
      function abort() {
        finish(null)
        try { webApp.closeScanQrPopup() } catch {}
      }
      function closed() { finish(null) }
      webApp.onEvent('scanQrPopupClosed', closed)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        webApp.showScanQrPopup(prompt ? { text: prompt } : {}, text => {
          if (settled) return true
          try {
            if (!valid(text)) return false
            finish(text)
          } catch (error) {
            finish(null, error)
          }
          return true
        })
      } catch {
        finish(null)
      }
    }).then(value => value || signal?.aborted ? value : readManually())
  }
  return readManually()
}
