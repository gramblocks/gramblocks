import { index, integer, table, text } from 'sdk/db';

/**
 * Canonical append-only Stars usage credit ledger and latest user balance snapshot (`gb_stars_credit_entries`).
 * Re-export `gbStarsCreditEntries` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsCreditEntries = table(
  'gb_stars_credit_entries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    entryKey: text('entry_key').notNull().unique(),
    telegramUserId: integer('telegram_user_id').notNull(),
    entryType: text('entry_type').notNull(),
    deltaUnits: integer('delta_units').notNull(),
    requestedUnits: integer('requested_units').notNull().default(0),
    unrecoveredUnits: integer('unrecovered_units').notNull().default(0),
    status: text('status').notNull(),
    sourceChargeId: text('source_charge_id'),
    requestId: text('request_id'),
    reason: text('reason'),
    balanceUnits: integer('balance_units').notNull().default(0),
    lifetimeCreditedUnits: integer('lifetime_credited_units').notNull().default(0),
    lifetimeConsumedUnits: integer('lifetime_consumed_units').notNull().default(0),
    lifetimeReversedUnits: integer('lifetime_reversed_units').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({ userEntries: index('idx_gb_stars_credit_entries_user_id').on(t.telegramUserId, t.id) }),
);
