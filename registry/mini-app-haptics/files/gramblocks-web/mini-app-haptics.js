/** Use haptics as supplementary feedback. muted is a function evaluated on each action. */
export function createHaptics(webApp, { muted = () => false } = {}) {
  function play(method, value) {
    const haptics = webApp?.HapticFeedback
    if (muted() || webApp?.isVersionAtLeast?.('6.1') === false || typeof haptics?.[method] !== 'function') return false
    try {
      if (value == null) haptics[method]()
      else haptics[method](value)
      return true
    } catch {
      return false
    }
  }
  return {
    impact: (style = 'light') => ['light', 'medium', 'heavy', 'rigid', 'soft'].includes(style) && play('impactOccurred', style),
    notification: type => ['error', 'success', 'warning'].includes(type) && play('notificationOccurred', type),
    selection: () => play('selectionChanged'),
  }
}
