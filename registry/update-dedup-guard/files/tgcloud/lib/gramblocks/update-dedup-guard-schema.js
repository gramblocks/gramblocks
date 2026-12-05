/**
 * Schema fragment for Telegram update deduplication with lease recovery and monotonic watermarks.
 * Re-export `gbUpdateDedup` and `gbUpdateDedupWatermarks` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, primaryKey, index } from "sdk/db";

export const gbUpdateDedup = table(
  "gb_update_dedup",
  {
    scope: text("scope").notNull(),
    updateId: integer("update_id").notNull(),
    updateType: text("update_type"),
    status: text("status").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: integer("lease_expires_at"),
    fence: integer("fence").notNull(),
    claimedAt: integer("claimed_at").notNull(),
    completedAt: integer("completed_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.scope, t.updateId] }),
    pruneIdx: index("idx_gb_update_dedup_prune").on(t.scope, t.status, t.updateId),
  }),
);

export const gbUpdateDedupWatermarks = table(
  "gb_update_dedup_watermarks",
  {
    scope: text("scope").primaryKey().notNull(),
    watermarkUpdateId: integer("watermark_update_id").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
);
