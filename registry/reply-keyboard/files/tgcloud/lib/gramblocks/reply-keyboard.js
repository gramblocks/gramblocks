/** Build a keyboard from a bounded matrix of readable text labels. */
export function replyKeyboard(rows, { persistent = false, oneTime = false, placeholder } = {}) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 10 ||
      !rows.every(row => Array.isArray(row) && row.length >= 1 && row.length <= 8 &&
        row.every(label => typeof label === 'string' && label.trim() && [...label].length <= 64))) {
    throw new TypeError('Expected up to 10 rows of 1–8 text buttons')
  }
  if (persistent && oneTime) throw new TypeError('Choose persistent or one-time display')
  if (placeholder != null && (typeof placeholder !== 'string' || !placeholder.trim() || [...placeholder].length > 64)) {
    throw new TypeError('Invalid keyboard placeholder')
  }
  return { keyboard: rows.map(row => row.map(text => ({ text }))), resize_keyboard: true,
    is_persistent: persistent, one_time_keyboard: oneTime, ...(placeholder ? { input_field_placeholder: placeholder } : {}) }
}

/** Remove the current keyboard. Selective removal requires Telegram reply targeting. */
export function removeReplyKeyboard({ selective = false } = {}) {
  return { remove_keyboard: true, selective }
}
