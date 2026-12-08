import { integer, real, text, table, index, primaryKey } from 'sdk/db'
export const gbMetricMinutes = table('gb_metric_minutes', {
  name: text('name').notNull(),
  minuteAt: integer('minute_at').notNull(),
  count: integer('count').notNull(),
  total: real('total').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.name, t.minuteAt] }),
  retention: index('idx_gb_metric_minutes_retention').on(t.minuteAt),
}))
