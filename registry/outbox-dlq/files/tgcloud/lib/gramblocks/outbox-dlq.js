/**
 * Dead-letter queue and retry-cap quarantine for `outbox-lease`.
 *
 * Rows that reach or exceed their retry cap are atomically fenced out of
 * `gb_outbox` (`status = 'quarantined'`) and recorded in `gb_outbox_dlq`.
 * Quarantined rows are never claimed again automatically; only an explicit
 * operator call to `requeueOutboxDlq` resets `attempts = 0` and restores the
 * row to `'pending'`.
 */
import { claimOutbox } from "./outbox-lease.js";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_SWEEP_LIMIT = 100;
const MAX_SWEEP_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_ERROR_CHARS = 4000;
const VALID_DLQ_STATUSES = new Set(["quarantined", "requeued", "discarded"]);

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * Quarantine any claimable rows at or past the retry cap, then claim the next
 * eligible outbox row using `outbox-lease`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.owner
 * @param {number} options.leaseMs
 * @param {number} [options.maxAttempts]
 * @param {number} [options.maxRetries]
 * @param {string} [options.topic]
 * @param {number} [options.now]
 * @param {number} [options.sweepLimit=100]
 * @param {string} [options.reason='retry_cap_exceeded']
 */
export async function claimOutboxWithDlq(options) {
  const {
    db,
    owner,
    leaseMs,
    maxAttempts,
    maxRetries,
    topic,
    now = Date.now(),
    sweepLimit = DEFAULT_SWEEP_LIMIT,
    reason = "retry_cap_exceeded",
  } = options || {};
  assertDb(db);
  assertOwner(owner);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new Error("leaseMs must be a positive integer");
  }
  if (topic != null && (typeof topic !== "string" || !topic || topic.length > 128)) {
    throw new Error("invalid topic");
  }
  assertTimestamp(now);
  const cap = resolveMaxAttempts({ maxAttempts, maxRetries });

  // Sweep exhausted claimable rows in bounded passes until a claimable row is under the cap or queue empties.
  for (let pass = 0; pass < 10; pass++) {
    const swept = await sweepOutboxDlq({
      db,
      maxAttempts: cap,
      topic,
      now,
      limit: sweepLimit,
      quarantinedBy: owner,
      reason,
    });

    const job = await claimOutbox({ db, owner, leaseMs, topic, now });
    if (!job) {
      if (swept.quarantinedCount < sweepLimit) return null;
      continue;
    }

    if (job.attempts <= cap) {
      return job;
    }

    // Defensive guard if a concurrent update or lowered cap yielded an over-cap row.
    await quarantineOutbox({
      db,
      id: job.id,
      owner,
      fence: job.fence,
      reason,
      now,
    });
  }

  return null;
}

/**
 * Release a failed lease back to `'pending'` when under the retry cap, or
 * quarantine it into `gb_outbox_dlq` once it reaches/exceeds the cap.
 *
 * Uses the caller's fencing token so a stale worker after reclaim cannot
 * mutate or quarantine the row.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 * @param {string} options.owner
 * @param {number} options.fence
 * @param {number} [options.maxAttempts]
 * @param {number} [options.maxRetries]
 * @param {unknown} [options.error]
 * @param {string} [options.reason='retry_cap_exceeded']
 * @param {number} [options.availableAt]
 * @param {number} [options.now]
 */
