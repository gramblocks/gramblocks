const hex = bytes => Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
const bytes = value => Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16))
const validSubject = value => Number.isSafeInteger(value) || (typeof value === 'string' && value.length > 0 && value.length <= 256)

/** Bind one codec to a secret 32-byte key and an application-owned purpose. */
export function createSignedTokenCodec({ subtle, key, purpose }) {
  if (!subtle || key?.byteLength !== 32 || typeof purpose !== 'string' || !purpose || purpose.length > 64) {
    throw new TypeError('Expected SubtleCrypto, a 32-byte secret, and a purpose')
  }
  let imported
  const cryptoKey = () => imported ??= subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  const data = (body, subject) => new TextEncoder().encode(JSON.stringify([purpose, subject, body]))
  return {
    /** Create a printable token bound to the given application subject. Times are epoch milliseconds. */
    async issue({ db, subject, expiresAt, now = Date.now() }) {
      if (!validSubject(subject) || !Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
        throw new TypeError('Invalid token subject or expiry')
      }
      const { nonce } = await db.get('SELECT lower(hex(randomblob(16))) AS nonce')
      const body = expiresAt + '.' + nonce
      const signature = await subtle.sign('HMAC', await cryptoKey(), data(body, subject))
      return body + '.' + hex(new Uint8Array(signature))
    },
    /** Verify the expected subject and consume the nonce exactly once. */
    async redeem({ db, token, subject, now = Date.now() }) {
      const parts = typeof token === 'string' && /^([0-9]{1,16})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(token)
      if (!parts || !validSubject(subject) || !Number.isSafeInteger(now)) return false
      const [, expires, nonce, signature] = parts
      const expiresAt = Number(expires)
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false
      if (!await subtle.verify('HMAC', await cryptoKey(), bytes(signature), data(expires + '.' + nonce, subject))) return false
      const receipt = await db.run(
        'INSERT INTO gb_signed_token_receipts (purpose, nonce, expires_at) VALUES (:purpose, :nonce, :expires) ON CONFLICT(purpose, nonce) DO NOTHING RETURNING nonce',
        { ':purpose': purpose, ':nonce': nonce, ':expires': expiresAt },
      )
      return receipt.rowsAffected === 1
    },
  }
}

/** Remove a bounded batch of receipts whose signed tokens have already expired. */
export async function pruneSignedTokenReceipts({ db, now = Date.now() }) {
  const result = await db.run(
    'DELETE FROM gb_signed_token_receipts WHERE rowid IN (SELECT rowid FROM gb_signed_token_receipts WHERE expires_at <= :now ORDER BY expires_at LIMIT 1000)',
    { ':now': now },
  )
  return result.rowsAffected
}
