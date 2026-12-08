const minute = 60_000

/** Increment a minute bucket and add the observed value to its sum. */
export async function recordMetric({ db, name, value = 1, now = Date.now() }) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_.-]{0,63}$/.test(name) ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isFinite(value)) throw new TypeError('Invalid metric observation')
  await db.run(
    'INSERT INTO gb_metric_minutes (name, minute_at, count, total) VALUES (:name, :minute, 1, :value) ' +
    'ON CONFLICT(name, minute_at) DO UPDATE SET count = count + 1, total = total + excluded.total',
    { ':name': name, ':minute': Math.floor(now / minute) * minute, ':value': value },
  )
}

/** Read ordered buckets from the minute containing since, inclusive. */
export function listMetricMinutes({ db, name, since, limit = 120 }) {
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1440) {
    throw new TypeError('Invalid metric range')
  }
  return db.all(
    'SELECT minute_at, count, total FROM gb_metric_minutes WHERE name = :name AND minute_at >= :since ORDER BY minute_at LIMIT :limit',
    { ':name': name, ':since': Math.floor(since / minute) * minute, ':limit': limit },
  )
}

/** Remove one bounded batch strictly before the minute containing before. */
export async function pruneMetricMinutes({ db, before }) {
  if (!Number.isSafeInteger(before) || before < 0) throw new TypeError('Invalid metric cutoff')
  const result = await db.run(
    'DELETE FROM gb_metric_minutes WHERE rowid IN (SELECT rowid FROM gb_metric_minutes WHERE minute_at < :before ORDER BY minute_at LIMIT 1000)',
    { ':before': Math.floor(before / minute) * minute },
  )
  return result.rowsAffected
}
