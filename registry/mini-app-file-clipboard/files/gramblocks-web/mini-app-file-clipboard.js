function https(url) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new TypeError('Expected a credential-free HTTPS URL')
  return parsed.href
}

/** Ask Telegram to download an HTTPS resource. Resolves true only if accepted. */
export async function downloadMiniAppFile(webApp, { url, fileName }) {
  const link = https(url)
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 128 || /[\\/\u0000-\u001f]/.test(fileName)) {
    throw new TypeError('Expected a simple filename')
  }
  if (typeof webApp?.downloadFile !== 'function' || webApp.isVersionAtLeast?.('8.0') === false) return false
  return new Promise(resolve => webApp.downloadFile({ url: link, file_name: fileName }, accepted => resolve(accepted === true)))
}

/** Read the clipboard in response to a user gesture. It may be unavailable or denied. */
export async function readMiniAppClipboard(webApp, { timeoutMs = 2500 } = {}) {
  if (typeof webApp?.readTextFromClipboard !== 'function' || webApp.isVersionAtLeast?.('6.4') === false) return null
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid clipboard timeout')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    try {
      webApp.readTextFromClipboard(text => {
        clearTimeout(timer)
        resolve(typeof text === 'string' ? text : null)
      })
    } catch (error) {
      clearTimeout(timer)
      reject(error)
    }
  })
}

/** Open an HTTPS link via Telegram. False indicates that the caller should show a normal link. */
export function openMiniAppLink(webApp, url) {
  const link = https(url)
  if (typeof webApp?.openLink !== 'function') return false
  webApp.openLink(link)
  return true
}
