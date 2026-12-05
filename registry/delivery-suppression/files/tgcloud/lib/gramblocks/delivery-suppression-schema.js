/**
 * Schema fragment for terminal delivery suppression rows.
 * Re-export `gbDeliverySuppression` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbDeliverySuppression = table("gb_delivery_suppression", {
  chatId: integer("chat_id").primaryKey(),
  reason: text("reason").notNull(),
  source: text("source").notNull(),
  errorCode: integer("error_code"),
  description: text("description"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Raw DDL for local node:sqlite tests and manual installs (no foreign keys). */
export const DELIVERY_SUPPRESSION_DDL = `
CREATE TABLE IF NOT EXISTS gb_delivery_suppression (
  chat_id INTEGER PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  error_code INTEGER,
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;
