/**
 * Schema fragment for per-chat blocklist patterns.
 * Re-export `gbModBlocklist` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbModBlocklist = table("gb_mod_blocklist", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chatId: integer("chat_id").notNull(),
  patternId: text("pattern_id").notNull(),
  /** JSON for BlocklistPattern */
  patternJson: text("pattern_json").notNull(),
  createdAt: integer("created_at").notNull(),
});
