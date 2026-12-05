/**
 * Schema fragment for atomic aggregate usage quotas (not billing).
 * Re-export `gbUsageQuotas` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, primaryKey } from "sdk/db";

export const gbUsageQuotas = table(
  "gb_usage_quotas",
  {
    scope: text("scope").notNull(),
    subject: text("subject").notNull(),
    periodKey: text("period_key").notNull(),
    used: integer("used").notNull(),
    limitValue: integer("limit_value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.scope, t.subject, t.periodKey] }),
  }),
);
