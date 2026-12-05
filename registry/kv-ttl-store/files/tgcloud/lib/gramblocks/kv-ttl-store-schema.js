/**
 * Schema fragment for scoped key-value entries with absolute TTL.
 * Re-export `gbKvTtl` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, primaryKey } from "sdk/db";

export const gbKvTtl = table(
  "gb_kv_ttl",
  {
    scope: text("scope").notNull(),
    kvKey: text("kv_key").notNull(),
    valueJson: text("value_json").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.scope, t.kvKey] }),
  }),
);