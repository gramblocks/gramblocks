const maxima = { '🎲': 6, '🎯': 6, '🏀': 5, '⚽': 5, '🎳': 6, '🎰': 64 }

/** Record a dice value from Telegram and return the same result on redelivery. */
export async function recordDiceOutcome({ db, message }) {
  const chatId = message?.chat?.id
  const messageId = message?.message_id
  const { emoji, value } = message?.dice ?? {}
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId < 1 ||
      !Object.hasOwn(maxima, emoji) || !Number.isSafeInteger(value) || value < 1 || value > maxima[emoji]) return null
  const params = { ':chat': chatId, ':message': messageId }
  const added = await db.run(
    'INSERT INTO gb_dice_outcomes (chat_id, message_id, emoji, value) VALUES (:chat, :message, :emoji, :value) ' +
    'ON CONFLICT(chat_id, message_id) DO NOTHING RETURNING emoji, value',
    { ...params, ':emoji': emoji, ':value': value },
  )
  const row = added.rows[0] ?? await db.get('SELECT emoji, value FROM gb_dice_outcomes WHERE chat_id = :chat AND message_id = :message', params)
  return row && { emoji: row.emoji, value: row.value, created: added.rowsAffected === 1 }
}
