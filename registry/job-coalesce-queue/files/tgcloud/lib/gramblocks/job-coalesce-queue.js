/** Build a reserved outbox topic for an application key. */
export function coalescedTopic(key) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,110}$/.test(key)) throw new TypeError('Invalid coalescing key')
  return 'coalesce:' + key
}

/** Enqueue or replace a pending job, without touching claimed or previously leased work. */
export async function coalesceJob({ db, key, payload, availableAt, now = Date.now() }) {
  const topic = coalescedTopic(key)
  const json = JSON.stringify(payload)
  if (!json || json.length > 16_384 || !Number.isSafeInteger(availableAt ?? now) || !Number.isSafeInteger(now)) {
    throw new TypeError('Invalid coalesced payload or time')
  }
  const params = { ':topic': topic, ':json': json, ':at': availableAt ?? now }
  for (let attempt = 0; attempt < 3; attempt++) {
    const queued = await db.run(
      'INSERT INTO gb_outbox (topic, payload_json, status, fence, attempts, available_at, created_at) ' +
      "SELECT :topic, :json, 'pending', 0, 0, :at, :now WHERE NOT EXISTS " +
      "(SELECT 1 FROM gb_outbox WHERE topic = :topic AND status = 'pending' AND fence = 0) RETURNING id",
      { ...params, ':now': now },
    )
    if (queued.rowsAffected) return { outcome: 'queued', id: queued.rows[0].id }
    const replaced = await db.run(
      "UPDATE gb_outbox SET payload_json = :json, available_at = :at WHERE topic = :topic AND status = 'pending' AND fence = 0 RETURNING id",
      params,
    )
    if (replaced.rowsAffected) return { outcome: 'replaced', id: replaced.rows[0].id }
  }
  return { outcome: 'contended' }
}
