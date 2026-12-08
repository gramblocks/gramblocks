const sensors = {
  accelerometer: ['Accelerometer', 'accelerometerChanged', ['x', 'y', 'z']],
  gyroscope: ['Gyroscope', 'gyroscopeChanged', ['x', 'y', 'z']],
  orientation: ['DeviceOrientation', 'deviceOrientationChanged', ['alpha', 'beta', 'gamma']],
}

/** Start one Telegram sensor session. Stopping detaches lifecycle listeners and the hardware subscription. */
export function watchMotionSensor(webApp, kind, onSample, {
  refreshRate = 100, absolute = false, browser = globalThis.window, timeoutMs = 5000,
} = {}) {
  if (!Object.hasOwn(sensors, kind) || typeof onSample !== 'function' ||
      !Number.isInteger(refreshRate) || refreshRate < 20 || refreshRate > 1000 ||
      !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid motion configuration')
  const [name, event, axes] = sensors[kind]
  const sensor = webApp?.[name]
  if (!sensor?.start || !sensor?.stop || !webApp?.onEvent || !webApp?.offEvent ||
      webApp?.isVersionAtLeast?.('8.0') === false) return { started: Promise.resolve(false), stop() {} }
  let stopped = false
  let active = false
  let resolveStarted
  const started = new Promise(resolve => { resolveStarted = resolve })
  const timer = setTimeout(stop, timeoutMs)
  function sample() {
    if (!active || stopped || !axes.every(axis => Number.isFinite(sensor[axis]))) return
    const reading = Object.fromEntries(axes.map(axis => [axis, sensor[axis]]))
    onSample(kind === 'orientation' ? { ...reading, absolute: sensor.absolute === true } : reading)
  }
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    browser?.removeEventListener?.('blur', stop)
    webApp.offEvent('deactivated', stop)
    webApp.offEvent(event, sample)
    resolveStarted(false)
    stopHardware()
  }
  function stopHardware() { try { sensor.stop() } catch {} }
  browser?.addEventListener?.('blur', stop)
  webApp.onEvent('deactivated', stop)
  webApp.onEvent(event, sample)
  try {
    sensor.start({ refresh_rate: refreshRate, ...(kind === 'orientation' ? { need_absolute: Boolean(absolute) } : {}) }, ok => {
      if (stopped) { if (ok === true) stopHardware(); return }
      if (ok !== true) { stop(); return }
      clearTimeout(timer)
      active = true
      resolveStarted(true)
    })
  } catch {
    stop()
  }
  return { started, stop }
}
