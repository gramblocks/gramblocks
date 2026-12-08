import { table, integer, primaryKey } from 'sdk/db'
export const gbJobBarrierEdges = table('gb_job_barrier_edges', {
  jobId: integer('job_id').notNull(),
  childId: integer('child_id').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.jobId, t.childId] }) }))
