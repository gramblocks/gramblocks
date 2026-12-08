/** Bind route actions. Telegram MainButton is available from 6.1, SecondaryButton from 7.10. */
export function bindActionBars(webApp, { main, secondary, bottomBarColor, onError = () => {} } = {}) {
  const bindings = []
  let disposed = false
  let busy = false
  const supported = version => webApp?.isVersionAtLeast?.(version) !== false
  const candidates = [
    [supported('6.1') && webApp?.MainButton, main],
    [supported('7.10') && webApp?.SecondaryButton, secondary],
  ]
  for (const [, action] of candidates) {
    if (action && (typeof action.text !== 'string' || !action.text.trim() || typeof action.run !== 'function')) {
      throw new TypeError('Invalid route action')
    }
  }
  for (const [button, action] of candidates) {
    if (!button?.onClick || !button?.offClick || !action) continue
    async function click() {
      if (disposed || busy) return
      busy = true
      try {
        for (const [control] of bindings) control.disable()
        button.showProgress?.(false)
        await action.run()
      } catch (error) {
        if (!disposed) onError(error)
      } finally {
        busy = false
        if (!disposed) {
          button.hideProgress?.()
          for (const [control] of bindings) control.enable()
        }
      }
    }
    button.setParams({ text: action.text, is_active: true, is_visible: true })
    button.onClick(click)
    bindings.push([button, click])
  }
  const priorColor = webApp?.bottomBarColor
  const changeColor = Boolean(bottomBarColor && priorColor && supported('7.10') && webApp.setBottomBarColor)
  if (changeColor) webApp.setBottomBarColor(bottomBarColor)
  return {
    available: bindings.length > 0,
    dispose() {
      if (disposed) return
      disposed = true
      for (const [button, click] of bindings) {
        button.offClick(click)
        button.hideProgress?.()
        button.hide()
      }
      if (changeColor) webApp.setBottomBarColor(priorColor)
    },
  }
}
