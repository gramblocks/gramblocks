/** Claim a plain-text response for a configured phrase or return null. */
export async function claimKeywordReply({ db, message, rules, cooldownMs = 60_000, now = Date.now() }) {
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1 || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(now + cooldownMs)) throw new TypeError('Invalid cooldown or clock')
  const chat = message?.chat
  if (!['group', 'supergroup'].includes(chat?.type) || !Number.isSafeInteger(chat.id) ||
      !Number.isSafeInteger(message.message_id) || message.message_id < 1 ||
      !message.from || message.from.is_bot || message.sender_chat || typeof message.text !== 'string') return null
  const phrase = message.text.trim().toLowerCase()
  if (!phrase || phrase.length > 128) return null
  const reply = rules.get(phrase)
  if (typeof reply !== 'string' || !reply.trim() || [...reply].length > 4096) return null
  const claimed = await db.run(
    'INSERT INTO gb_keyword_cooldowns (chat_id, phrase, last_message_id, next_at) VALUES (:chat, :phrase, :message, :next) ' +
    'ON CONFLICT(chat_id, phrase) DO UPDATE SET next_at = excluded.next_at, last_message_id = excluded.last_message_id ' +
    'WHERE last_message_id < excluded.last_message_id AND next_at <= :now RETURNING phrase',
    { ':chat': chat.id, ':phrase': phrase, ':message': message.message_id, ':next': now + cooldownMs, ':now': now },
  )
  return claimed.rowsAffected === 1 ? reply : null
}
