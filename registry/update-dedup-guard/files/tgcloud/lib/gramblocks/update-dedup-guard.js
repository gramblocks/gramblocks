/**
 * Single-winner Telegram `update_id` deduplication guard with lease recovery
 * and monotonic watermark compaction.
 *
 * - Repeated deliveries of an active `update_id` observe `in_flight` and do not
 *   trigger concurrent work.
 * - Completed deliveries observe `duplicate` (`already_processed` or `below_watermark`).
 * - Interrupted claims (expired lease or explicit `releaseUpdate`) can be
 *   recovered by a later delivery with an incremented `fence` token.
 * - Distinct out-of-order updates (e.g. `update_id` 103 arriving after 105) are
 *   tracked individually and still reach their handlers unless retired by an
 *   explicit `advanceWatermark` call.
 * - Watermark advancement is strictly monotonic (`max`), so an older watermark
 *   never lowers the floor or revives a duplicate delivery.
 *
 * @see https://core.telegram.org/bots/serverless
 * @see https://core.telegram.org/bots/api#update
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

const DEFAULT_SCOPE = "default";
const DEFAULT_LEASE_MS = 30_000;

/**
 * Claim exclusive processing rights for a Telegram `update_id`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId] Telegram Update.update_id (non-negative safe integer)
 * @param {{ update_id: number, [key: string]: unknown }} [options.update] Telegram Update object
 * @param {string | null} [options.updateType] Optional update kind label (inferred from `update` if omitted)
 * @param {string} [options.scope="default"] Partition scope (e.g. bot id or environment)
 * @param {string} options.owner Opaque worker / invocation id
 * @param {number} [options.leaseMs=30000] Claim lease duration in ms (>= 1)
 * @param {number} [options.now] Epoch ms
 * @returns {Promise<
 *   | { outcome: 'acquired', claimed: true, recovered: boolean, scope: string, updateId: number, updateType: string | null, owner: string, fence: number, leaseExpiresAt: number }
 *   | { outcome: 'in_flight', reason: 'claim_active' | 'claim_contended', claimed: false, recovered: false, scope: string, updateId: number, owner: string | null, fence: number, leaseExpiresAt: number }
 *   | { outcome: 'duplicate', reason: 'already_processed' | 'below_watermark', claimed: false, recovered: false, scope: string, updateId: number, fence?: number, completedAt?: number | null, watermark?: number }
 * >}
 */