export async function failOrQuarantineOutbox(options) {
  const {
    db,
    id,
    owner,
    fence,
    maxAttempts,
    maxRetries,
    error,
    reason = "retry_cap_exceeded",
    availableAt,
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertLease(id, owner, fence);
  assertTimestamp(now);
  assertTimestamp(availableAt ?? now);
  assertReason(reason);
  const cap = resolveMaxAttempts({ maxAttempts, maxRetries });

  const requeued = await db.run(
    `UPDATE gb_outbox
     SET status = 'pending',
         lease_owner = NULL,
         lease_expires_at = NULL,
         available_at = :available_at
     WHERE id = :id
       AND status = 'leased'
       AND lease_owner = :owner
       AND fence = :fence
       AND attempts < :max_attempts
     RETURNING id, attempts, fence`,
    {
      ":available_at": availableAt ?? now,
      ":id": id,
      ":owner": owner,
      ":fence": fence,
      ":max_attempts": cap,
    },
  );

  if (requeued.rowsAffected > 0 && requeued.rows[0]) {
    const row = requeued.rows[0];
    return {
      outcome: "requeued",
      requeued: true,
      quarantined: false,
      outboxId: Number(row.id),
      attempts: Number(row.attempts),
      fence: Number(row.fence),
    };
  }

  const quarantined = await db.run(
    `UPDATE gb_outbox
     SET status = 'quarantined',
         lease_owner = NULL,
         lease_expires_at = NULL,
         fence = fence + 1
     WHERE id = :id
       AND status = 'leased'
       AND lease_owner = :owner
       AND fence = :fence
       AND attempts >= :max_attempts
     RETURNING id, topic, payload_json, fence, attempts, created_at`,
    {
      ":id": id,
      ":owner": owner,
      ":fence": fence,
      ":max_attempts": cap,
    },
  );

  if (quarantined.rowsAffected === 0 || !quarantined.rows[0]) {
    return {
      outcome: "stale",
      requeued: false,
      quarantined: false,
      outboxId: id,
    };
  }

  const outboxRow = quarantined.rows[0];
  const dlqRow = await insertDlqRecord({
    db,
    outboxRow,
    reason,
    lastError: serializeError(error),
    quarantinedBy: owner,
    now,
  });

  return {
    outcome: "quarantined",
    requeued: false,
    quarantined: true,
    dlqId: dlqRow.id,
    outboxId: dlqRow.outboxId,
    attempts: dlqRow.attempts,
    fence: dlqRow.fence,
  };
}

/**
 * Unconditionally quarantine a currently leased outbox row using its fencing
 * token (e.g. for a terminal delivery error).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.id
 * @param {string} options.owner
 * @param {number} options.fence
 * @param {unknown} [options.error]
 * @param {string} [options.reason='manual']
 * @param {number} [options.now]
 */
export async function quarantineOutbox(options) {
  const {
    db,
    id,
    owner,
    fence,
    error,
    reason = "manual",
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertLease(id, owner, fence);
  assertTimestamp(now);
  assertReason(reason);

  const quarantined = await db.run(
    `UPDATE gb_outbox
     SET status = 'quarantined',
         lease_owner = NULL,
         lease_expires_at = NULL,
         fence = fence + 1
     WHERE id = :id
       AND status = 'leased'
       AND lease_owner = :owner
       AND fence = :fence
     RETURNING id, topic, payload_json, fence, attempts, created_at`,
    {
      ":id": id,
      ":owner": owner,
      ":fence": fence,
    },
  );

  if (quarantined.rowsAffected === 0 || !quarantined.rows[0]) {
    return { quarantined: false, reason: "stale_or_missing", outboxId: id };
  }

  const dlqRow = await insertDlqRecord({
    db,
    outboxRow: quarantined.rows[0],
    reason,
    lastError: serializeError(error),
    quarantinedBy: owner,
    now,
  });

  return {
    quarantined: true,
    dlqId: dlqRow.id,
    outboxId: dlqRow.outboxId,
    attempts: dlqRow.attempts,
    fence: dlqRow.fence,
  };
}

/**
 * Quarantine claimable (`pending` or expired `leased`) rows that have already
 * reached or exceeded `maxAttempts`, and repair any orphaned `'quarantined'`
 * outbox rows missing a corresponding `gb_outbox_dlq` entry.
 *
 * Active unexpired leases (`lease_expires_at > now`) are left untouched.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.maxAttempts]
 * @param {number} [options.maxRetries]
 * @param {string} [options.topic]
 * @param {number} [options.now]
 * @param {number} [options.limit=100]
 * @param {string} [options.quarantinedBy='sweep']
 * @param {string} [options.reason='retry_cap_exceeded']
 */
export async function sweepOutboxDlq(options) {
  const {
    db,
    maxAttempts,
    maxRetries,
    topic,
    now = Date.now(),
    limit = DEFAULT_SWEEP_LIMIT,
    quarantinedBy = "sweep",
    reason = "retry_cap_exceeded",
  } = options || {};
  assertDb(db);
  assertTimestamp(now);
  assertOwner(quarantinedBy);
  assertReason(reason);
  if (topic != null && (typeof topic !== "string" || !topic || topic.length > 128)) {
    throw new Error("invalid topic");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SWEEP_LIMIT) {
    throw new Error(`limit must be an integer 1..${MAX_SWEEP_LIMIT}`);
  }
  const cap = resolveMaxAttempts({ maxAttempts, maxRetries });

  // Step 1: Repair any orphaned quarantined rows whose DLQ insert failed previously.
  const orphans = await db.all(
    `SELECT o.id, o.topic, o.payload_json, o.fence, o.attempts, o.created_at
     FROM gb_outbox o
     WHERE o.status = 'quarantined'
       AND (:topic IS NULL OR o.topic = :topic)
       AND NOT EXISTS (
         SELECT 1 FROM gb_outbox_dlq d
         WHERE d.outbox_id = o.id AND d.status = 'quarantined'
       )
     ORDER BY o.id ASC
     LIMIT :limit`,
    { ":topic": topic || null, ":limit": limit },
  );

  let repairedCount = 0;
  for (const orphan of orphans) {
    const inserted = await insertDlqRecord({
      db,
      outboxRow: orphan,
      reason: "orphaned_quarantine",
      lastError: null,
      quarantinedBy,
      now,
      ignoreConflict: true,
    });
    if (inserted) repairedCount += 1;
  }

  // Step 2: Quarantine exhausted pending or expired-lease rows.
  const candidates = await db.all(
    `SELECT id
     FROM gb_outbox
     WHERE (:topic IS NULL OR topic = :topic)
       AND attempts >= :max_attempts
       AND (status = 'pending' OR (status = 'leased' AND lease_expires_at <= :now))
     ORDER BY id ASC
     LIMIT :limit`,
    {
      ":topic": topic || null,
      ":max_attempts": cap,
      ":now": now,
      ":limit": limit,
    },
  );

  const quarantined = [];
  for (const candidate of candidates) {
    const updated = await db.run(
      `UPDATE gb_outbox
       SET status = 'quarantined',
           lease_owner = NULL,
           lease_expires_at = NULL,
           fence = fence + 1
       WHERE id = :id
         AND attempts >= :max_attempts
         AND (status = 'pending' OR (status = 'leased' AND lease_expires_at <= :now))
       RETURNING id, topic, payload_json, fence, attempts, created_at`,
      {
        ":id": Number(candidate.id),
        ":max_attempts": cap,
        ":now": now,
      },
    );

    if (updated.rowsAffected === 0 || !updated.rows[0]) continue;
    const dlqRow = await insertDlqRecord({
      db,
      outboxRow: updated.rows[0],
      reason,
      lastError: null,
      quarantinedBy,
      now,
    });
    if (dlqRow) quarantined.push(dlqRow);
  }

  return {
    quarantinedCount: quarantined.length,
    repairedCount,
    quarantined,
  };
}

/**
 * Explicitly requeue a quarantined DLQ entry back into `gb_outbox` with
 * `attempts = 0` and `status = 'pending'`.
 *
 * Only one concurrent caller can win the transition from `'quarantined'` to
 * `'requeued'`. Already-requeued or discarded entries are rejected.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.id] DLQ entry id (`gb_outbox_dlq.id`)
 * @param {number} [options.outboxId] Outbox row id (`gb_outbox.id`)
 * @param {string | null} [options.operatorId]
 * @param {number} [options.availableAt]
 * @param {number} [options.now]
 */
export async function requeueOutboxDlq(options) {
  const {
    db,
    id,
    outboxId,
    operatorId = null,
    availableAt,
    now = Date.now(),
  } = options || {};
  assertDb(db);
  assertTargetIds({ id, outboxId });
  assertOptionalOperator(operatorId);
  assertTimestamp(now);
  const dueAt = availableAt ?? now;
  assertTimestamp(dueAt);

  const { whereClause, params } = buildTargetWhere({ id, outboxId });
  const claimedDlq = await db.run(
    `UPDATE gb_outbox_dlq
     SET status = 'requeued',
         requeued_at = :now,
         requeued_by = :operator_id
     WHERE ${whereClause} AND status = 'quarantined'
     RETURNING id, outbox_id, topic, fence`,
    {
      ...params,
      ":now": now,
      ":operator_id": operatorId,
    },
  );

  if (claimedDlq.rowsAffected === 0 || !claimedDlq.rows[0]) {
    const existing = await findTargetRow(db, { id, outboxId });
    return {
      requeued: false,
      reason: classifyInactiveStatus(existing),
    };
  }

  const dlqRow = claimedDlq.rows[0];
  const dlqId = Number(dlqRow.id);
  const targetOutboxId = Number(dlqRow.outbox_id);

  let updatedOutbox;
  try {
    updatedOutbox = await db.run(
      `UPDATE gb_outbox
       SET status = 'pending',
           lease_owner = NULL,
           lease_expires_at = NULL,
           attempts = 0,
           available_at = :available_at,
           fence = fence + 1
       WHERE id = :outbox_id AND status = 'quarantined'
       RETURNING id, fence, attempts, status`,
      {
        ":available_at": dueAt,
        ":outbox_id": targetOutboxId,
      },
    );
  } catch (err) {
    await db.run(
      `UPDATE gb_outbox_dlq
       SET status = 'quarantined', requeued_at = NULL, requeued_by = NULL
       WHERE id = :id AND status = 'requeued'`,
      { ":id": dlqId },
    );
    throw err;
  }

  if (updatedOutbox.rowsAffected === 0 || !updatedOutbox.rows[0]) {
    await db.run(
      `UPDATE gb_outbox_dlq
       SET status = 'quarantined', requeued_at = NULL, requeued_by = NULL
       WHERE id = :id AND status = 'requeued'`,
      { ":id": dlqId },
    );
    return {
      requeued: false,
      reason: "outbox_row_not_quarantined",
    };
  }

  const outboxRow = updatedOutbox.rows[0];
  return {
    requeued: true,
    dlqId,
    outboxId: Number(outboxRow.id),
    topic: String(dlqRow.topic),
    fence: Number(outboxRow.fence),
    attempts: Number(outboxRow.attempts),
    availableAt: dueAt,
    requeuedAt: now,
    requeuedBy: operatorId,
  };
}

/**
 * Explicitly discard a quarantined DLQ entry so it stays closed and out of the
 * active `'quarantined'` queue without requeuing.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.id]
 * @param {number} [options.outboxId]
 * @param {string | null} [options.operatorId]
 * @param {number} [options.now]
 */
export async function discardOutboxDlq(options) {
  const { db, id, outboxId, operatorId = null, now = Date.now() } = options || {};
  assertDb(db);
  assertTargetIds({ id, outboxId });
  assertOptionalOperator(operatorId);
  assertTimestamp(now);

  const { whereClause, params } = buildTargetWhere({ id, outboxId });
  const discarded = await db.run(
    `UPDATE gb_outbox_dlq
     SET status = 'discarded',
         discarded_at = :now,
         discarded_by = :operator_id
     WHERE ${whereClause} AND status = 'quarantined'
     RETURNING id, outbox_id, topic`,
    {
      ...params,
      ":now": now,
      ":operator_id": operatorId,
    },
  );

  if (discarded.rowsAffected === 0 || !discarded.rows[0]) {
    const existing = await findTargetRow(db, { id, outboxId });
    return {
      discarded: false,
      reason: classifyInactiveStatus(existing),
    };
  }

  const row = discarded.rows[0];
  const targetOutboxId = Number(row.outbox_id);
  await db.run(
    `UPDATE gb_outbox
     SET status = 'discarded', lease_owner = NULL, lease_expires_at = NULL
     WHERE id = :outbox_id AND status = 'quarantined'`,
    { ":outbox_id": targetOutboxId },
  );

  return {
    discarded: true,
    dlqId: Number(row.id),
    outboxId: targetOutboxId,
    topic: String(row.topic),
    discardedAt: now,
    discardedBy: operatorId,
  };
}

/**
 * List DLQ entries, defaulting to active `'quarantined'` rows.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} [options.topic]
 * @param {'quarantined' | 'requeued' | 'discarded' | 'all'} [options.status='quarantined']
 * @param {number} [options.limit=50]
 * @param {number} [options.afterId]
 */
export async function listOutboxDlq(options) {
  const {
    db,
    topic,
    status = "quarantined",
    limit = DEFAULT_LIST_LIMIT,
    afterId = 0,
  } = options || {};
  assertDb(db);
  if (status !== "all" && !VALID_DLQ_STATUSES.has(status)) {
    throw new Error("status must be quarantined, requeued, discarded, or all");
  }
  if (topic != null && (typeof topic !== "string" || !topic || topic.length > 128)) {
    throw new Error("invalid topic");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new Error(`limit must be an integer 1..${MAX_LIST_LIMIT}`);
  }
  if (!Number.isSafeInteger(afterId) || afterId < 0) {
    throw new Error("afterId must be a non-negative integer");
  }

  const rows = await db.all(
    `SELECT id, outbox_id, topic, payload_json, status, attempts, fence, reason,
            last_error, quarantined_by, quarantined_at, requeued_at, requeued_by,
            discarded_at, discarded_by, outbox_created_at
     FROM gb_outbox_dlq
     WHERE (:status IS NULL OR status = :status)
       AND (:topic IS NULL OR topic = :topic)
       AND id > :after_id
     ORDER BY id ASC
     LIMIT :limit`,
    {
      ":status": status === "all" ? null : status,
      ":topic": topic || null,
      ":after_id": afterId,
      ":limit": limit,
    },
  );

  return rows.map(mapDlqRow);
}

/**
 * Fetch one DLQ entry by DLQ `id` or latest entry by `outboxId`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.id]
 * @param {number} [options.outboxId]
 */
export async function getOutboxDlq(options) {
  const { db, id, outboxId } = options || {};
  assertDb(db);
  assertTargetIds({ id, outboxId });
  const row = await findTargetRow(db, { id, outboxId });
  return row ? mapDlqRow(row) : null;
}

/**
 * @param {object} input
 * @param {SdkDb} input.db
 * @param {object} input.outboxRow
 * @param {string} input.reason
 * @param {string | null} input.lastError
 * @param {string} input.quarantinedBy
 * @param {number} input.now
 * @param {boolean} [input.ignoreConflict=false]
 */
async function insertDlqRecord({
  db,
  outboxRow,
  reason,
  lastError,
  quarantinedBy,
  now,
  ignoreConflict = false,
}) {
  const conflictClause = ignoreConflict
    ? "ON CONFLICT(outbox_id, fence) DO NOTHING"
    : `ON CONFLICT(outbox_id, fence) DO UPDATE SET
         reason = excluded.reason,
         last_error = COALESCE(excluded.last_error, gb_outbox_dlq.last_error)`;

  const inserted = await db.run(
    `INSERT INTO gb_outbox_dlq (
       outbox_id, topic, payload_json, status, attempts, fence, reason,
       last_error, quarantined_by, quarantined_at, requeued_at, requeued_by,
       discarded_at, discarded_by, outbox_created_at
     ) VALUES (
       :outbox_id, :topic, :payload_json, 'quarantined', :attempts, :fence, :reason,
       :last_error, :quarantined_by, :now, NULL, NULL, NULL, NULL, :outbox_created_at
     )
     ${conflictClause}
     RETURNING id, outbox_id, topic, payload_json, status, attempts, fence, reason,
               last_error, quarantined_by, quarantined_at, requeued_at, requeued_by,
               discarded_at, discarded_by, outbox_created_at`,
    {
      ":outbox_id": Number(outboxRow.id),
      ":topic": String(outboxRow.topic),
      ":payload_json": String(outboxRow.payload_json),
      ":attempts": Number(outboxRow.attempts),
      ":fence": Number(outboxRow.fence),
      ":reason": reason,
      ":last_error": lastError,
      ":quarantined_by": quarantinedBy,
      ":now": now,
      ":outbox_created_at": Number(outboxRow.created_at),
    },
  );

  if (inserted.rowsAffected === 0 || !inserted.rows[0]) return null;
  return mapDlqRow(inserted.rows[0]);
}

function mapDlqRow(row) {
  let payload = null;
  let invalidPayload = false;
  try {
    payload = JSON.parse(String(row.payload_json));
  } catch {
    invalidPayload = true;
  }
  return {
    id: Number(row.id),
    outboxId: Number(row.outbox_id),
    topic: String(row.topic),
    payload,
    invalidPayload,
    status: String(row.status),
    attempts: Number(row.attempts),
    fence: Number(row.fence),
    reason: String(row.reason),
    lastError: row.last_error == null ? null : String(row.last_error),
    quarantinedBy: row.quarantined_by == null ? null : String(row.quarantined_by),
    quarantinedAt: Number(row.quarantined_at),
    requeuedAt: row.requeued_at == null ? null : Number(row.requeued_at),
    requeuedBy: row.requeued_by == null ? null : String(row.requeued_by),
    discardedAt: row.discarded_at == null ? null : Number(row.discarded_at),
    discardedBy: row.discarded_by == null ? null : String(row.discarded_by),
    outboxCreatedAt: Number(row.outbox_created_at),
  };
}

function resolveMaxAttempts({ maxAttempts, maxRetries }) {
  if (maxAttempts !== undefined && maxRetries !== undefined) {
    throw new Error("specify either maxAttempts or maxRetries, not both");
  }
  if (maxAttempts !== undefined) {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error("maxAttempts must be a positive integer");
    }
    return maxAttempts;
  }
  if (maxRetries !== undefined) {
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
      throw new Error("maxRetries must be a non-negative integer");
    }
    return maxRetries + 1;
  }
  return DEFAULT_MAX_ATTEMPTS;
}

