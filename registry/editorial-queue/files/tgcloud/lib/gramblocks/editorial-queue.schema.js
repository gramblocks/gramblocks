import { table, integer, text, index } from 'sdk/db';

/**
 * Explicit actor roles authorizing editorial draft submission, review, and channel publishing.
 */
export const gbEditorialActors = table(
  'gb_editorial_actors',
  {
    actorId: text('actor_id').primaryKey(),
    role: text('role').notNull(),
    active: integer('active').notNull().default(1),
    updatedAtMs: integer('updated_at_ms').notNull(),
  }
);

/**
 * Editorial approval queue items with explicit publish claim and Bot API result fields.
 */
export const gbEditorialItems = table(
  'gb_editorial_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    channelKey: text('channel_key').notNull(),
    authorId: text('author_id').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull().default('pending_review'),
    reviewedBy: text('reviewed_by'),
    reviewNote: text('review_note'),
    reviewedAtMs: integer('reviewed_at_ms'),
    publishClaimedBy: text('publish_claimed_by'),
    publishClaimedAtMs: integer('publish_claimed_at_ms'),
    publishedChatId: text('published_chat_id'),
    publishedMessageId: integer('published_message_id'),
    publishedAtMs: integer('published_at_ms'),
    lastPublishError: text('last_publish_error'),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (t) => ({idx_gb_editorial_channel_status: index('idx_gb_editorial_channel_status').on(t.channelKey, t.status)})
);
