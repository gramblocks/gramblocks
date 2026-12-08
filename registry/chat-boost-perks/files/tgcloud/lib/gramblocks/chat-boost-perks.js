/** Store a genuine Telegram boost update. A removal wins over an add at the same timestamp. */
export async function recordBoostChange({ db, added, removed }) {
  if (Boolean(added) === Boolean(removed)) throw new TypeError('Pass one boost event')
  const chatId = (added ?? removed).chat?.id
  const id = added?.boost?.boost_id ?? removed?.boost_id
  const date = added?.boost?.add_date ?? removed?.remove_date
  const expires = removed ? 0 : added?.boost?.expiration_date
  const userId = (added?.boost ?? removed)?.source?.user?.id
  if (!Number.isSafeInteger(chatId) || typeof id !== 'string' || !id || id.length > 128 ||
      !Number.isSafeInteger(date) || !Number.isSafeInteger(expires) || (!removed && expires <= date)) return false
  const result = await db.run(
    'INSERT INTO gb_boost_perks (chat_id, boost_id, user_id, event_at, expires_at, removed) VALUES (:chat, :id, :user, :date, :expires, :removed) ' +
    'ON CONFLICT(chat_id, boost_id) DO UPDATE SET user_id = excluded.user_id, event_at = excluded.event_at, expires_at = excluded.expires_at, removed = excluded.removed ' +
    'WHERE excluded.event_at > event_at OR (excluded.event_at = event_at AND (excluded.removed > removed OR (removed = 0 AND excluded.expires_at > expires_at))) RETURNING boost_id',
    { ':chat': chatId, ':id': id, ':user': Number.isSafeInteger(userId) && userId > 0 ? userId : null,
      ':date': date, ':expires': expires, ':removed': Number(Boolean(removed)) },
  )
  return result.rowsAffected > 0
}

/** Count unremoved, unexpired boosts belonging to one actual Telegram user. */
export async function countActiveBoosts({ db, chatId, userId, now = Math.floor(Date.now() / 1000) }) {
  if (!Number.isSafeInteger(userId) || userId <= 0) return 0
  const row = await db.get(
    'SELECT COUNT(*) AS count FROM gb_boost_perks WHERE chat_id = :chat AND user_id = :user AND removed = 0 AND expires_at > :now',
    { ':chat': chatId, ':user': userId, ':now': now },
  )
  return row.count
}