export async function claimUpdate(options) {
  const {
    db,
    updateId: rawUpdateId,
    update,
    updateType: rawUpdateType,
    scope = DEFAULT_SCOPE,
    owner,
    leaseMs = DEFAULT_LEASE_MS,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertScope(scope);
  assertOwner(owner);
  assertTimestamp(now);
  assertLeaseMs(leaseMs);

  const { updateId, updateType } = resolveUpdateInput({
    updateId: rawUpdateId,
    update,
    updateType: rawUpdateType,
  });

  const expires = now + leaseMs;
  if (!Number.isSafeInteger(expires)) {
    throw new Error("lease expiration exceeds the supported range");
  }

  // Atomic single-statement admission:
  // - Rejects unseen update_ids at or below the compacted monotonic watermark.
  // - Keeps existing rows (including interrupted claims) eligible for conflict resolution.
  // - Recovers only 'released' rows or 'claimed' rows whose lease expired at <= now.
  const acquired = await db.run(
    `INSERT INTO gb_update_dedup (
       scope, update_id, update_type, status, lease_owner, lease_expires_at,
       fence, claimed_at, completed_at, updated_at
     )
     SELECT
       :scope, :update_id, :update_type, 'claimed', :owner, :expires,
       1, :now, NULL, :now
     WHERE EXISTS (
       SELECT 1 FROM gb_update_dedup d
       WHERE d.scope = :scope AND d.update_id = :update_id
     ) OR NOT EXISTS (
       SELECT 1 FROM gb_update_dedup_watermarks w
       WHERE w.scope = :scope AND w.watermark_update_id >= :update_id
     )
     ON CONFLICT(scope, update_id) DO UPDATE SET
       update_type = COALESCE(excluded.update_type, gb_update_dedup.update_type),
       status = 'claimed',
       lease_owner = excluded.lease_owner,
       lease_expires_at = excluded.lease_expires_at,
       fence = gb_update_dedup.fence + 1,
       claimed_at = excluded.claimed_at,
       completed_at = NULL,
       updated_at = excluded.updated_at
     WHERE gb_update_dedup.status = 'released'
        OR (gb_update_dedup.status = 'claimed'
            AND (gb_update_dedup.lease_expires_at IS NULL OR gb_update_dedup.lease_expires_at <= :now))
     RETURNING status, lease_owner, lease_expires_at, fence, claimed_at, update_type`,
    {
      ":scope": scope,
      ":update_id": updateId,
      ":update_type": updateType,
      ":owner": owner,
      ":expires": expires,
      ":now": now,
    },
  );

  if (acquired.rowsAffected > 0 && acquired.rows[0]) {
    const row = acquired.rows[0];
    const fence = Number(row.fence);
    return {
      outcome: "acquired",
      claimed: true,
      recovered: fence > 1,
      scope,
      updateId,
      updateType: row.update_type == null ? null : String(row.update_type),
      owner: String(row.lease_owner),
      fence,
      leaseExpiresAt: Number(row.lease_expires_at),
    };
  }

  const existing = await db.get(
    `SELECT status, lease_owner, lease_expires_at, fence, completed_at
     FROM gb_update_dedup
     WHERE scope = :scope AND update_id = :update_id`,
    { ":scope": scope, ":update_id": updateId },
  );

  if (existing) {
    if (existing.status === "done") {
      return {
        outcome: "duplicate",
        reason: "already_processed",
        claimed: false,
        recovered: false,
        scope,
        updateId,
        fence: Number(existing.fence),
        completedAt: existing.completed_at == null ? null : Number(existing.completed_at),
      };
    }

    return {
      outcome: "in_flight",
      reason: existing.status === "claimed" ? "claim_active" : "claim_contended",
      claimed: false,
      recovered: false,
      scope,
      updateId,
      owner: existing.lease_owner == null ? null : String(existing.lease_owner),
      fence: Number(existing.fence),
      leaseExpiresAt: Number(existing.lease_expires_at ?? 0),
    };
  }

  const wm = await db.get(
    `SELECT watermark_update_id
     FROM gb_update_dedup_watermarks
     WHERE scope = :scope`,
    { ":scope": scope },
  );
  if (wm && Number(wm.watermark_update_id) >= updateId) {
    return {
      outcome: "duplicate",
      reason: "below_watermark",
      claimed: false,
      recovered: false,
      scope,
      updateId,
      watermark: Number(wm.watermark_update_id),
    };
  }

  throw new Error("update dedup row missing after non-acquired claim");
}

/**
 * Mark a claimed update as completed. Enforces lease ownership, unexpired
 * lease window, and optional fence token so stale owners cannot mark a
 * recovered claim done.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId]
 * @param {{ update_id: number }} [options.update]
 * @param {string} [options.scope="default"]
 * @param {string} options.owner
 * @param {number} [options.fence]
 * @param {number} [options.now]
 * @returns {Promise<
 *   | { outcome: 'completed', completed: true, scope: string, updateId: number, fence: number, completedAt: number }
 *   | { outcome: 'already_processed', completed: false, scope: string, updateId: number, fence: number, completedAt: number | null }
 *   | { outcome: 'rejected', completed: false, reason: 'lease_expired' | 'not_claim_owner_or_missing', scope: string, updateId: number }
 * >}
 */
export async function completeUpdate(options) {
  const {
    db,
    updateId: rawUpdateId,
    update,
    scope = DEFAULT_SCOPE,
    owner,
    fence = null,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertScope(scope);
  assertOwner(owner);
  assertTimestamp(now);
  assertOptionalFence(fence);

  const { updateId } = resolveUpdateInput({ updateId: rawUpdateId, update });

  const updated = await db.run(
    `UPDATE gb_update_dedup
     SET status = 'done',
         lease_owner = NULL,
         lease_expires_at = NULL,
         completed_at = :now,
         updated_at = :now
     WHERE scope = :scope
       AND update_id = :update_id
       AND status = 'claimed'
       AND lease_owner = :owner
       AND (:fence IS NULL OR fence = :fence)
       AND lease_expires_at > :now
     RETURNING fence, completed_at`,
    {
      ":now": now,
      ":scope": scope,
      ":update_id": updateId,
      ":owner": owner,
      ":fence": fence,
    },
  );

  if (updated.rowsAffected > 0 && updated.rows[0]) {
    const row = updated.rows[0];
    return {
      outcome: "completed",
      completed: true,
      scope,
      updateId,
      fence: Number(row.fence),
      completedAt: Number(row.completed_at),
    };
  }

  const row = await db.get(
    `SELECT status, lease_owner, lease_expires_at, fence, completed_at
     FROM gb_update_dedup
     WHERE scope = :scope AND update_id = :update_id`,
    { ":scope": scope, ":update_id": updateId },
  );

  if (row?.status === "done") {
    return {
      outcome: "already_processed",
      completed: false,
      scope,
      updateId,
      fence: Number(row.fence),
      completedAt: row.completed_at == null ? null : Number(row.completed_at),
    };
  }

  if (
    row?.status === "claimed" &&
    row.lease_owner === owner &&
    (fence == null || Number(row.fence) === fence) &&
    !(Number(row.lease_expires_at) > now)
  ) {
    return {
      outcome: "rejected",
      completed: false,
      reason: "lease_expired",
      scope,
      updateId,
    };
  }

  return {
    outcome: "rejected",
    completed: false,
    reason: "not_claim_owner_or_missing",
    scope,
    updateId,
  };
}

/**
 * Release an active claim so a redelivery can recover immediately without
 * waiting for lease expiration. Only the active owner (and matching fence if
 * supplied) may release.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId]
 * @param {{ update_id: number }} [options.update]
 * @param {string} [options.scope="default"]
 * @param {string} options.owner
 * @param {number} [options.fence]
 * @param {number} [options.now]
 * @returns {Promise<{ released: boolean, scope: string, updateId: number }>}
 */
export async function releaseUpdate(options) {
  const {
    db,
    updateId: rawUpdateId,
    update,
    scope = DEFAULT_SCOPE,
    owner,
    fence = null,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertScope(scope);
  assertOwner(owner);
  assertTimestamp(now);
  assertOptionalFence(fence);

  const { updateId } = resolveUpdateInput({ updateId: rawUpdateId, update });

  const updated = await db.run(
    `UPDATE gb_update_dedup
     SET status = 'released',
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = :now
     WHERE scope = :scope
       AND update_id = :update_id
       AND status = 'claimed'
       AND lease_owner = :owner
       AND (:fence IS NULL OR fence = :fence)`,
    {
      ":now": now,
      ":scope": scope,
      ":update_id": updateId,
      ":owner": owner,
      ":fence": fence,
    },
  );

  return {
    released: updated.rowsAffected > 0,
    scope,
    updateId,
  };
}

/**
 * Extend the lease for an active claim still held by `(owner, fence)`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId]
 * @param {{ update_id: number }} [options.update]
 * @param {string} [options.scope="default"]
 * @param {string} options.owner
 * @param {number} [options.fence]
 * @param {number} [options.leaseMs=30000]
 * @param {number} [options.now]
 * @returns {Promise<{ renewed: boolean, scope: string, updateId: number, fence?: number, leaseExpiresAt?: number, reason?: string }>}
 */
export async function renewUpdateLease(options) {
  const {
    db,
    updateId: rawUpdateId,
    update,
    scope = DEFAULT_SCOPE,
    owner,
    fence = null,
    leaseMs = DEFAULT_LEASE_MS,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertScope(scope);
  assertOwner(owner);
  assertTimestamp(now);
  assertLeaseMs(leaseMs);
  assertOptionalFence(fence);

  const { updateId } = resolveUpdateInput({ updateId: rawUpdateId, update });
  const expires = now + leaseMs;
  if (!Number.isSafeInteger(expires)) {
    throw new Error("lease expiration exceeds the supported range");
  }

  const updated = await db.run(
    `UPDATE gb_update_dedup
     SET lease_expires_at = :expires,
         updated_at = :now
     WHERE scope = :scope
       AND update_id = :update_id
       AND status = 'claimed'
       AND lease_owner = :owner
       AND (:fence IS NULL OR fence = :fence)
       AND lease_expires_at > :now
     RETURNING fence, lease_expires_at`,
    {
      ":expires": expires,
      ":now": now,
      ":scope": scope,
      ":update_id": updateId,
      ":owner": owner,
      ":fence": fence,
    },
  );

  if (updated.rowsAffected > 0 && updated.rows[0]) {
    const row = updated.rows[0];
    return {
      renewed: true,
      scope,
      updateId,
      fence: Number(row.fence),
      leaseExpiresAt: Number(row.lease_expires_at),
    };
  }

  return {
    renewed: false,
    reason: "lease_expired_or_lost",
    scope,
    updateId,
  };
}

/**
 * Convenience guard that claims an update, runs `handler(claim)` only for the
 * single claim winner, completes on success, and releases on error unless
 * `releaseOnError` is false.
 *
 * @template T
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId]
 * @param {{ update_id: number, [key: string]: unknown }} [options.update]
 * @param {string | null} [options.updateType]
 * @param {string} [options.scope="default"]
 * @param {string} [options.owner]
 * @param {number} [options.leaseMs=30000]
 * @param {number} [options.now]
 * @param {number} [options.completeNow]
 * @param {boolean} [options.releaseOnError=true]
 * @param {(claim: { outcome: 'acquired', claimed: true, recovered: boolean, scope: string, updateId: number, updateType: string | null, owner: string, fence: number, leaseExpiresAt: number }) => Promise<T> | T} options.handler
 * @returns {Promise<
 *   | { executed: true, outcome: 'completed' | 'already_processed' | 'rejected', completed: boolean, recovered: boolean, scope: string, updateId: number, owner: string, fence: number, result: T, completion: Awaited<ReturnType<typeof completeUpdate>> }
 *   | ({ executed: false } & Exclude<Awaited<ReturnType<typeof claimUpdate>>, { outcome: 'acquired' }>)
 * >}
 */
export async function guardUpdate(options) {
  const {
    db,
    updateId,
    update,
    updateType,
    scope = DEFAULT_SCOPE,
    owner = generateOwner(),
    leaseMs = DEFAULT_LEASE_MS,
    now,
    completeNow,
    releaseOnError = true,
    handler,
  } = options || {};

  if (typeof handler !== "function") {
    throw new TypeError("handler function is required");
  }

  const claim = await claimUpdate({
    db,
    updateId,
    update,
    updateType,
    scope,
    owner,
    leaseMs,
    now,
  });

  if (claim.outcome !== "acquired") {
    return {
      executed: false,
      ...claim,
    };
  }

  let result;
  try {
    result = await handler(claim);
  } catch (err) {
    if (releaseOnError) {
      try {
        await releaseUpdate({
          db,
          updateId: claim.updateId,
          scope: claim.scope,
          owner: claim.owner,
          fence: claim.fence,
          now: completeNow ?? now ?? Date.now(),
        });
      } catch {
        // Preserve the original handler error; the lease will also expire naturally.
      }
    }
    throw err;
  }

  const completion = await completeUpdate({
    db,
    updateId: claim.updateId,
    scope: claim.scope,
    owner: claim.owner,
    fence: claim.fence,
    now: completeNow ?? now ?? Date.now(),
  });

  return {
    executed: true,
    outcome: completion.outcome,
    completed: completion.completed,
    recovered: claim.recovered,
    scope: claim.scope,
    updateId: claim.updateId,
    owner: claim.owner,
    fence: claim.fence,
    result,
    completion,
  };
}

/**
 * Monotonically advance the retired watermark for a scope and optionally prune
 * completed (`done`) rows at or below the current watermark.
 *
 * Passing an older watermark (`<= current`) is a safe no-op for the floor: it
 * never lowers the watermark and never revives a duplicate delivery. Active or
 * interrupted (`claimed` / `released`) rows are never pruned so they remain
 * recoverable until completed.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} [options.scope="default"]
 * @param {number} options.watermark Inclusive highest retired update_id (>= 0)
 * @param {boolean} [options.prune=true] Delete `done` rows at or below the stored watermark
 * @param {number} [options.now]
 * @returns {Promise<{ advanced: boolean, scope: string, watermark: number, pruned: number }>}
 */
export async function advanceWatermark(options) {
  const {
    db,
    scope = DEFAULT_SCOPE,
    watermark,
    prune = true,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertScope(scope);
  assertUpdateId(watermark, "watermark");
  assertTimestamp(now);

  const upserted = await db.run(
    `INSERT INTO gb_update_dedup_watermarks (scope, watermark_update_id, updated_at)
     VALUES (:scope, :watermark, :now)
     ON CONFLICT(scope) DO UPDATE SET
       watermark_update_id = excluded.watermark_update_id,
       updated_at = excluded.updated_at
     WHERE gb_update_dedup_watermarks.watermark_update_id < excluded.watermark_update_id
     RETURNING watermark_update_id`,
    {
      ":scope": scope,
      ":watermark": watermark,
      ":now": now,
    },
  );

  const advanced = upserted.rowsAffected > 0;
  let currentWatermark = watermark;
  if (advanced && upserted.rows[0]) {
    currentWatermark = Number(upserted.rows[0].watermark_update_id);
  } else {
    const existing = await db.get(
      `SELECT watermark_update_id FROM gb_update_dedup_watermarks WHERE scope = :scope`,
      { ":scope": scope },
    );
    if (existing) {
      currentWatermark = Number(existing.watermark_update_id);
    }
  }

  let pruned = 0;
  if (prune) {
    const deleted = await db.run(
      `DELETE FROM gb_update_dedup
       WHERE scope = :scope
         AND status = 'done'
         AND update_id <= (
           SELECT watermark_update_id FROM gb_update_dedup_watermarks WHERE scope = :scope
         )`,
      { ":scope": scope },
    );
    pruned = Number(deleted.rowsAffected ?? 0);
  }

  return {
    advanced,
    scope,
    watermark: currentWatermark,
    pruned,
  };
}

/**
 * Inspect the deduplication state for a single `update_id`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.updateId]
 * @param {{ update_id: number }} [options.update]
 * @param {string} [options.scope="default"]
 */
export async function getUpdateStatus(options) {
  const { db, updateId: rawUpdateId, update, scope = DEFAULT_SCOPE } = options || {};
  assertDb(db);
  assertScope(scope);
  const { updateId } = resolveUpdateInput({ updateId: rawUpdateId, update });

  const row = await db.get(
    `SELECT scope, update_id, update_type, status, lease_owner, lease_expires_at,
            fence, claimed_at, completed_at, updated_at
     FROM gb_update_dedup
     WHERE scope = :scope AND update_id = :update_id`,
    { ":scope": scope, ":update_id": updateId },
  );
  const wm = await db.get(
    `SELECT watermark_update_id FROM gb_update_dedup_watermarks WHERE scope = :scope`,
    { ":scope": scope },
  );
  const watermark = wm ? Number(wm.watermark_update_id) : null;

  if (!row) {
    return {
      state: watermark != null && updateId <= watermark ? "retired" : "unseen",
      scope,
      updateId,
      watermark,
    };
  }

  return {
    state: String(row.status),
    scope: String(row.scope),
    updateId: Number(row.update_id),
    updateType: row.update_type == null ? null : String(row.update_type),
    owner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : Number(row.lease_expires_at),
    fence: Number(row.fence),
    claimedAt: Number(row.claimed_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    updatedAt: Number(row.updated_at),
    watermark,
  };
}

/**
 * Read the current monotonic watermark for a scope.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} [options.scope="default"]
 * @returns {Promise<{ scope: string, watermark: number | null, updatedAt: number | null }>}
 */
export async function getWatermark(options) {
  const { db, scope = DEFAULT_SCOPE } = options || {};
  assertDb(db);
  assertScope(scope);
  const row = await db.get(
    `SELECT watermark_update_id, updated_at
     FROM gb_update_dedup_watermarks
     WHERE scope = :scope`,
    { ":scope": scope },
  );
  if (!row) {
    return { scope, watermark: null, updatedAt: null };
  }
  return {
    scope,
    watermark: Number(row.watermark_update_id),
    updatedAt: Number(row.updated_at),
  };
}

function generateOwner() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * @param {{ updateId?: number, update?: { update_id: number, [key: string]: unknown }, updateType?: string | null }} input
 * @returns {{ updateId: number, updateType: string | null }}
 */
function resolveUpdateInput({ updateId, update, updateType }) {
  let resolvedId = updateId;
  let inferredType = null;

  if (update !== undefined) {
    if (!update || typeof update !== "object" || Array.isArray(update)) {
      throw new Error("update must be an object with update_id");
    }
    assertUpdateId(update.update_id, "update.update_id");
    if (resolvedId !== undefined && resolvedId !== update.update_id) {
      throw new Error("updateId does not match update.update_id");
    }
    resolvedId = update.update_id;
    for (const key of Object.keys(update)) {
      if (key !== "update_id" && update[key] != null) {
        inferredType = key.slice(0, 64);
        break;
      }
    }
  }

  assertUpdateId(resolvedId, "updateId");

  let resolvedType = null;
  if (updateType !== undefined && updateType !== null) {
    if (typeof updateType !== "string" || updateType.length === 0 || updateType.length > 64) {
      throw new Error("updateType must be a non-empty string <= 64 chars");
    }
    resolvedType = updateType;
  } else if (inferredType) {
    resolvedType = inferredType;
  }

  return { updateId: resolvedId, updateType: resolvedType };
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}

/** @param {unknown} scope */
function assertScope(scope) {
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 128) {
    throw new Error("scope must be a non-empty string <= 128 chars");
  }
}

/** @param {unknown} owner */
function assertOwner(owner) {
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 128) {
    throw new Error("owner must be a non-empty string <= 128 chars");
  }
}

/** @param {unknown} value @param {string} label */
function assertUpdateId(value, label) {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

/** @param {unknown} leaseMs */
function assertLeaseMs(leaseMs) {
  if (!Number.isSafeInteger(leaseMs) || /** @type {number} */ (leaseMs) < 1) {
    throw new Error("leaseMs must be a positive integer");
  }
}

/** @param {unknown} now */
function assertTimestamp(now) {
  if (!Number.isSafeInteger(now) || /** @type {number} */ (now) < 0) {
    throw new Error("now must be a non-negative integer in milliseconds");
  }
}

/** @param {unknown} fence */
function assertOptionalFence(fence) {
  if (fence != null && (!Number.isSafeInteger(fence) || /** @type {number} */ (fence) < 1)) {
    throw new Error("fence must be a positive integer when provided");
  }
}
