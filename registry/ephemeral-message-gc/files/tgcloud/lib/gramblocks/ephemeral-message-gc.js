/** Schedule a message for deletion at an absolute millisecond deadline. */
export async function scheduleMessageDeletion({ db, chatId, messageId, dueAt }) {
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId < 1 ||
      !Number.isSafeInteger(dueAt) || dueAt < 0) throw new TypeError('Invalid deletion target or deadline')
  await db.run(
    'INSERT INTO gb_message_cleanup (chat_id, message_id, due_at) VALUES (:chat, :id, :due) ON CONFLICT(chat_id, message_id) DO NOTHING',
    { ':chat': chatId, ':id': messageId, ':due': dueAt },
  )
}

/** Attempt one batch. Telegram skips messages that were already deleted. */
export async function drainMessageDeletions({ db, apiInjected, chatId, now = Date.now() }) {
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(now)) throw new TypeError('Invalid chat or clock')
  const due = await db.all(
    'SELECT message_id FROM gb_message_cleanup WHERE chat_id = :chat AND due_at <= :now ORDER BY due_at, message_id LIMIT 100',
    { ':chat': chatId, ':now': now },
  )
  if (!due.length) return 0
  const ids = due.map(row => row.message_id)
  if (await apiInjected('deleteMessages', { chat_id: chatId, message_ids: ids }) !== true) {
    throw new Error('Telegram did not confirm deletion')
  }
  const params = { ':chat': chatId, ':now': now }
  const names = ids.map((id, index) => {
    const name = ':id' + index
    params[name] = id
    return name
  })
  await db.run(
    'DELETE FROM gb_message_cleanup WHERE chat_id = :chat AND due_at <= :now AND message_id IN (' + names.join(', ') + ')',
    params,
  )
  return ids.length
}
