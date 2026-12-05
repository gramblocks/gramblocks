import { db } from 'sdk';
import { sql } from 'sdk/db';

const TOPIC_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const VALID_SOURCES = new Set(['bot_command', 'mini_app', 'callback']);

/** Hard upper bound for a single batch read to prevent unbounded scans or mass-send loops. */
export const MAX_BATCH_SIZE = 50;

/**
 * Structured error thrown by subscriber-preferences operations.
 */
export class PreferencesError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'PreferencesError';
    this.code = code;
  }
}

/**
 * @param {string|number} value
 * @returns {string}
 */
function requireUserId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new PreferencesError('INVALID_INPUT', 'userId must be a positive integer or non-empty string');
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new PreferencesError('INVALID_INPUT', 'userId must be a non-empty string up to 64 chars');
  }
  return value.trim();
}

/**
 * @param {unknown} topic
 * @returns {string}
 */
function requireTopic(topic) {
  if (typeof topic !== 'string' || !TOPIC_RE.test(topic)) {
    throw new PreferencesError('INVALID_INPUT', `topic must match ${TOPIC_RE}`);
  }
  return topic;
}

/**
 * @param {Record<string, unknown>} row
 */
function mapPreference(row) {
  return {
    id: Number(row.id),
    userId: String(row.user_id),
    topic: String(row.topic),
    optedIn: Number(row.opted_in) === 1,
    consentSource: String(row.consent_source),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/**
 * Explicitly opt a user in or out of a single topic.
 * @param {object} input
 * @param {string|number} input.userId
 * @param {string} input.topic
 * @param {boolean} input.optedIn
 * @param {'bot_command'|'mini_app'|'callback'} [input.consentSource='bot_command']
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<ReturnType<typeof mapPreference>>}
 */
export async function setPreference({
  userId,
  topic,
  optedIn,
  consentSource = 'bot_command',
  nowUtcMs,
}) {
  const validUser = requireUserId(userId);
  const validTopic = requireTopic(topic);
  if (typeof optedIn !== 'boolean') {
    throw new PreferencesError('INVALID_INPUT', 'optedIn must be an explicit boolean');
  }
  if (!VALID_SOURCES.has(consentSource)) {
    throw new PreferencesError('INVALID_INPUT', 'consentSource must be bot_command, mini_app, or callback');
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new PreferencesError('INVALID_INPUT', 'nowUtcMs must be a non-negative integer');
  }

  const prefKey = `${validTopic}::${validUser}`;
  const optedInInt = optedIn ? 1 : 0;

  const res = await db.run(sql`
    INSERT INTO gb_subscriber_preferences (
      user_id, topic, pref_key, opted_in, consent_source, updated_at_ms
    )
    VALUES (${validUser}, ${validTopic}, ${prefKey}, ${optedInInt}, ${consentSource}, ${nowMs})
    ON CONFLICT(pref_key) DO UPDATE SET
      opted_in = excluded.opted_in,
      consent_source = excluded.consent_source,
      updated_at_ms = excluded.updated_at_ms
    RETURNING *
  `);

  return mapPreference(res.rows[0]);
}

/**
 * Fetch all stored topic preferences for a single user.
 * @param {object} input
 * @param {string|number} input.userId
 * @returns {Promise<Array<ReturnType<typeof mapPreference>>>}
 */
export async function getUserPreferences({ userId }) {
  const validUser = requireUserId(userId);
  const rows = await db.all(sql`
    SELECT * FROM gb_subscriber_preferences
    WHERE user_id = ${validUser}
    ORDER BY topic ASC
  `);
  return rows.map(mapPreference);
}

/**
 * Opt a user out of all currently recorded topics immediately.
 * @param {object} input
 * @param {string|number} input.userId
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ updatedCount: number }>}
 */
export async function withdrawAll({ userId, nowUtcMs }) {
  const validUser = requireUserId(userId);
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  const res = await db.run(sql`
    UPDATE gb_subscriber_preferences
    SET opted_in = 0, updated_at_ms = ${nowMs}
    WHERE user_id = ${validUser} AND opted_in = 1
  `);
  return { updatedCount: Number(res.rowsAffected) };
}

/**
 * Read a single bounded cursor-paginated batch of currently opted-in user IDs for a topic.
 * Never performs automated message sending; callers control delivery outside this store.
 * @param {object} input
 * @param {string} input.topic
 * @param {number} [input.afterId=0]
 * @param {number} [input.limit=25]
 * @returns {Promise<{ items: Array<ReturnType<typeof mapPreference>>, nextCursor: number|null, hasMore: boolean }>}
 */
export async function getOptedInBatch({ topic, afterId = 0, limit = 25 }) {
  const validTopic = requireTopic(topic);
  if (!Number.isSafeInteger(afterId) || afterId < 0) {
    throw new PreferencesError('INVALID_CURSOR', 'afterId must be a non-negative integer');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new PreferencesError(
      'BATCH_LIMIT_EXCEEDED',
      `limit must be an integer between 1 and ${MAX_BATCH_SIZE}`
    );
  }

  const rows = await db.all(sql`
    SELECT * FROM gb_subscriber_preferences
    WHERE topic = ${validTopic} AND opted_in = 1 AND id > ${afterId}
    ORDER BY id ASC
    LIMIT ${limit + 1}
  `);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(mapPreference);
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null;

  return { items, nextCursor, hasMore };
}
