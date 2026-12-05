/**
 * Scoped SQLite key-value store with absolute TTL (lazy expiry, no timers).
 *
 * Expiry is evaluated on read (expired rows are deleted) and on write (upsert
 * always publishes a fresh expires_at). Use for OAuth state/PKCE verifiers,
 * single-use handoff tokens, or any cache that must not outlive a deadline
 * across Serverless invocations.
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope Feature partition, e.g. `oauth_pkce`
 * @param {string} options.key Cache key within the scope
 * @param {unknown} options.value JSON-serializable payload
 * @param {number} options.ttlMs Lifetime from `now` in milliseconds (integer ≥ 1)
 * @param {number} [options.now]
 * @returns {Promise<{ expiresAt: number }>}
 */
export async function setKvTtl(options) {
  const { db, scope, key, value, ttlMs, now = Date.now() } = options || {};
  assertScopeKey({ db, scope, key, now });
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error("ttlMs must be a positive integer");
  const expiresAt = now + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) throw new Error("expiresAt exceeds the supported range");

  const payload = JSON.stringify(value ?? null);
  await db.run(
    `INSERT INTO gb_kv_ttl (scope, kv_key, value_json, expires_at, created_at, updated_at)
     VALUES (:scope, :key, :value, :expires_at, :now, :now)
     ON CONFLICT(scope, kv_key) DO UPDATE SET
       value_json = excluded.value_json,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    {
      ":scope": scope,
      ":key": key,
      ":value": payload,
      ":expires_at": expiresAt,
      ":now": now,
    },
  );
  return { expiresAt };
}

/**
 * Returns null when missing or expired; expired keys are removed on read.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {string} options.key
 * @param {number} [options.now]
 * @returns {Promise<{ value: unknown, expiresAt: number } | null>}
 */
export async function getKvTtl(options) {
  const { db, scope, key, now = Date.now() } = options || {};
  assertScopeKey({ db, scope, key, now });

  const row = await db.get(
    `SELECT value_json, expires_at FROM gb_kv_ttl WHERE scope = :scope AND kv_key = :key`,
    { ":scope": scope, ":key": key },
  );
  if (!row) return null;

  const expiresAt = Number(row.expires_at);
  if (expiresAt <= now) {
    await db.run(`DELETE FROM gb_kv_ttl WHERE scope = :scope AND kv_key = :key`, {
      ":scope": scope,
      ":key": key,
    });
    return null;
  }

  return {
    value: row.value_json == null ? null : JSON.parse(String(row.value_json)),
    expiresAt,
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {string} options.key
 * @returns {Promise<{ deleted: boolean }>}
 */
export async function deleteKvTtl(options) {
  const { db, scope, key } = options || {};
  assertScopeKey({ db, scope, key, now: Date.now() });
  const removed = await db.run(`DELETE FROM gb_kv_ttl WHERE scope = :scope AND kv_key = :key`, {
    ":scope": scope,
    ":key": key,
  });
  return { deleted: removed.rowsAffected > 0 };
}

/**
 * @param {{ db: SdkDb, scope: string, key: string, now: number }} input
 */
function assertScopeKey(input) {
  const { db, scope, key, now } = input;
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 128) {
    throw new Error("scope must be a non-empty string ≤ 128 chars");
  }
  if (typeof key !== "string" || key.length === 0 || key.length > 256) {
    throw new Error("key must be a non-empty string ≤ 256 chars");
  }
  if (!Number.isSafeInteger(now)) throw new Error("now must be an integer in milliseconds");
}