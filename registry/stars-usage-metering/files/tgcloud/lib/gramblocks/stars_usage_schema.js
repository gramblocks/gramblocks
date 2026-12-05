import { integer, table, text } from 'sdk/db';

/**
 * Account-level Stars usage credit balances (`gb_stars_credit_accounts`).
 * Re-export `gbStarsCreditAccounts` and `gbStarsCreditEntries` from `tgcloud/schema.js`
 * before running `npx tgcloud migrate`.
 */
export const gbStarsCreditAccounts = table('gb_stars_credit_accounts', {
  telegramUserId: integer('telegram_user_id').primaryKey(),
  balanceUnits: integer('balance_units').notNull().default(0),
  lifetimeCreditedUnits: integer('lifetime_credited_units').notNull().default(0),
  lifetimeConsumedUnits: integer('lifetime_consumed_units').notNull().default(0),
  lifetimeReversedUnits: integer('lifetime_reversed_units').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * Idempotent credit/debit/reversal ledger entries (`gb_stars_credit_entries`).
 */
export const gbStarsCreditEntries = table('gb_stars_credit_entries', {
  entryKey: text('entry_key').primaryKey(),
  telegramUserId: integer('telegram_user_id').notNull(),
  entryType: text('entry_type').notNull(),
  deltaUnits: integer('delta_units').notNull(),
  status: text('status').notNull(),
  sourceChargeId: text('source_charge_id'),
  requestId: text('request_id'),
  reason: text('reason'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
