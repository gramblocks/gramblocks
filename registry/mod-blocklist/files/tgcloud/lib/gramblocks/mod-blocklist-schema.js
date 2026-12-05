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

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const MOD_BLOCKLIST_DDL = `
CREATE TABLE IF NOT EXISTS gb_mod_blocklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  pattern_id TEXT NOT NULL,
  pattern_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;
