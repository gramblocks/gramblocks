import { integer, table, text } from 'sdk/db';

/**
 * Paid Telegram channel subscription invite links (`gb_stars_channel_links`).
 * Re-export `gbStarsChannelLinks` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsChannelLinks = table('gb_stars_channel_links', {
  inviteLink: text('invite_link').primaryKey(),
  chatId: text('chat_id').notNull(),
  name: text('name'),
  subscriptionPeriod: integer('subscription_period').notNull(),
  subscriptionPrice: integer('subscription_price').notNull(),
  isRevoked: integer('is_revoked').notNull().default(0),
  createdByUserId: integer('created_by_user_id'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
