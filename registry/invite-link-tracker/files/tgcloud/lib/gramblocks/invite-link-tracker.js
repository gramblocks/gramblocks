import { assertAdminAccess, isPresentMember } from './admin-acl.js'

/** Create one invite link for a trusted campaign identifier. */
export async function createInviteCampaign({ db, apiInjected, actorId, chatId, campaignId, name }) {
  if (!Number.isSafeInteger(chatId) || typeof campaignId !== 'string' || !campaignId || campaignId.length > 128 ||
      typeof name !== 'string' || !name.trim() || [...name].length > 32) throw new TypeError('Invalid campaign')
  await assertAdminAccess({ apiInjected, chatId, userId: actorId, required: ['can_invite_users'] })
  const params = { ':chat': chatId, ':campaign': campaignId, ':name': name }
  const claim = await db.run(
    'INSERT INTO gb_invite_campaigns (chat_id, campaign_id, name) VALUES (:chat, :campaign, :name) ON CONFLICT(chat_id, campaign_id) DO NOTHING RETURNING campaign_id',
    params,
  )
  if (!claim.rowsAffected) {
    const prior = await db.get('SELECT link, name FROM gb_invite_campaigns WHERE chat_id = :chat AND campaign_id = :campaign',
      { ':chat': chatId, ':campaign': campaignId })
    if (prior?.name !== name) throw new Error('Campaign name changed')
    return prior.link
  }
  const response = await apiInjected('createChatInviteLink', { chat_id: chatId, name })
  if (typeof response?.invite_link !== 'string' || !response.invite_link) throw new Error('Telegram did not return an invite link')
  await db.run('UPDATE gb_invite_campaigns SET link = :link WHERE chat_id = :chat AND campaign_id = :campaign',
    { ':chat': chatId, ':campaign': campaignId, ':link': response.invite_link })
  return response.invite_link
}

/** Record the first observed campaign join for a user in this chat. */
export async function recordInviteJoin({ db, event }) {
  const { chat, old_chat_member: old, new_chat_member: next, invite_link: invite, date } = event ?? {}
  const userId = next?.user?.id
  if (!Number.isSafeInteger(chat?.id) || !Number.isSafeInteger(userId) || userId < 1 ||
      !Number.isSafeInteger(date) || typeof invite?.invite_link !== 'string' ||
      !old || isPresentMember(old.status, old) || !isPresentMember(next.status, next)) return false
  const result = await db.run(
    'INSERT INTO gb_invite_attribution (chat_id, user_id, campaign_id, joined_at) ' +
    'SELECT chat_id, :user, campaign_id, :date FROM gb_invite_campaigns WHERE chat_id = :chat AND link = :link ' +
    'ON CONFLICT(chat_id, user_id) DO NOTHING RETURNING campaign_id',
    { ':user': userId, ':date': date, ':chat': chat.id, ':link': invite.invite_link },
  )
  return result.rows[0]?.campaign_id ?? false
}