function serializeError(error) {
  if (error == null) return null;
  if (typeof error === "string") return error.slice(0, MAX_ERROR_CHARS);
  if (typeof error === "object") {
    const err = /** @type {{ name?: unknown, message?: unknown, description?: unknown, code?: unknown, error_code?: unknown }} */ (error);
    const summary = {};
    if (err.name != null) summary.name = String(err.name);
    if (err.code != null) summary.code = err.code;
    else if (err.error_code != null) summary.code = err.error_code;
    if (err.description != null) summary.message = String(err.description);
    else if (err.message != null) summary.message = String(err.message);
    try {
      const encoded = Object.keys(summary).length > 0 ? JSON.stringify(summary) : JSON.stringify(error);
      if (typeof encoded === "string") return encoded.slice(0, MAX_ERROR_CHARS);
    } catch {
      // Fall through to String(error)
    }
  }
  return String(error).slice(0, MAX_ERROR_CHARS);
}

function buildTargetWhere({ id, outboxId }) {
  if (id != null && outboxId != null) {
    return {
      whereClause: "id = :id AND outbox_id = :outbox_id",
      params: { ":id": id, ":outbox_id": outboxId },
    };
  }
  if (id != null) {
    return {
      whereClause: "id = :id",
      params: { ":id": id },
    };
  }
  return {
    whereClause: "outbox_id = :outbox_id",
    params: { ":outbox_id": outboxId },
  };
}

