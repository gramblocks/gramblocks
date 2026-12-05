/**
 * Schema fragment for cached Telegram media assets keyed by file_unique_id.
 * Re-export `gbMediaAssets` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index } from "sdk/db";

export const gbMediaAssets = table(
  "gb_media_assets",
  {
    fileUniqueId: text("file_unique_id").primaryKey(),
    fileId: text("file_id").notNull(),
    kind: text("kind").notNull(),
    mimeType: text("mime_type"),
    fileName: text("file_name"),
    fileSize: integer("file_size"),
    durationSec: integer("duration_sec"),
    width: integer("width"),
    height: integer("height"),
    ownerUserId: integer("owner_user_id"),
    metaJson: text("meta_json").notNull(),
    reuseCount: integer("reuse_count").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    ownerIdx: index("idx_gb_media_assets_owner").on(t.ownerUserId, t.updatedAt),
  }),
);
