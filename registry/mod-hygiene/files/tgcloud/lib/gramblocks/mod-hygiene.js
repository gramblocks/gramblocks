import { assertAdminAccess } from './admin-acl.js'

const serviceFields = new Set(['new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo',
  'delete_chat_photo', 'pinned_message', 'forum_topic_created', 'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened'])

/** Return a configured moderation reason or null for an ordinary or exempt message. */
export function classifyHygieneMessage(message, { serviceFields: fields = [], restrictSenderChats = false, allowedSenderChatIds = [] } = {}) {
  if (!['group', 'supergroup'].includes(message?.chat?.type)) return null
  if (restrictSenderChats && message.sender_chat && message.sender_chat.id !== message.chat.id &&
      !allowedSenderChatIds.includes(message.sender_chat.id)) return 'sender_chat'
  return fields.find(field => serviceFields.has(field) && Object.hasOwn(message, field)) ?? null
}

/** Delete a classified message only when the bot has group deletion rights and enforcement is enabled. */
export async function enforceHygiene({ apiInjected, message, botUserId, policy, enabled = false }) {
  const reason = classifyHygieneMessage(message, policy)
  if (!reason || !enabled) return { reason, deleted: false }
  if (!Number.isSafeInteger(message.chat.id) || !Number.isSafeInteger(message.message_id) || message.message_id < 1) {
    return { reason, deleted: false }
  }
  await assertAdminAccess({ apiInjected, chatId: message.chat.id, userId: botUserId, required: ['can_delete_messages'] })
  const deleted = await apiInjected('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id })
  return { reason, deleted: deleted === true }
}
