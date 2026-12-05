/**
 * Schema fragment for dead-lettered outbox rows.
 * Re-export `gbOutboxDlq` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index, uniqueIndex } from "sdk/db";

export const gbOutboxDlq = table(
  "gb_outbox_dlq",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    outboxId: integer("outbox_id").notNull(),
    topic: text("topic").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    fence: integer("fence").notNull(),
    reason: text("reason").notNull(),
    lastError: text("last_error"),
    quarantinedBy: text("quarantined_by"),
    quarantinedAt: integer("quarantined_at").notNull(),
    requeuedAt: integer("requeued_at"),
    requeuedBy: text("requeued_by"),
    discardedAt: integer("discarded_at"),
    discardedBy: text("discarded_by"),
    outboxCreatedAt: integer("outbox_created_at").notNull(),
  },
  (t) => ({
    outboxFenceIdx: uniqueIndex("idx_gb_outbox_dlq_outbox_fence").on(t.outboxId, t.fence),
    statusIdx: index("idx_gb_outbox_dlq_status").on(t.status, t.topic, t.quarantinedAt, t.id),
    outboxIdx: index("idx_gb_outbox_dlq_outbox_id").on(t.outboxId, t.id),
  }),
);
