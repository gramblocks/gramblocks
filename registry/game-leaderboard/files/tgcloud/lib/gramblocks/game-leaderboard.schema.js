import { table, integer, text, index } from 'sdk/db';

/**
 * Idempotency log of authoritative server-side score ingestion events.
 */
export const gbLeaderboardEvents = table(
  'gb_leaderboard_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    boardKey: text('board_key').notNull(),
    eventId: text('event_id').notNull(),
    eventScopeKey: text('event_scope_key').notNull().unique(),
    playerId: text('player_id').notNull(),
    authoritySource: text('authority_source').notNull(),
    score: integer('score').notNull(),
    recordedAtMs: integer('recorded_at_ms').notNull(),
  },
  (t) => ({idx_gb_lb_events_board_player: index('idx_gb_lb_events_board_player').on(t.boardKey, t.playerId)})
);

/**
 * Monotonic best-score leaderboard entries with deterministic tie-breaking timestamp.
 */
export const gbLeaderboardEntries = table(
  'gb_leaderboard_entries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    boardKey: text('board_key').notNull(),
    playerId: text('player_id').notNull(),
    entryKey: text('entry_key').notNull().unique(),
    displayLabel: text('display_label').notNull(),
    bestScore: integer('best_score').notNull(),
    lastScore: integer('last_score').notNull(),
    attempts: integer('attempts').notNull().default(1),
    achievedAtMs: integer('achieved_at_ms').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (t) => ({idx_gb_lb_board_rank: index('idx_gb_lb_board_rank').on(t.boardKey, t.bestScore, t.achievedAtMs, t.playerId)})
);