async function findTargetRow(db, { id, outboxId }) {
  const { whereClause, params } = buildTargetWhere({ id, outboxId });
  return db.get(
    `SELECT id, outbox_id, topic, payload_json, status, attempts, fence, reason,
            last_error, quarantined_by, quarantined_at, requeued_at, requeued_by,
            discarded_at, discarded_by, outbox_created_at
     FROM gb_outbox_dlq
     WHERE ${whereClause}
     ORDER BY id DESC
     LIMIT 1`,
    params,
  );
}

function classifyInactiveStatus(existing) {
  if (!existing) return "not_found";
  if (existing.status === "requeued") return "already_requeued";
  if (existing.status === "discarded") return "already_discarded";
  return "not_quarantined";
}

function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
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

function assertReason(reason) {
  if (typeof reason !== "string" || !reason || reason.length > 128) {
    throw new Error("reason must be a non-empty string <= 128 chars");
  }
}

function assertTargetIds({ id, outboxId }) {
  if (id == null && outboxId == null) {
    throw new Error("id or outboxId is required");
  }
  if (id != null && (!Number.isSafeInteger(id) || id < 1)) {
    throw new Error("id must be a positive integer");
  }
  if (outboxId != null && (!Number.isSafeInteger(outboxId) || outboxId < 1)) {
    throw new Error("outboxId must be a positive integer");
  }
}

function assertOptionalOperator(operatorId) {
  if (operatorId != null && (typeof operatorId !== "string" || !operatorId || operatorId.length > 128)) {
    throw new Error("operatorId must be a non-empty string <= 128 chars or null");
  }
}
