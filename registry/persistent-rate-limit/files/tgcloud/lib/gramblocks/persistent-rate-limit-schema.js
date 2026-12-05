/**
 * Schema fragment for persistent Bot API / command rate limiting.
 * Re-export `gbRateLimits` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbRateLimits = table("gb_rate_limits", {
  bucketKey: text("bucket_key").primaryKey(),
  windowStart: integer("window_start").notNull(),
  count: integer("count").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
