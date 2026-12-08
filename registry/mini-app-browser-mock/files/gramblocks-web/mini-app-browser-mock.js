/** Create an isolated fixture on localhost. It never installs itself on window.Telegram. */
export function createMiniAppBrowserMock({ browser = globalThis.window, endpoints = {}, initDataUnsafe = {} } = {}) {
  const host = (globalThis.window ?? browser)?.location?.hostname
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw new Error('The Telegram browser fixture needs a loopback host')
  }
  const listeners = new Map()
  function emit(event, payload) {
    for (const handler of listeners.get(event) ?? []) handler(payload)
  }
  function makeButton(event) {
    const button = {
      isVisible: false, isActive: true, text: '',
      show() { button.isVisible = true; return button },
      hide() { button.isVisible = false; return button },
      enable() { button.isActive = true; return button },
      disable() { button.isActive = false; return button },
      setParams(params) {
        if (params.text != null) button.text = params.text
        if (params.is_visible != null) button.isVisible = params.is_visible
        if (params.is_active != null) button.isActive = params.is_active
        return button
      },
      onClick(handler) { webApp.onEvent(event, handler); return button },
      offClick(handler) { webApp.offEvent(event, handler); return button },
    }
    return button
  }
  const webApp = {
    platform: 'tdesktop', version: '9.0', initData: '', initDataUnsafe,
    isVersionAtLeast(version) {
      const [major, ...minor] = version.split('.').map(Number)
      return major < 9 || (major === 9 && minor.every(part => part === 0))
    },
    ready() {},
    expand() {},
    onEvent(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
    },
    offEvent(event, handler) { listeners.get(event)?.delete(handler) },
    MainButton: makeButton('mainButtonClicked'),
    SecondaryButton: makeButton('secondaryButtonClicked'),
    BackButton: makeButton('backButtonClicked'),
    SettingsButton: makeButton('settingsButtonClicked'),
    Serverless: {
      async call(name, input, callback) {
        try {
          if (!Object.hasOwn(endpoints, name)) throw new Error('Unknown mock endpoint ' + name)
          const result = await endpoints[name](input)
          callback(null, result)
        } catch (error) {
          callback(error)
        }
      },
    },
  }
  function click(control, event) {
    if (control.isVisible && control.isActive) emit(event)
  }
  return {
    webApp, emit,
    clickMain: () => click(webApp.MainButton, 'mainButtonClicked'),
    clickSecondary: () => click(webApp.SecondaryButton, 'secondaryButtonClicked'),
  }
}
