import { createSession, loadSession, saveSession } from './optimistic-session.js'

/** Build Telegram ForceReply markup. Send as a reply to the initiator when selective. */
export function forceReplyMarkup({ placeholder, selective = true } = {}) {
  if (placeholder != null && (typeof placeholder !== 'string' || !placeholder.length || [...placeholder].length > 64)) {
    throw new RangeError('Invalid ForceReply placeholder')
  }
  return { force_reply: true, selective, ...(placeholder ? { input_field_placeholder: placeholder } : {}) }
}

function sessionKey(db, chatId, userId) {
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) throw new TypeError('Invalid ForceReply subject')
  return { db, scope: 'force-reply:' + chatId, userId }
}

/** Track a successfully sent prompt. Write conflicts tell the caller to reread. */
export async function rememberForceReply({ db, chatId, userId, messageId, expiresAt, now = Date.now() }) {
  if (!Number.isSafeInteger(messageId) || messageId < 1 || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new TypeError('Invalid ForceReply message')
  }
  const key = sessionKey(db, chatId, userId)
  const prior = await loadSession(key)
  if (prior?.state.messageId >= messageId) return { outcome: 'stale', version: prior.version }
  const state = { messageId, expiresAt, consumed: false }
  return prior ? saveSession({ ...key, expectedVersion: prior.version, state, now }) : createSession({ ...key, state, now })
}

/** Consume the matched text reply once, leaving a versioned receipt. */
export async function takeForceReply({ db, message, now = Date.now() }) {
  const userId = message?.from?.id
  const chatId = message?.chat?.id
  const messageId = message?.reply_to_message?.message_id
  if (typeof message?.text !== 'string' || message.sender_chat || !Number.isSafeInteger(chatId) ||
      !Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(messageId)) return null
  const key = sessionKey(db, chatId, userId)
  const prior = await loadSession(key)
  if (!prior || prior.state.consumed || prior.state.expiresAt <= now || prior.state.messageId !== messageId) return null
  const result = await saveSession({ ...key, expectedVersion: prior.version, state: { ...prior.state, consumed: true }, now })
  return result.outcome === 'saved' ? message.text : null
}
