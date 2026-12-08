function text(value, min, max) {
  if (typeof value !== 'string' || [...value].length < min || [...value].length > max) throw new RangeError('Invalid dialog text')
  return value
}

/** Create native dialog adapters with optional browser fallbacks. */
export function createDialogPrompts(webApp, fallback = {}) {
  async function open(native, kind, payload) {
    if (webApp?.isVersionAtLeast?.('6.2') !== false && typeof webApp?.[native] === 'function') {
      return new Promise(resolve => webApp[native](payload, resolve))
    }
    if (typeof fallback[kind] !== 'function') throw new Error('Dialog unavailable')
    return fallback[kind](payload)
  }
  return {
    async alert(message) { await open('showAlert', 'alert', text(message, 1, 256)) },
    async confirm(message) { return await open('showConfirm', 'confirm', text(message, 1, 256)) === true },
    async popup({ title, message, buttons }) {
      text(message, 1, 256)
      if (title != null) text(title, 0, 64)
      if (!Array.isArray(buttons) || buttons.length < 1 || buttons.length > 3) throw new RangeError('Expected 1–3 popup buttons')
      const ids = new Set()
      const choices = buttons.map(({ id, type = 'default', text: label }) => {
        if (!['default', 'ok', 'close', 'cancel', 'destructive'].includes(type)) throw new TypeError('Invalid popup button type')
        if (id != null) {
          text(id, 1, 64)
          if (ids.has(id)) throw new TypeError('Duplicate popup button ID')
          ids.add(id)
        }
        const needsLabel = type === 'default' || type === 'destructive'
        return { ...(id != null ? { id } : {}), type, ...(needsLabel ? { text: text(label, 1, 64) } : {}) }
      })
      const result = await open('showPopup', 'popup', { ...(title != null ? { title } : {}), message, buttons: choices })
      return ids.has(result) ? result : null
    },
  }
}
