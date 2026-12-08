/** Manage route-scoped navigation on one Telegram WebApp instance. */
export function createMiniAppBackNav(webApp) {
  const routes = []
  const initialConfirm = webApp?.isClosingConfirmationEnabled === true
  const initialSwipes = webApp?.isVerticalSwipesEnabled !== false
  const version = minimum => webApp?.isVersionAtLeast?.(minimum) !== false
  const back = version('6.1') ? webApp?.BackButton : null
  const settings = version('7.0') ? webApp?.SettingsButton : null
  let disposed = false
  function clickBack() { routes.at(-1)?.back?.() }
  function clickSettings() { routes.at(-1)?.settings?.() }
  function render() {
    const top = routes.at(-1)
    if (top?.back) back?.show()
    else back?.hide()
    if (top?.settings) settings?.show()
    else settings?.hide()
    if (version('6.2')) {
      if (top?.confirmClose ?? initialConfirm) webApp?.enableClosingConfirmation?.()
      else webApp?.disableClosingConfirmation?.()
    }
    if (version('7.7')) {
      if (top?.verticalSwipes ?? initialSwipes) webApp?.enableVerticalSwipes?.()
      else webApp?.disableVerticalSwipes?.()
    }
  }
  back?.onClick(clickBack)
  settings?.onClick(clickSettings)
  return {
    push(route = {}) {
      if (disposed) throw new Error('Navigation is disposed')
      if ([route.back, route.settings].some(action => action != null && typeof action !== 'function')) {
        throw new TypeError('Expected navigation callbacks')
      }
      const entry = { ...route }
      routes.push(entry)
      render()
      return () => {
        const index = routes.indexOf(entry)
        if (index < 0) return
        routes.splice(index, 1)
        render()
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      back?.offClick(clickBack)
      settings?.offClick(clickSettings)
      routes.length = 0
      render()
    },
  }
}
