function validSku(sku) {
  return typeof sku === 'string' && sku.length > 0 && sku.length <= 128
}

/** Set total capacity, including units already committed. */
export async function setSkuCapacity({ db, sku, capacity }) {
  if (!validSku(sku) || !Number.isSafeInteger(capacity) || capacity < 0) throw new TypeError('Invalid SKU capacity')
  await db.run(
    'INSERT INTO gb_sku_stock (sku, capacity) VALUES (:sku, :capacity) ON CONFLICT(sku) DO UPDATE SET capacity = excluded.capacity',
    { ':sku': sku, ':capacity': capacity },
  )
}

/** Reserve inventory once for an order and SKU. Expired holds cease blocking new orders. */
export async function holdSku({ db, sku, orderId, quantity, expiresAt, now = Date.now() }) {
  if (!validSku(sku) || !validSku(orderId) || !Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new TypeError('Invalid inventory hold')
  const result = await db.run(
    "INSERT INTO gb_sku_holds (sku, order_id, quantity, expires_at, status) SELECT :sku, :order, :quantity, :expires, 'held' " +
    "FROM gb_sku_stock s WHERE s.sku = :sku AND s.capacity >= :quantity + COALESCE((SELECT SUM(quantity) FROM gb_sku_holds h " +
    "WHERE h.sku = s.sku AND (h.status = 'committed' OR (h.status = 'held' AND h.expires_at > :now))), 0) " +
    'ON CONFLICT(sku, order_id) DO NOTHING RETURNING *',
    { ':sku': sku, ':order': orderId, ':quantity': quantity, ':expires': expiresAt, ':now': now },
  )
  const row = result.rows[0] ?? await db.get('SELECT * FROM gb_sku_holds WHERE sku = :sku AND order_id = :order',
    { ':sku': sku, ':order': orderId })
  if (!row) return { outcome: 'unavailable' }
  if (row.quantity !== quantity || row.expires_at !== expiresAt) return { outcome: 'conflict' }
  return { outcome: row.status === 'held' && row.expires_at <= now ? 'expired' : row.status, created: result.rowsAffected === 1 }
}

/** Commit a live hold or release a held order after cancellation. */
export async function resolveSkuHold({ db, sku, orderId, commit, now = Date.now() }) {
  if (!validSku(sku) || !validSku(orderId) || typeof commit !== 'boolean') throw new TypeError('Invalid hold resolution')
  const outcome = commit ? 'committed' : 'released'
  const result = await db.run(
    "UPDATE gb_sku_holds SET status = :status WHERE sku = :sku AND order_id = :order AND status = 'held' " +
    'AND (:commit = 0 OR expires_at > :now) RETURNING status',
    { ':sku': sku, ':order': orderId, ':status': outcome, ':commit': Number(commit), ':now': now },
  )
  if (result.rowsAffected) return true
  const row = await db.get('SELECT status FROM gb_sku_holds WHERE sku = :sku AND order_id = :order', { ':sku': sku, ':order': orderId })
  return row?.status === outcome
}
