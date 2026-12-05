/**
 * Bounded operation journal for Telegram admin/audit events.
 *
 * Append-only writes with explicit prune to a max row count. Callers invoke
 * prune after append (or on demand); no background scheduler is assumed.
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

const DEFAULT_MAX_ROWS = 1000;
const HARD_MAX_ROWS = 50_000;

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.action Short verb, e.g. `mod.ban` or `quota.reset`
 * @param {unknown} [options.payload]
 * @param {number | null} [options.actorId]
 * @param {number} [options.now]
 * @param {number} [options.maxRows] When set, prune after append
 */
export async function appendOperation(options) {
  const {
    db,
    action,
    payload = {},
    actorId = null,
    now = Date.now(),
    maxRows,
  } = options || {};
  assertDb(db);
  if (typeof action !== "string" || !action || action.length > 128) {
    throw new Error("action must be a non-empty string ≤ 128 chars");
  }
  if (actorId != null && !Number.isInteger(actorId)) throw new Error("actorId must be an integer or null");

  const inserted = await db.run(
    `INSERT INTO gb_op_journal (actor_id, action, payload_json, created_at)
     VALUES (:actor_id, :action, :payload, :now)
     RETURNING id, created_at`,
    {
      ":actor_id": actorId,
      ":action": action,
      ":payload": JSON.stringify(payload),
      ":now": now,
    },
  );

  let pruned = 0;
  if (maxRows != null) {
    const result = await pruneOperationJournal({ db, maxRows });
    pruned = result.deleted;
  }

  return {
    id: Number(inserted.rows[0].id),
    createdAt: Number(inserted.rows[0].created_at),
    pruned,
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.limit=50]
 * @param {number} [options.beforeId]
 * @param {string} [options.action]
 */
export async function listOperations(options) {
  const { db, limit = 50, beforeId, action } = options || {};
  assertDb(db);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error("limit must be an integer 1..500");
  }

  let rows;
  if (action && beforeId != null) {
    rows = await db.all(
      `SELECT id, actor_id, action, payload_json, created_at FROM gb_op_journal
       WHERE action = :action AND id < :before_id
       ORDER BY id DESC LIMIT :limit`,
      { ":action": action, ":before_id": beforeId, ":limit": limit },
    );
  } else if (action) {
    rows = await db.all(
      `SELECT id, actor_id, action, payload_json, created_at FROM gb_op_journal
       WHERE action = :action
       ORDER BY id DESC LIMIT :limit`,
      { ":action": action, ":limit": limit },
    );
  } else if (beforeId != null) {
    rows = await db.all(
      `SELECT id, actor_id, action, payload_json, created_at FROM gb_op_journal
       WHERE id < :before_id
       ORDER BY id DESC LIMIT :limit`,
      { ":before_id": beforeId, ":limit": limit },
    );
  } else {
    rows = await db.all(
      `SELECT id, actor_id, action, payload_json, created_at FROM gb_op_journal
       ORDER BY id DESC LIMIT :limit`,
      { ":limit": limit },
    );
  }

  return rows.map((row) => ({
    id: Number(row.id),
    actorId: row.actor_id == null ? null : Number(row.actor_id),
    action: String(row.action),
    payload: JSON.parse(String(row.payload_json)),
    createdAt: Number(row.created_at),
  }));
}

/**
 * Delete oldest rows so at most maxRows remain.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.maxRows=1000]
 */
export async function pruneOperationJournal(options) {
  const { db, maxRows = DEFAULT_MAX_ROWS } = options || {};
  assertDb(db);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > HARD_MAX_ROWS) {
    throw new Error(`maxRows must be an integer 1..${HARD_MAX_ROWS}`);
  }

  const countRow = await db.get(`SELECT COUNT(*) AS c FROM gb_op_journal`);
  const count = Number(countRow?.c ?? 0);
  if (count <= maxRows) return { deleted: 0, remaining: count };

  const overflow = count - maxRows;
  const deleted = await db.run(
    `DELETE FROM gb_op_journal
     WHERE id IN (
       SELECT id FROM gb_op_journal ORDER BY id ASC LIMIT :overflow
     )`,
    { ":overflow": overflow },
  );
  return { deleted: deleted.rowsAffected, remaining: maxRows };
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }
}
