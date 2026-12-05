/**
 * Schema fragment for scoped idempotency receipts with leases.
 * Re-export `gbIdempotency` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, primaryKey } from "sdk/db";

export const gbIdempotency = table(
  "gb_idempotency",
  {
    scope: text("scope").notNull(),
    idemKey: text("idem_key").notNull(),
    status: text("status").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: integer("lease_expires_at"),
    resultJson: text("result_json"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.scope, t.idemKey] }),
  }),
);
