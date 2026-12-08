/** Read a keyboard Mini App service message from the sender's private chat. */
export function readKeyboardWebAppData(message) {
  const userId = message?.from?.id
  const payload = message?.web_app_data
  if (!Number.isSafeInteger(userId) || userId <= 0 || message.chat?.type !== 'private' ||
      message.chat.id !== userId || typeof payload?.data !== 'string' || payload.data.length === 0 ||
      payload.data.length > 4096 || new TextEncoder().encode(payload.data).length > 4096) return null
  return { userId, data: payload.data }
}
