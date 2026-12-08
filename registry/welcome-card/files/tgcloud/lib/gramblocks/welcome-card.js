import { escapeHtml, mention } from './html-format.js'

/** Claim each member from an observed join message before sending a welcome. */
export async function welcomeMembers({ db, apiInjected, message, botName }) {
  const chatId = message?.chat?.id
  const messageId = message?.message_id
  if (!['group', 'supergroup'].includes(message?.chat?.type) || !Number.isSafeInteger(chatId) ||
      !Number.isSafeInteger(messageId) || messageId < 1 || !Array.isArray(message.new_chat_members)) return []
  if (typeof botName !== 'string' || !botName.trim() || botName.length > 128) throw new TypeError('Invalid welcome name')
  const sent = []
  for (const user of message.new_chat_members) {
    if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.is_bot) continue
    const claim = await db.run(
      'INSERT INTO gb_welcome_receipts (chat_id, join_message_id, user_id) VALUES (:chat, :message, :user) ' +
      'ON CONFLICT(chat_id, join_message_id, user_id) DO NOTHING RETURNING user_id',
      { ':chat': chatId, ':message': messageId, ':user': user.id },
    )
    if (!claim.rowsAffected) continue
    const posted = await apiInjected('sendMessage', { chat_id: chatId, parse_mode: 'HTML',
      text: 'Welcome, ' + mention(user.first_name || 'there', user.id) + '! This is ' + escapeHtml(botName) + '.',
      ...(message.is_topic_message && message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}),
    })
    if (!Number.isSafeInteger(posted?.message_id) || posted.message_id < 1) throw new Error('Telegram did not confirm the welcome')
    sent.push(user.id)
  }
  return sent
}
