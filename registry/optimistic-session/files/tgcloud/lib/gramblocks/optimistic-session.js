/**
 * Optimistic concurrency session store for multi-step Telegram flows.
 *
 * Each save carries an expected version; a lost compare-and-swap returns
 * conflict so handlers can reload instead of clobbering parallel updates
 * (two callback_query deliveries, Mini App + bot race, etc.).
 */

// Legacy rows keep their numeric version until the first write using this block.
// A fresh nonce on every write also fences writers across delete and recreate.
const currentRevision = "COALESCE(revision, version)";
const newRevision = "lower(hex(randomblob(16)))";

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {number} options.userId
 * @returns {Promise<{ scope: string, userId: number, state: unknown, version: string | number, updatedAt: number } | null>}
 */
export async function loadSession(options) {
  const { db, scope, userId } = options || {};
  assertIds({ db, scope, userId });
  const row = await db.get(
    `SELECT scope, user_id, state_json, ${currentRevision} AS version, updated_at
     FROM gb_sessions WHERE scope = :scope AND user_id = :user_id`,
    { ":scope": scope, ":user_id": userId },
  );
  if (!row) return null;
  return {
    scope: String(row.scope),
    userId: Number(row.user_id),
    state: JSON.parse(String(row.state_json)),
    version: row.version,
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Create a session with a fresh version, or report the current session if it exists.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {number} options.userId
 * @param {unknown} options.state
 * @param {number} [options.now]
 */
export async function createSession(options) {
  const { db, scope, userId, state, now = Date.now() } = options || {};
  assertIds({ db, scope, userId });
  const payload = JSON.stringify(state ?? {});
  const inserted = await db.run(
    `INSERT INTO gb_sessions (scope, user_id, state_json, version, revision, updated_at)
     VALUES (:scope, :user_id, :state, 1, ${newRevision}, :now)
     ON CONFLICT(scope, user_id) DO NOTHING
     RETURNING revision`,
    {
      ":scope": scope,
      ":user_id": userId,
      ":state": payload,
      ":now": now,
    },
  );
  if (inserted.rowsAffected > 0) {
    return { outcome: "created", version: inserted.rows[0].revision, state: state ?? {} };
  }
  const current = await loadSession({ db, scope, userId });
  return { outcome: "exists", version: current?.version ?? 0, state: current?.state };
}

/**
 * Compare-and-swap update. Pass expectedVersion from loadSession.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {number} options.userId
 * @param {string | number} options.expectedVersion Opaque version returned by this module.
 * @param {unknown} options.state
 * @param {number} [options.now]
 */
export async function saveSession(options) {
  const { db, scope, userId, expectedVersion, state, now = Date.now() } = options || {};
  assertIds({ db, scope, userId });
  assertVersion(expectedVersion);
  const payload = JSON.stringify(state ?? {});
  const updated = await db.run(
    `UPDATE gb_sessions
     SET state_json = :state, version = version + 1, revision = ${newRevision}, updated_at = :now
     WHERE scope = :scope AND user_id = :user_id AND ${currentRevision} = :expected
     RETURNING revision`,
    {
      ":state": payload,
      ":now": now,
      ":scope": scope,
      ":user_id": userId,
      ":expected": expectedVersion,
    },
  );
  if (updated.rowsAffected > 0) {
    return { outcome: "saved", version: updated.rows[0].revision, state: state ?? {} };
  }
  const current = await loadSession({ db, scope, userId });
  return {
    outcome: "conflict",
    version: current?.version ?? 0,
    state: current?.state ?? null,
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.scope
 * @param {number} options.userId
 * @param {string | number} [options.expectedVersion] When set, delete only if version matches.
 */
export async function clearSession(options) {
  const { db, scope, userId, expectedVersion } = options || {};
  assertIds({ db, scope, userId });
  if (expectedVersion == null) {
    const deleted = await db.run(
      `DELETE FROM gb_sessions WHERE scope = :scope AND user_id = :user_id`,
      { ":scope": scope, ":user_id": userId },
    );
    return { cleared: deleted.rowsAffected > 0 };
  }
  assertVersion(expectedVersion);
  const deleted = await db.run(
    `DELETE FROM gb_sessions WHERE scope = :scope AND user_id = :user_id AND ${currentRevision} = :expected`,
    { ":scope": scope, ":user_id": userId, ":expected": expectedVersion },
  );
  return { cleared: deleted.rowsAffected > 0, conflict: deleted.rowsAffected === 0 };
}

function assertVersion(version) {
  if ((Number.isSafeInteger(version) && version > 0) ||
      (typeof version === "string" && /^[0-9a-f]{32}$/.test(version))) return;
  throw new TypeError("expectedVersion must be a version returned by the session store");
}

/**
 * @param {{ db: SdkDb, scope: string, userId: number }} input
 */
function assertIds(input) {
  const { db, scope, userId } = input;
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 128) {
    throw new Error("scope must be a non-empty string ≤ 128 chars");
  }
  if (!Number.isInteger(userId)) throw new Error("userId must be an integer");
}
