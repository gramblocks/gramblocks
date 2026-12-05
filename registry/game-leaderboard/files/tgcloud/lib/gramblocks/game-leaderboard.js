import { db } from 'sdk';
import { sql } from 'sdk/db';

const KEY_RE = /^[a-zA-Z0-9:_-]{2,80}$/;
const UNTRUSTED_AUTHORITIES = new Set([
  'client',
  'browser',
  'mini_app',
  'miniapp',
  'webapp',
  'frontend',
  'init_data',
  'untrusted',
]);

/**
 * Structured error thrown by game-leaderboard operations.
 */
export class LeaderboardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'LeaderboardError';
    this.code = code;
  }
}

/**
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireKey(value, fieldName) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) {
    throw new LeaderboardError('INVALID_INPUT', `${fieldName} must match ${KEY_RE}`);
  }
  return value;
}

/**
 * @param {string|number} value
 * @returns {string}
 */
function requirePlayerId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new LeaderboardError('INVALID_INPUT', 'playerId must be a positive integer or non-empty string');
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new LeaderboardError('INVALID_INPUT', 'playerId must be a non-empty string up to 64 chars');
  }
  return value.trim();
}

/**
 * @param {Record<string, unknown>} row
 */
function mapEntry(row) {
  return {
    boardKey: String(row.board_key),
    playerId: String(row.player_id),
    displayLabel: String(row.display_label),
    bestScore: Number(row.best_score),
    lastScore: Number(row.last_score),
    attempts: Number(row.attempts),
    achievedAtMs: Number(row.achieved_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/**
 * Record an authoritative, server-verified score event idempotently.
 * Rejects browser/client authority markers and enforces optional trustedAuthorities allowlists.
 * @param {object} input
 * @param {string} input.boardKey
 * @param {string|number} input.playerId
 * @param {string} input.displayLabel
 * @param {number} input.score
 * @param {string} input.eventId
 * @param {string} input.authoritySource
 * @param {ReadonlyArray<string>} [input.trustedAuthorities]
 * @param {number} [input.minScore=0]
 * @param {number} [input.maxScore=10000000]
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ accepted: boolean, duplicate: boolean, entry: ReturnType<typeof mapEntry> }>}
 */
export async function recordVerifiedScore({
  boardKey,
  playerId,
  displayLabel,
  score,
  eventId,
  authoritySource,
  trustedAuthorities,
  minScore = 0,
  maxScore = 10_000_000,
  nowUtcMs,
}) {
  const validBoard = requireKey(boardKey, 'boardKey');
  const validEventId = requireKey(eventId, 'eventId');
  const validPlayer = requirePlayerId(playerId);

  if (typeof authoritySource !== 'string' || authoritySource.trim().length < 2 || authoritySource.length > 64) {
    throw new LeaderboardError('AUTHORITY_REQUIRED', 'Explicit server-side authoritySource is required');
  }
  const normalizedAuthority = authoritySource.trim().toLowerCase();
  if (UNTRUSTED_AUTHORITIES.has(normalizedAuthority)) {
    throw new LeaderboardError(
      'UNTRUSTED_AUTHORITY',
      `authoritySource "${authoritySource}" is client-originated and cannot ingest scores`
    );
  }
  if (trustedAuthorities !== undefined) {
    const allowed = new Set(trustedAuthorities.map((s) => String(s).trim().toLowerCase()));
    if (!allowed.has(normalizedAuthority)) {
      throw new LeaderboardError(
        'UNTRUSTED_AUTHORITY',
        `authoritySource "${authoritySource}" is not in trustedAuthorities`
      );
    }
  }

  if (typeof displayLabel !== 'string') {
    throw new LeaderboardError('INVALID_INPUT', 'displayLabel must be a string');
  }
  const cleanLabel = displayLabel.trim();
  if (cleanLabel.length < 1 || cleanLabel.length > 40) {
    throw new LeaderboardError('INVALID_INPUT', 'displayLabel must be between 1 and 40 characters');
  }

  if (!Number.isSafeInteger(score) || score < minScore || score > maxScore) {
    throw new LeaderboardError('INVALID_SCORE', `score must be an integer between ${minScore} and ${maxScore}`);
  }

  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new LeaderboardError('INVALID_INPUT', 'nowUtcMs must be a non-negative integer');
  }

  const eventScopeKey = `${validBoard}::${validEventId}`;
  const entryKey = `${validBoard}::${validPlayer}`;

  const eventRes = await db.run(sql`
    INSERT INTO gb_leaderboard_events (
      board_key, event_id, event_scope_key, player_id, authority_source, score, recorded_at_ms
    )
    VALUES (
      ${validBoard}, ${validEventId}, ${eventScopeKey}, ${validPlayer}, ${normalizedAuthority}, ${score}, ${nowMs}
    )
    ON CONFLICT(event_scope_key) DO NOTHING
    RETURNING *
  `);

  if (eventRes.rows.length === 0) {
    const existingEvent = await db.get(sql`
      SELECT * FROM gb_leaderboard_events WHERE event_scope_key = ${eventScopeKey}
    `);
    if (!existingEvent) {
      throw new LeaderboardError('STORAGE_ERROR', 'Failed to record or inspect leaderboard event');
    }
    if (existingEvent.player_id !== validPlayer || Number(existingEvent.score) !== score) {
      throw new LeaderboardError('EVENT_REPLAY_CONFLICT', 'eventId was already ingested with a different player or score');
    }
    const existingEntry = await db.get(sql`
      SELECT * FROM gb_leaderboard_entries WHERE entry_key = ${entryKey}
    `);
    return {
      accepted: false,
      duplicate: true,
      entry: existingEntry ? mapEntry(existingEntry) : null,
    };
  }

  const upsertRes = await db.run(sql`
    INSERT INTO gb_leaderboard_entries (
      board_key, player_id, entry_key, display_label, best_score, last_score, attempts, achieved_at_ms, updated_at_ms
    )
    VALUES (
      ${validBoard}, ${validPlayer}, ${entryKey}, ${cleanLabel}, ${score}, ${score}, 1, ${nowMs}, ${nowMs}
    )
    ON CONFLICT(entry_key) DO UPDATE SET
      display_label = excluded.display_label,
      last_score = excluded.last_score,
      attempts = gb_leaderboard_entries.attempts + 1,
      achieved_at_ms = CASE
        WHEN excluded.best_score > gb_leaderboard_entries.best_score THEN excluded.achieved_at_ms
        ELSE gb_leaderboard_entries.achieved_at_ms
      END,
      best_score = CASE
        WHEN excluded.best_score > gb_leaderboard_entries.best_score THEN excluded.best_score
        ELSE gb_leaderboard_entries.best_score
      END,
      updated_at_ms = excluded.updated_at_ms
    RETURNING *
  `);

  return {
    accepted: true,
    duplicate: false,
    entry: mapEntry(upsertRes.rows[0]),
  };
}

/**
 * Fetch deterministic top standings for a board and optional viewer rank.
 * @param {object} input
 * @param {string} input.boardKey
 * @param {number} [input.limit=20]
 * @param {string|number} [input.viewerPlayerId]
 * @returns {Promise<{ boardKey: string, standings: Array<ReturnType<typeof mapEntry> & { rank: number }>, viewer: (ReturnType<typeof mapEntry> & { rank: number }) | null }>}
 */
export async function getLeaderboard({ boardKey, limit = 20, viewerPlayerId }) {
  const validBoard = requireKey(boardKey, 'boardKey');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new LeaderboardError('INVALID_LIMIT', 'limit must be an integer between 1 and 100');
  }

  const rows = await db.all(sql`
    SELECT * FROM gb_leaderboard_entries
    WHERE board_key = ${validBoard}
    ORDER BY best_score DESC, achieved_at_ms ASC, player_id ASC
    LIMIT ${limit}
  `);

  const standings = rows.map((row, idx) => ({
    rank: idx + 1,
    ...mapEntry(row),
  }));

  let viewer = null;
  if (viewerPlayerId !== undefined && viewerPlayerId !== null) {
    const validViewer = requirePlayerId(viewerPlayerId);
    const entryKey = `${validBoard}::${validViewer}`;
    const viewerRow = await db.get(sql`
      SELECT * FROM gb_leaderboard_entries WHERE entry_key = ${entryKey}
    `);
    if (viewerRow) {
      const ahead = await db.get(sql`
        SELECT COUNT(*) AS ahead_count
        FROM gb_leaderboard_entries
        WHERE board_key = ${validBoard}
          AND (
            best_score > ${Number(viewerRow.best_score)}
            OR (best_score = ${Number(viewerRow.best_score)} AND achieved_at_ms < ${Number(viewerRow.achieved_at_ms)})
            OR (
              best_score = ${Number(viewerRow.best_score)}
              AND achieved_at_ms = ${Number(viewerRow.achieved_at_ms)}
              AND player_id < ${validViewer}
            )
          )
      `);
      viewer = {
        rank: Number(ahead?.ahead_count ?? 0) + 1,
        ...mapEntry(viewerRow),
      };
    }
  }

  return { boardKey: validBoard, standings, viewer };
}
