/**
 * Schema fragments for sample user profile storage and retention audit log.
 * Re-export named tables from tgcloud/schema.js after reviewing the migration.
 * Projects should add their own user-owned tables to export/delete source lists.
 */
import { table, integer, text } from "sdk/db";

export const gbUserProfiles = table("gb_user_profiles", {
  userId: integer("user_id").primaryKey(),
  displayName: text("display_name"),
  metaJson: text("meta_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const gbUserRetentionLog = table("gb_user_retention_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  operation: text("operation").notNull(),
  detailJson: text("detail_json").notNull(),
  createdAt: integer("created_at").notNull(),
});
