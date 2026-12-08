import { table, text, integer, primaryKey, index } from 'sdk/db'
export const gbSignedTokenReceipts = table('gb_signed_token_receipts', {
  purpose: text('purpose').notNull(),
  nonce: text('nonce').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.purpose, t.nonce] }),
  expiry: index('idx_gb_signed_token_expiry').on(t.expiresAt),
}))
