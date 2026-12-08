import { table, text, integer, primaryKey, uniqueIndex } from 'sdk/db'
export const gbInviteCampaigns = table('gb_invite_campaigns', {
  chatId: integer('chat_id').notNull(),
  campaignId: text('campaign_id').notNull(),
  name: text('name').notNull(),
  link: text('link'),
}, t => ({
  pk: primaryKey({ columns: [t.chatId, t.campaignId] }),
  link: uniqueIndex('idx_gb_invite_campaign_link').on(t.chatId, t.link),
}))
export const gbInviteAttribution = table('gb_invite_attribution', {
  chatId: integer('chat_id').notNull(),
  userId: integer('user_id').notNull(),
  campaignId: text('campaign_id').notNull(),
  joinedAt: integer('joined_at').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.chatId, t.userId] }) }))
