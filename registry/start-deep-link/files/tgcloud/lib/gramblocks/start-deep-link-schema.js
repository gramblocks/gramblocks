/**
 * Schema fragment for opaque /start deep-link workflow tokens.
 * Re-export `gbStartDeepLinks` (and `gbIdempotency` from idempotency-lease-schema.js)
 * from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, index } from "sdk/db";

export const gbStartDeepLinks = table(
  "gb_start_deep_links",
  {
    token: text("token").primaryKey(),
    workflow: text("workflow").notNull(),
    payloadJson: text("payload_json").notNull(),
    singleUse: integer("single_use").notNull().default(1),
    status: text("status").notNull().default("active"),
    targetUserId: integer("target_user_id"),
    createdByUserId: integer("created_by_user_id"),
    useCount: integer("use_count").notNull().default(0),
    maxUses: integer("max_uses"),
    expiresAt: integer("expires_at"),
    consumedAt: integer("consumed_at"),
    consumedByUserId: integer("consumed_by_user_id"),
    revokedAt: integer("revoked_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    idx_gb_start_deep_links_workflow: index("idx_gb_start_deep_links_workflow").on(
      t.workflow,
      t.status,
      t.createdAt,
    ),
    idx_gb_start_deep_links_expires: index("idx_gb_start_deep_links_expires").on(
      t.expiresAt,
    ),
  }),
);
