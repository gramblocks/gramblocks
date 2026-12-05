import { integer, table, text } from 'sdk/db';

/**
 * Server-authoritative Stars entitlement read model (`gb_stars_entitlements`).
 * Re-export `gbStarsEntitlements` from `tgcloud/schema.js` before running `npx tgcloud migrate`.
 */
export const gbStarsEntitlements = table('gb_stars_entitlements', {
  entitlementKey: text('entitlement_key').primaryKey(),
  telegramUserId: integer('telegram_user_id').notNull(),
  entitlementId: text('entitlement_id').notNull(),
  sourceChargeId: text('source_charge_id').notNull(),
  rootChargeId: text('root_charge_id').notNull(),
  sourceOrderId: text('source_order_id').notNull(),
  status: text('status').notNull(),
  grantedAt: integer('granted_at').notNull(),
  expiresAt: integer('expires_at'),
  revokedAt: integer('revoked_at'),
  revokeReason: text('revoke_reason'),
  updatedAt: integer('updated_at').notNull(),
});
