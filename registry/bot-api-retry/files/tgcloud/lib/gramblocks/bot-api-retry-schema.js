/**
 * Schema fragment for deferred Bot API retry records (caller-driven).
 * Re-export `gbBotApiRetries` from tgcloud/schema.js after reviewing the migration.
 */
import { table, integer, text } from "sdk/db";

export const gbBotApiRetries = table("gb_bot_api_retries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  method: text("method").notNull(),
  paramsJson: text("params_json").notNull(),
  errorCode: integer("error_code"),
  errorClass: text("error_class").notNull(),
  retryAfterSec: integer("retry_after_sec"),
  nextAttemptAt: integer("next_attempt_at").notNull(),
  attempts: integer("attempts").notNull(),
  createdAt: integer("created_at").notNull(),
});
