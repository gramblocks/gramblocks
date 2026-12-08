const fields = [
  ['name', 'name', 'Name', 64],
  ['description', 'description', 'Description', 512],
  ['shortDescription', 'short_description', 'ShortDescription', 120],
]

/** Apply a desired, optionally localized profile. An empty string clears localized copy. */
export async function syncBotProfileCopy({ apiInjected, languageCode = '', ...desired }) {
  if (typeof languageCode !== 'string' || !/^(?:[a-z]{2})?$/.test(languageCode)) throw new TypeError('Invalid language code')
  const selected = fields.filter(([key]) => Object.hasOwn(desired, key))
  for (const [key, , , maximum] of selected) {
    if (typeof desired[key] !== 'string' || [...desired[key]].length > maximum) throw new RangeError('Invalid ' + key)
  }
  const changed = []
  for (const [key, field, method] of selected) {
    const current = await apiInjected('getMy' + method, { language_code: languageCode })
    if (typeof current?.[field] !== 'string') throw new Error('Telegram returned an invalid profile')
    if (current[field] === desired[key]) continue
    if (await apiInjected('setMy' + method, { language_code: languageCode, [field]: desired[key] }) !== true) {
      throw new Error('Telegram did not confirm ' + key)
    }
    changed.push(key)
  }
  return changed
}
