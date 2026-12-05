/**
 * Schema fragment for a bounded operation audit journal.
 * Re-export `gbOpJournal` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index } from "sdk/db";

export const gbOpJournal = table(
  "gb_op_journal",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    actorId: integer("actor_id"),
    action: text("action").notNull(),
    payloadJson: text("payload_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    createdIdx: index("idx_gb_op_journal_created").on(t.createdAt),
  }),
);
