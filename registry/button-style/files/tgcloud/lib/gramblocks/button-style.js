/** Return a styled copy of an existing Telegram button. Styles are supplementary to text. */
export function styleButton(button, { style, iconCustomEmojiId } = {}) {
  if (typeof button?.text !== 'string' || !button.text.trim()) throw new TypeError('A text label is required')
  if (style != null && !['primary', 'success', 'danger'].includes(style)) throw new TypeError('Invalid button style')
  if (iconCustomEmojiId != null && (typeof iconCustomEmojiId !== 'string' || !/^\d+$/.test(iconCustomEmojiId))) {
    throw new TypeError('Invalid custom emoji ID')
  }
  return { ...plainButton(button), ...(style ? { style } : {}), ...(iconCustomEmojiId ? { icon_custom_emoji_id: iconCustomEmojiId } : {}) }
}

/** Strip decorative fields while retaining the action. */
export function plainButton({ style, icon_custom_emoji_id, ...button }) {
  return button
}
