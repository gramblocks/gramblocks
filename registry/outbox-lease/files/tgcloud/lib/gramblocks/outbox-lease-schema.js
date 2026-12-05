/**
 * Schema fragment for outbox rows with lease fencing.
 * Re-export `gbOutbox` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index } from "sdk/db";

export const gbOutbox = table(
  "gb_outbox",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    topic: text("topic").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: integer("lease_expires_at"),
    fence: integer("fence").notNull(),
    attempts: integer("attempts").notNull(),
    availableAt: integer("available_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    claimIdx: index("idx_gb_outbox_claim").on(t.status, t.availableAt, t.id),
  }),
);
