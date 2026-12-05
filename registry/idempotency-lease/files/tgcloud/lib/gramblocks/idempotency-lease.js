/**
 * Scoped idempotency receipts with leases and an honest commit boundary.
 *
 * beginIdempotencyLease reserves work. Side effects must run only while the
 * caller holds the lease. commitIdempotencyLease stores the durable receipt;
 * until commit, a replay may reclaim an expired lease and redo work. This is
 * intentional at-least-once until commit — do not treat begin as completion.
 *
 * Telegram use: Stars pre_checkout / successful_payment callbacks, update_id
 * dedupe across overlapping deliveries, Mini App RPC mutations.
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
 * @param {string} options.scope Feature partition, e.g. `pre_checkout`
 * @param {string} options.key Idempotency key from Telegram (payment_charge_id, update_id, client request id)
 * @param {string} options.owner Opaque worker id for this invocation
 * @param {number} options.leaseMs Lease duration (≥ 1)
 * @param {number} [options.now]
 * @returns {Promise<{ outcome: 'acquired' | 'committed' | 'in_flight', result?: unknown, leaseExpiresAt?: number }>}
 */
export async function beginIdempotencyLease(options) {
  const { db, scope, key, owner, leaseMs, now = Date.now() } = options || {};
  assertCommon({ db, scope, key });
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 128) {
    throw new Error("owner must be a non-empty string ≤ 128 chars");
  }
  if (!Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("leaseMs must be a positive integer");

  const expires = now + leaseMs;
  const inserted = await db.run(
    `INSERT INTO gb_idempotency (
       scope, idem_key, status, lease_owner, lease_expires_at, result_json, created_at, updated_at
     ) VALUES (
       :scope, :key, 'leased', :owner, :expires, NULL, :now, :now
     )
     ON CONFLICT(scope, idem_key) DO NOTHING
     RETURNING status, result_json, lease_expires_at`,
    {
      ":scope": scope,
      ":key": key,
      ":owner": owner,
      ":expires": expires,
      ":now": now,
    },
  );

  if (inserted.rowsAffected > 0) {
    return { outcome: "acquired", leaseExpiresAt: expires };
  }

  const existing = await db.get(
    `SELECT status, lease_owner, lease_expires_at, result_json
     FROM gb_idempotency WHERE scope = :scope AND idem_key = :key`,
    { ":scope": scope, ":key": key },
  );
  if (!existing) {
    throw new Error("idempotency row missing after conflict");
  }
  if (existing.status === "committed") {
    return {
      outcome: "committed",
      result: existing.result_json == null ? null : JSON.parse(String(existing.result_json)),
    };
  }

  const leaseExpired =
    existing.status === "leased" &&
    (existing.lease_expires_at == null || Number(existing.lease_expires_at) <= now);

  if (leaseExpired || existing.status === "aborted") {
    const stolen = await db.run(
      `UPDATE gb_idempotency
       SET status = 'leased',
           lease_owner = :owner,
           lease_expires_at = :expires,
           result_json = NULL,
           updated_at = :now
       WHERE scope = :scope AND idem_key = :key
         AND (
           status = 'aborted'
           OR (status = 'leased' AND (lease_expires_at IS NULL OR lease_expires_at <= :now))
         )
       RETURNING status, lease_expires_at`,
      {
        ":owner": owner,
        ":expires": expires,
        ":now": now,
        ":scope": scope,
        ":key": key,
      },
    );
    if (stolen.rowsAffected > 0) {
      return { outcome: "acquired", leaseExpiresAt: expires };
    }
  }

  return { outcome: "in_flight", leaseExpiresAt: Number(existing.lease_expires_at ?? 0) };
}

/**
 * Commit boundary: only the lease owner may publish a durable receipt.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {string} options.key
 * @param {string} options.owner
 * @param {unknown} [options.result] JSON-serializable receipt payload
 * @param {number} [options.now]
 */
export async function commitIdempotencyLease(options) {
  const { db, scope, key, owner, result = null, now = Date.now() } = options || {};
  assertCommon({ db, scope, key });
  if (typeof owner !== "string" || owner.length === 0) throw new Error("owner is required");

  const payload = JSON.stringify(result);
  const updated = await db.run(
    `UPDATE gb_idempotency
     SET status = 'committed',
         result_json = :result,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = :now
     WHERE scope = :scope AND idem_key = :key
       AND status = 'leased' AND lease_owner = :owner
     RETURNING status, result_json`,
    {
      ":result": payload,
      ":now": now,
      ":scope": scope,
      ":key": key,
      ":owner": owner,
    },
  );

  if (updated.rowsAffected === 0) {
    const row = await db.get(
      `SELECT status, lease_owner, result_json FROM gb_idempotency WHERE scope = :scope AND idem_key = :key`,
      { ":scope": scope, ":key": key },
    );
    if (row?.status === "committed") {
      return {
        outcome: "already_committed",
        result: row.result_json == null ? null : JSON.parse(String(row.result_json)),
      };
    }
    return { outcome: "rejected", reason: "not_lease_owner_or_missing" };
  }

  return {
    outcome: "committed",
    result: result,
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {string} options.key
 * @param {string} options.owner
 * @param {number} [options.now]
 */
export async function abortIdempotencyLease(options) {
  const { db, scope, key, owner, now = Date.now() } = options || {};
  assertCommon({ db, scope, key });
  const updated = await db.run(
    `UPDATE gb_idempotency
     SET status = 'aborted', lease_owner = NULL, lease_expires_at = NULL, updated_at = :now
     WHERE scope = :scope AND idem_key = :key AND status = 'leased' AND lease_owner = :owner`,
    { ":now": now, ":scope": scope, ":key": key, ":owner": owner },
  );
  return { aborted: updated.rowsAffected > 0 };
}

/**
 * @param {{ db: SdkDb, scope: string, key: string }} input
 */
function assertCommon(input) {
  const { db, scope, key } = input;
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 128) {
    throw new Error("scope must be a non-empty string ≤ 128 chars");
  }
  if (typeof key !== "string" || key.length === 0 || key.length > 256) {
    throw new Error("key must be a non-empty string ≤ 256 chars");
  }
}
