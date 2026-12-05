/**
 * Schema fragment for native Telegram poll definitions and per-voter vote state.
 * Re-export `gbPolls` and `gbPollVotes` from tgcloud/schema.js after reviewing the migration.
 *
 * `closed_update_id` is a nullable additive column. Existing databases:
 * ALTER TABLE gb_polls ADD COLUMN closed_update_id INTEGER;
 * NULL means the poll is not closed, or it was closed without an update_id.
 * A positive value is the update_id of the first applied closing update.
 */
import { table, integer, text, primaryKey } from "sdk/db";

export const gbPolls = table("gb_polls", {
  pollId: text("poll_id").primaryKey(),
  chatId: integer("chat_id"),
  messageId: integer("message_id"),
  question: text("question").notNull(),
  optionsJson: text("options_json").notNull(),
  optionCount: integer("option_count").notNull(),
  allowsMultipleAnswers: integer("allows_multiple_answers").notNull(),
  isAnonymous: integer("is_anonymous").notNull(),
  isClosed: integer("is_closed").notNull(),
  closedUpdateId: integer("closed_update_id"),
  lastUpdateId: integer("last_update_id").notNull(),
  totalVoterCount: integer("total_voter_count").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const gbPollVotes = table(
  "gb_poll_votes",
  {
    pollId: text("poll_id").notNull(),
    voterKey: text("voter_key").notNull(),
    voterType: text("voter_type").notNull(),
    voterId: integer("voter_id").notNull(),
    optionIdsJson: text("option_ids_json").notNull(),
    lastUpdateId: integer("last_update_id").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.pollId, t.voterKey] }),
  }),
);
