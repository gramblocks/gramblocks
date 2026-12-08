/** Create an async namespace over Telegram CloudStorage. */
export function createCloudPreferences(webApp, { namespace, timeoutMs = 5000 } = {}) {
  const cloud = webApp?.CloudStorage
  const methods = ['getItem', 'setItem', 'removeItem', 'getKeys']
  if (!cloud || webApp.isVersionAtLeast?.('6.9') === false || !methods.every(name => typeof cloud[name] === 'function')) return null
  if (typeof namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(namespace) ||
      !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Expected a valid cloud namespace and timeout')
  const prefix = namespace.length + '_' + namespace + '_'
  function name(key) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(key) || prefix.length + key.length > 128) {
      throw new RangeError('Invalid CloudStorage key')
    }
    return prefix + key
  }
  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CloudStorage did not respond')), timeoutMs)
      try {
        cloud[method](...args, (error, result) => {
          clearTimeout(timer)
          if (error) reject(new Error(String(error)))
          else resolve(result)
        })
      } catch (error) {
        clearTimeout(timer)
        reject(error)
      }
    })
  }
  return {
    async get(key) { return call('getItem', name(key)) },
    async set(key, value) {
      if (typeof value !== 'string' || [...value].length > 4096) throw new RangeError('Invalid CloudStorage value')
      return await call('setItem', name(key), value) === true
    },
    async remove(key) { return await call('removeItem', name(key)) === true },
    async keys() {
      const keys = await call('getKeys')
      return keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
    },
  }
}
