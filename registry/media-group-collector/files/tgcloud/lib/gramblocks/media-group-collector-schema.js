/**
 * Schema fragment for topic-aware media-group album buffering.
 * Re-export `gbMediaGroupItems` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index, uniqueIndex } from "sdk/db";

export const gbMediaGroupItems = table(
  "gb_media_group_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id").notNull(),
    threadKey: integer("thread_key").notNull(),
    mediaGroupId: text("media_group_id").notNull(),
    messageId: integer("message_id").notNull(),
    userId: integer("user_id"),
    mediaKind: text("media_kind").notNull(),
    fileId: text("file_id").notNull(),
    fileUniqueId: text("file_unique_id"),
    caption: text("caption"),
    captionEntitiesJson: text("caption_entities_json"),
    metaJson: text("meta_json").notNull(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    uniqueMsgIdx: uniqueIndex("idx_gb_mg_unique_msg").on(
      t.chatId,
      t.threadKey,
      t.mediaGroupId,
      t.messageId,
    ),
    groupIdx: index("idx_gb_mg_group").on(
      t.status,
      t.chatId,
      t.threadKey,
      t.mediaGroupId,
      t.updatedAt,
    ),
  }),
);
