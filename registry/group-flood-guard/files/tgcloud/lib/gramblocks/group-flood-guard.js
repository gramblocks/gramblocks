import { assertAdminAccess } from './admin-acl.js'

/** Observe burst traffic in a configured group and optionally delete the offending messages. */
export async function guardGroupFlood({ db, apiInjected, message, botUserId, limit, windowMs, enabled = false, now = Date.now() }) {
  if (!Number.isInteger(limit) || limit < 1 || limit >= 100 ||
      !Number.isInteger(windowMs) || windowMs < 1000 || windowMs > 300_000) throw new TypeError('Invalid flood policy')
  const chat = message?.chat
  const userId = message?.from?.id
  const messageId = message?.message_id
  const eventAt = message?.date * 1000
  if (!['group', 'supergroup'].includes(chat?.type) || message.sender_chat || message.from?.is_bot ||
      !Number.isSafeInteger(chat.id) || !Number.isSafeInteger(userId) || userId <= 0 ||
      !Number.isSafeInteger(messageId) || messageId < 1 || !Number.isSafeInteger(eventAt) ||
      eventAt > now || eventAt <= now - windowMs) return { exceeded: false, deleted: 0 }
  const params = { ':chat': chat.id, ':user': userId, ':since': now - windowMs }
  await db.run(
    'INSERT INTO gb_flood_messages (chat_id, message_id, user_id, event_at) VALUES (:chat, :message, :user, :at) ON CONFLICT(chat_id, message_id) DO NOTHING',
    { ':chat': chat.id, ':user': userId, ':message': messageId, ':at': eventAt },
  )
  await db.run('DELETE FROM gb_flood_messages WHERE rowid IN (SELECT rowid FROM gb_flood_messages WHERE chat_id = :chat AND event_at <= :since LIMIT 1000)',
    { ':chat': chat.id, ':since': now - windowMs })
  const { count } = await db.get(
    'SELECT COUNT(*) AS count FROM gb_flood_messages WHERE chat_id = :chat AND user_id = :user AND event_at > :since', params,
  )
  if (count <= limit) return { exceeded: false, deleted: 0 }
  if (!enabled) return { exceeded: true, deleted: 0 }
  const messages = await db.all(
    'SELECT message_id FROM gb_flood_messages WHERE chat_id = :chat AND user_id = :user AND event_at > :since AND deleted = 0 ORDER BY message_id LIMIT 100',
    params,
  )
  if (!messages.length) return { exceeded: true, deleted: 0 }
  const member = await apiInjected('getChatMember', { chat_id: chat.id, user_id: userId })
  if (!['member', 'restricted'].includes(member?.status)) return { exceeded: true, deleted: 0 }
  await assertAdminAccess({ apiInjected, chatId: chat.id, userId: botUserId, required: ['can_delete_messages'] })
  const ids = messages.map(row => row.message_id)
  if (await apiInjected('deleteMessages', { chat_id: chat.id, message_ids: ids }) !== true) {
    throw new Error('Telegram did not confirm deletion')
  }
  await db.run(
    'UPDATE gb_flood_messages SET deleted = 1 WHERE chat_id = :chat AND message_id IN (SELECT value FROM json_each(:ids))',
    { ':chat': chat.id, ':ids': JSON.stringify(ids) },
  )
  return { exceeded: true, deleted: ids.length }
}
