import { assertAdminAccess } from './admin-acl.js'

const fields = [
  'can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos', 'can_send_videos',
  'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls', 'can_send_other_messages',
  'can_add_web_page_previews', 'can_react_to_messages', 'can_edit_tag', 'can_change_info',
  'can_invite_users', 'can_pin_messages', 'can_manage_topics',
]

/** Mute until a certain date, or lift the override with untilDate: null. */
export async function changeMemberRestriction({ apiInjected, chatId, actorId, userId, untilDate, now = Math.floor(Date.now() / 1000) }) {
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId < 1 ||
      (untilDate !== null && (!Number.isSafeInteger(untilDate) || untilDate - now < 31 || untilDate - now > 366 * 86_400))) {
    throw new TypeError('Invalid member or restriction duration')
  }
  await assertAdminAccess({ apiInjected, chatId, userId: actorId, required: ['can_restrict_members'] })
  const target = await apiInjected('getChatMember', { chat_id: chatId, user_id: userId })
  if (!(target?.status === 'member' || (target?.status === 'restricted' && target.is_member === true))) return false
  const lift = untilDate === null
  return await apiInjected('restrictChatMember', {
    chat_id: chatId,
    user_id: userId,
    permissions: Object.fromEntries(fields.map(field => [field, lift])),
    use_independent_chat_permissions: true,
    ...(!lift ? { until_date: untilDate } : {}),
  }) === true
}
