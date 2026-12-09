/**
 * Schema fragment for optimistic conversation / wizard session state.
 * Re-export `gbSessions` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text, primaryKey } from "sdk/db";

export const gbSessions = table(
  "gb_sessions",
  {
    scope: text("scope").notNull(),
    userId: integer("user_id").notNull(),
    stateJson: text("state_json").notNull(),
    version: integer("version").notNull(),
    revision: text("revision"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.scope, t.userId] }),
  }),
);
