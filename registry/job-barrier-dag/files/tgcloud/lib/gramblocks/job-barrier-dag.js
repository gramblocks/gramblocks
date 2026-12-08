import { enqueueOutbox } from './outbox-lease.js'

const held = Number.MAX_SAFE_INTEGER

/** Enqueue a job with a future sentinel so a regular outbox worker cannot claim it. */
export function enqueueHeldJob(options) {
  return enqueueOutbox({ ...options, availableAt: held })
}

/** Register all dependencies in one SQLite write, rejecting cycles and missing child rows. */
export async function registerJobChildren({ db, jobId, childIds }) {
  if (!Number.isSafeInteger(jobId) || !Array.isArray(childIds) || childIds.length < 1 || childIds.length > 100 ||
      new Set(childIds).size !== childIds.length || childIds.some(id => !Number.isSafeInteger(id) || id === jobId || id < 1)) {
    throw new TypeError('Invalid child list')
  }
  const result = await db.run(
    'WITH RECURSIVE children(id) AS (SELECT value FROM json_each(:children)), ' +
    'reach(id) AS (SELECT id FROM children UNION SELECT e.child_id FROM gb_job_barrier_edges e JOIN reach r ON e.job_id = r.id) ' +
    'INSERT INTO gb_job_barrier_edges (job_id, child_id) SELECT :job, id FROM children ' +
    "WHERE EXISTS (SELECT 1 FROM gb_outbox WHERE id = :job AND status = 'pending' AND available_at = :held) " +
    'AND NOT EXISTS (SELECT 1 FROM gb_job_barrier_edges WHERE job_id = :job) ' +
    'AND NOT EXISTS (SELECT 1 FROM reach WHERE id = :job) ' +
    'AND NOT EXISTS (SELECT 1 FROM children c LEFT JOIN gb_outbox q ON q.id = c.id WHERE q.id IS NULL) RETURNING child_id',
    { ':job': jobId, ':held': held, ':children': JSON.stringify(childIds) },
  )
  return result.rowsAffected === childIds.length
}

/** Make a held job available once all registered children have completed. */
export async function releaseReadyJob({ db, jobId, now = Date.now() }) {
  if (!Number.isSafeInteger(jobId) || !Number.isSafeInteger(now) || now >= held) throw new TypeError('Invalid job or clock')
  const result = await db.run(
    "UPDATE gb_outbox SET available_at = :now WHERE id = :job AND status = 'pending' AND available_at = :held " +
    'AND EXISTS (SELECT 1 FROM gb_job_barrier_edges WHERE job_id = :job) ' +
    "AND NOT EXISTS (SELECT 1 FROM gb_job_barrier_edges e LEFT JOIN gb_outbox q ON q.id = e.child_id WHERE e.job_id = :job AND (q.id IS NULL OR q.status <> 'done')) RETURNING id",
    { ':job': jobId, ':held': held, ':now': now },
  )
  return result.rowsAffected > 0
}
