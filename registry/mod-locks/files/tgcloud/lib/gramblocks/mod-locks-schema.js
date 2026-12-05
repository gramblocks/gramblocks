/**
 * Schema fragment for per-chat content locks.
 * Re-export `gbModLocks` from tgcloud/schema.js after reviewing the migration.
 *
 * Table names use the gb_ prefix required by the block contract.
 */
import { table, integer, text } from "sdk/db";

export const gbModLocks = table("gb_mod_locks", {
  chatId: integer("chat_id").primaryKey(),
  /** JSON array of lock type strings */
  locksJson: text("locks_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
