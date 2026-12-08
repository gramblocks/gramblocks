import { assertAdminAccess } from './admin-acl.js'

/** Post a single reply under a verified automatic forward in the configured discussion group. */
export async function maybePostDiscussionHeader({ db, apiInjected, message, discussionChatId, channelId, botUserId, text }) {
  if (!Number.isSafeInteger(discussionChatId) || !Number.isSafeInteger(channelId) ||
      typeof text !== 'string' || !text.trim() || text.length > 4096) throw new TypeError('Invalid discussion configuration')
  if (message?.is_automatic_forward !== true || message.chat?.id !== discussionChatId ||
      message.sender_chat?.id !== channelId || !Number.isSafeInteger(message.message_id) || message.message_id < 1) return null
  await assertAdminAccess({ apiInjected, chatId: discussionChatId, userId: botUserId })
  const params = { ':chat': discussionChatId, ':root': message.message_id }
  const claim = await db.run(
    'INSERT INTO gb_discussion_headers (chat_id, root_id) VALUES (:chat, :root) ON CONFLICT(chat_id, root_id) DO NOTHING RETURNING root_id',
    params,
  )
  if (!claim.rowsAffected) return null
  const posted = await apiInjected('sendMessage', {
    chat_id: discussionChatId, text, reply_parameters: { message_id: message.message_id },
    ...(message.is_topic_message && message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}),
  })
  if (!Number.isSafeInteger(posted?.message_id) || posted.message_id < 1) throw new Error('Telegram did not confirm the header')
  await db.run('UPDATE gb_discussion_headers SET header_id = :header WHERE chat_id = :chat AND root_id = :root',
    { ...params, ':header': posted.message_id })
  return posted.message_id
}
