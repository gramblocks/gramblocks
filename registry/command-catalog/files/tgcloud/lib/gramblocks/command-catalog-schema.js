/**
 * Schema fragment for last-synced command catalog and menu-button payloads.
 * Re-export `gbCommandCatalog` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbCommandCatalog = table("gb_command_catalog", {
  slotKey: text("slot_key").primaryKey(),
  payloadJson: text("payload_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
