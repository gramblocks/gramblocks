import { table, integer, text, index } from 'sdk/db';

/**
 * Referral codes owned by community creators or affiliates.
 */
export const gbReferralCodes = table(
  'gb_referral_codes',
  {
    code: text('code').primaryKey(),
    ownerUserId: text('owner_user_id').notNull(),
    campaignKey: text('campaign_key').notNull().default('default'),
    active: integer('active').notNull().default(1),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (t) => ({idx_gb_ref_codes_owner: index('idx_gb_ref_codes_owner').on(t.ownerUserId)})
);

/**
 * Immutable first-touch referral attributions keyed by referred_user_id primary key.
 */
export const gbReferralAttributions = table(
  'gb_referral_attributions',
  {
    referredUserId: text('referred_user_id').primaryKey(),
    referrerUserId: text('referrer_user_id').notNull(),
    code: text('code').notNull(),
    campaignKey: text('campaign_key').notNull(),
    attributedAtMs: integer('attributed_at_ms').notNull(),
  },
  (t) => ({idx_gb_ref_attr_referrer: index('idx_gb_ref_attr_referrer').on(t.referrerUserId, t.attributedAtMs)})
);
