/** Request the native Telegram location keyboard in a private conversation. */
export function requestLocationKeyboard({ chatType, text = 'Share location' }) {
  if (chatType !== 'private' || typeof text !== 'string' || !text.trim()) throw new TypeError('Location request needs a private chat and button label')
  return { keyboard: [[{ text, request_location: true }]], resize_keyboard: true, one_time_keyboard: true }
}

/** Remove the location keyboard after consent or cancellation. */
export function removeLocationKeyboard() { return { remove_keyboard: true } }

/** Read finite coordinates from the expected user in their private chat. */
export function readSharedLocation({ message, userId }) {
  if (!Number.isSafeInteger(userId) || userId < 1 || message?.chat?.type !== 'private' ||
      message.chat.id !== userId || message.from?.id !== userId || message.forward_origin || message.sender_chat) return null
  const { latitude, longitude, horizontal_accuracy: accuracy } = message.location ?? {}
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null
  return { latitude, longitude, ...(Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 1500 ? { accuracy } : {}) }
}
