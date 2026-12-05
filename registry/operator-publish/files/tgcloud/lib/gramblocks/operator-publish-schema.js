/**
 * Schema fragment for idempotent operator-triggered channel/topic posts.
 * Re-export `gbPublishedPosts` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, uniqueIndex } from "sdk/db";

export const gbPublishedPosts = table(
  "gb_published_posts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    targetChatId: integer("target_chat_id").notNull(),
    threadKey: integer("thread_key").notNull(),
    publishKey: text("publish_key").notNull(),
    messageId: integer("message_id").notNull(),
    contentHash: text("content_hash").notNull(),
    publisherUserId: integer("publisher_user_id").notNull(),
    status: text("status").notNull(),
    publishedAt: integer("published_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    keyIdx: uniqueIndex("idx_gb_published_key").on(
      t.targetChatId,
      t.threadKey,
      t.publishKey,
    ),
  }),
);
