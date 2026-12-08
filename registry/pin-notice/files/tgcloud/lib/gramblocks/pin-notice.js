import { assertAdminAccess } from './admin-acl.js'

/** Record a specific desired pin state and call Telegram once per acknowledged transition. */
export async function setNoticePin({ db, apiInjected, chatId, actorId, messageId, pinned }) {
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || messageId < 1 || typeof pinned !== 'boolean') {
    throw new TypeError('Invalid notice pin parameters')
  }
  const chat = await apiInjected('getChat', { chat_id: chatId })
  const permission = { channel: 'can_edit_messages', group: 'can_pin_messages', supergroup: 'can_pin_messages' }[chat?.type]
  if (!permission) throw new Error('Notice pinning needs a group or channel')
  await assertAdminAccess({ apiInjected, chatId, userId: actorId, required: [permission] })
  const params = { ':chat': chatId, ':id': messageId, ':pinned': Number(pinned) }
  const claim = await db.run(
    'INSERT INTO gb_pin_notices (chat_id, message_id, pinned, pending) VALUES (:chat, :id, :pinned, 1) ' +
    'ON CONFLICT(chat_id, message_id) DO UPDATE SET pinned = excluded.pinned, pending = 1 ' +
    'WHERE pending = 0 AND pinned <> excluded.pinned RETURNING message_id',
    params,
  )
  if (!claim.rowsAffected) {
    const prior = await db.get('SELECT pinned, pending FROM gb_pin_notices WHERE chat_id = :chat AND message_id = :id',
      { ':chat': chatId, ':id': messageId })
    return { outcome: prior?.pending === 0 && prior.pinned === Number(pinned) ? 'unchanged' : 'pending' }
  }
  const result = await apiInjected(pinned ? 'pinChatMessage' : 'unpinChatMessage', {
    chat_id: chatId, message_id: messageId, ...(pinned ? { disable_notification: true } : {}),
  })
  if (result !== true) throw new Error('Telegram did not confirm the pin change')
  await db.run('UPDATE gb_pin_notices SET pending = 0 WHERE chat_id = :chat AND message_id = :id AND pinned = :pinned', params)
  return { outcome: 'changed' }
}
