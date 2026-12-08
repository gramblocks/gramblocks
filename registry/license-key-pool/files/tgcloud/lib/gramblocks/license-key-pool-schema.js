import { table, text, integer, uniqueIndex, index } from 'sdk/db'
export const gbLicenseKeys = table('gb_license_keys', {
  sku: text('sku').notNull(),
  licenseKey: text('license_key').primaryKey().notNull(),
  orderId: text('order_id'),
  revoked: integer('revoked').notNull(),
}, t => ({
  assignment: uniqueIndex('idx_gb_license_key_assignment').on(t.sku, t.orderId),
  stock: index('idx_gb_license_key_stock').on(t.sku, t.revoked, t.orderId),
}))
