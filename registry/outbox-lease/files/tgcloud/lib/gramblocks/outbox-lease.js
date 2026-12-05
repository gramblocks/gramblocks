/**
 * Outbox leases with fencing tokens for at-least-once Bot API side effects.
 *
 * Enqueue work, claim with a lease + monotonically increasing fence, then
 * complete/fail only with that fence. Expired leases can be reclaimed by
 * another worker (at-least-once). No scheduled jobs — the caller drives claim
 * from an update handler, endpoint, or explicit drain call.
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
 * @param {string} options.topic
 * @param {unknown} options.payload
 * @param {number} [options.availableAt]
 * @param {number} [options.now]
 */
export async function enqueueOutbox(options) {
  const { db, topic, payload, availableAt, now = Date.now() } = options || {};
  assertDb(db);
  if (typeof topic !== "string" || !topic || topic.length > 128) throw new Error("invalid topic");
  assertTimestamp(now);
  assertTimestamp(availableAt ?? now);
  const serialized = JSON.stringify(payload ?? {});
  if (typeof serialized !== "string") throw new Error("payload must be JSON-serializable");
  const result = await db.run(
    `INSERT INTO gb_outbox (
       topic, payload_json, status, lease_owner, lease_expires_at, fence, attempts, available_at, created_at
     ) VALUES (
       :topic, :payload, 'pending', NULL, NULL, 0, 0, :available_at, :now
     )
     RETURNING id, fence, status`,
    {
      ":topic": topic,
      ":payload": serialized,
      ":available_at": availableAt ?? now,
      ":now": now,
    },
  );
  const row = result.rows[0];
  return { id: Number(row.id), fence: Number(row.fence), status: String(row.status) };
}

/**
 * Claim the next available row for a topic (or any topic when omitted).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.owner
 * @param {number} options.leaseMs
 * @param {string} [options.topic]
 * @param {number} [options.now]
 */
export async function claimOutbox(options) {
  const { db, owner, leaseMs, topic, now = Date.now() } = options || {};
  assertDb(db);
  assertOwner(owner);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("leaseMs must be a positive integer");
  if (topic != null && (typeof topic !== "string" || topic.length > 128)) throw new Error("invalid topic");

  const expires = now + leaseMs;
  assertTimestamp(now);
  assertTimestamp(expires);
  const claimed = await db.run(
    `UPDATE gb_outbox
     SET status = 'leased',
         lease_owner = :owner,
         lease_expires_at = :expires,
         fence = fence + 1,
         attempts = attempts + 1
     WHERE id = (
       SELECT id FROM gb_outbox
       WHERE (:topic IS NULL OR topic = :topic)
         AND available_at <= :now
         AND (status = 'pending' OR (status = 'leased' AND lease_expires_at <= :now))
       ORDER BY id ASC LIMIT 1
     )
     RETURNING id, topic, payload_json, fence, attempts, lease_expires_at`,
    {
      ":owner": owner,
      ":expires": expires,
      ":topic": topic || null,
      ":now": now,
    },
  );

  if (claimed.rowsAffected === 0 || !claimed.rows[0]) {
    return null;
  }

  const row = claimed.rows[0];
  return {
    id: Number(row.id),
    topic: String(row.topic),
    payload: JSON.parse(String(row.payload_json)),
    fence: Number(row.fence),
    attempts: Number(row.attempts),
    leaseExpiresAt: Number(row.lease_expires_at),
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 * @param {string} options.owner
 * @param {number} options.fence
 */
export async function completeOutbox(options) {
  const { db, id, owner, fence } = options || {};
  assertDb(db);
  assertLease(id, owner, fence);
  const updated = await db.run(
    `UPDATE gb_outbox
     SET status = 'done', lease_owner = NULL, lease_expires_at = NULL
     WHERE id = :id AND status = 'leased' AND lease_owner = :owner AND fence = :fence`,
    { ":id": id, ":owner": owner, ":fence": fence },
  );
  return { completed: updated.rowsAffected > 0 };
}

/**
 * Release a leased row back to pending (or delay via availableAt).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 * @param {string} options.owner
 * @param {number} options.fence
 * @param {number} [options.availableAt]
 * @param {number} [options.now]
 */
export async function failOutbox(options) {
  const { db, id, owner, fence, availableAt, now = Date.now() } = options || {};
  assertDb(db);
  assertLease(id, owner, fence);
  assertTimestamp(availableAt ?? now);
  const updated = await db.run(
    `UPDATE gb_outbox
     SET status = 'pending',
         lease_owner = NULL,
         lease_expires_at = NULL,
         available_at = :available_at
     WHERE id = :id AND status = 'leased' AND lease_owner = :owner AND fence = :fence`,
    {
      ":available_at": availableAt ?? now,
      ":id": id,
      ":owner": owner,
      ":fence": fence,
    },
  );
  return { requeued: updated.rowsAffected > 0 };
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function") {
    throw new Error("db.run is required");
  }
}

function assertTimestamp(value) {
  if (!Number.isSafeInteger(value)) throw new Error("timestamp must be an integer in milliseconds");
}

function assertOwner(owner) {
  if (typeof owner !== "string" || !owner || owner.length > 128) throw new Error("invalid owner");
}

function assertLease(id, owner, fence) {
  assertOwner(owner);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(fence) || fence < 1) {
    throw new Error("id and fence must be positive integers");
  }
}
