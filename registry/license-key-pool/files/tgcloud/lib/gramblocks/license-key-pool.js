function requireId(value, max = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TypeError('Invalid license inventory value')
}

/** Load one license. An existing key is never reset. */
export async function addLicenseKey({ db, sku, key }) {
  requireId(sku)
  requireId(key, 256)
  const added = await db.run(
    'INSERT INTO gb_license_keys (sku, license_key, revoked) VALUES (:sku, :key, 0) ON CONFLICT(license_key) DO NOTHING RETURNING license_key',
    { ':sku': sku, ':key': key },
  )
  return added.rowsAffected > 0
}

/** Atomically assign an available key, or return the already assigned key for this order. */
export async function claimLicenseKey({ db, sku, orderId }) {
  requireId(sku)
  requireId(orderId)
  const params = { ':sku': sku, ':order': orderId }
  const claim = await db.run(
    'UPDATE gb_license_keys SET order_id = :order WHERE license_key = (SELECT license_key FROM gb_license_keys ' +
    'WHERE sku = :sku AND order_id IS NULL AND revoked = 0 ORDER BY license_key LIMIT 1) ' +
    'AND NOT EXISTS (SELECT 1 FROM gb_license_keys WHERE sku = :sku AND order_id = :order) RETURNING license_key',
    params,
  )
  if (claim.rowsAffected) return claim.rows[0].license_key
  const prior = await db.get('SELECT license_key FROM gb_license_keys WHERE sku = :sku AND order_id = :order AND revoked = 0', params)
  return prior?.license_key ?? null
}

/** Revoke an assignment without returning its key to inventory. */
export async function revokeLicenseKey({ db, sku, orderId }) {
  requireId(sku)
  requireId(orderId)
  const changed = await db.run(
    'UPDATE gb_license_keys SET revoked = 1 WHERE sku = :sku AND order_id = :order AND revoked = 0 RETURNING order_id',
    { ':sku': sku, ':order': orderId },
  )
  return changed.rowsAffected > 0
}
