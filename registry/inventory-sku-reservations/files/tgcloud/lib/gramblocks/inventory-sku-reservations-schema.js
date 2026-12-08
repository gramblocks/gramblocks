import { table, text, integer, primaryKey, index } from 'sdk/db'
export const gbSkuStock = table('gb_sku_stock', {
  sku: text('sku').primaryKey().notNull(),
  capacity: integer('capacity').notNull(),
})
export const gbSkuHolds = table('gb_sku_holds', {
  sku: text('sku').notNull(),
  orderId: text('order_id').notNull(),
  quantity: integer('quantity').notNull(),
  expiresAt: integer('expires_at').notNull(),
  status: text('status').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.sku, t.orderId] }),
  active: index('idx_gb_sku_holds_active').on(t.sku, t.status, t.expiresAt),
}))
