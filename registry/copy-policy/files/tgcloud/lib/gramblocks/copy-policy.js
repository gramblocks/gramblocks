import { assertAdminAccess } from './admin-acl.js'

/** Relay a source message through Telegram after checking the operator in the source chat. */
export async function relayStaffMessage({ apiInjected, actorId, message, destinationChatId, policy, forward = false }) {
  const sourceChatId = message?.chat?.id
  const messageId = message?.message_id
  if (![sourceChatId, messageId, destinationChatId, actorId].every(Number.isSafeInteger) || messageId <= 0 || actorId <= 0) {
    throw new TypeError('Invalid message, actor, or destination')
  }
  if (message.has_protected_content || message.chat.has_protected_content || (forward && policy?.allowForward !== true)) {
    return { outcome: 'denied' }
  }
  await assertAdminAccess({ apiInjected, chatId: sourceChatId, userId: actorId })
  const result = await apiInjected(forward ? 'forwardMessage' : 'copyMessage', {
    from_chat_id: sourceChatId,
    chat_id: destinationChatId,
    message_id: messageId,
    protect_content: policy?.protectContent === true,
  })
  if (!Number.isSafeInteger(result?.message_id) || result.message_id < 1) throw new Error('Telegram did not confirm the relay')
  return { outcome: 'sent', messageId: result.message_id }
}
