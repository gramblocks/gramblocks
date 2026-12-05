import { api, db } from 'sdk';
import { sql } from 'sdk/db';

const KEY_RE = /^[a-zA-Z0-9:_-]{2,80}$/;
const VALID_ROLES = new Set(['contributor', 'editor', 'publisher', 'admin']);
const SUBMIT_ROLES = new Set(['contributor', 'editor', 'publisher', 'admin']);
const REVIEW_ROLES = new Set(['editor', 'admin']);
const PUBLISH_ROLES = new Set(['publisher', 'admin']);

/**
 * Structured error thrown by editorial-queue operations.
 */
export class EditorialError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'EditorialError';
    this.code = code;
  }
}

/**
 * @param {string|number} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireActorId(value, fieldName = 'actorId') {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new EditorialError('INVALID_INPUT', `${fieldName} must be a positive integer or non-empty string`);
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new EditorialError('INVALID_INPUT', `${fieldName} must be a non-empty string up to 64 chars`);
  }
  return value.trim();
}

/**
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireKey(value, fieldName) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) {
    throw new EditorialError('INVALID_INPUT', `${fieldName} must match ${KEY_RE}`);
  }
  return value;
}

/**
 * @param {string} actorId
 * @param {Set<string>} allowedRoles
 */
async function assertActorRole(actorId, allowedRoles) {
  const actor = await db.get(sql`SELECT * FROM gb_editorial_actors WHERE actor_id = ${actorId}`);
  if (!actor || Number(actor.active) !== 1 || !allowedRoles.has(String(actor.role))) {
    throw new EditorialError('UNAUTHORIZED_ACTOR', `Actor ${actorId} is not authorized for this action`);
  }
  return actor;
}

/**
 * @param {Record<string, unknown>} row
 */
function mapItem(row) {
  return {
    id: Number(row.id),
    channelKey: String(row.channel_key),
    authorId: String(row.author_id),
    title: String(row.title),
    body: String(row.body),
    status: String(row.status),
    reviewedBy: row.reviewed_by === null || row.reviewed_by === undefined ? null : String(row.reviewed_by),
    reviewNote: row.review_note === null || row.review_note === undefined ? null : String(row.review_note),
    reviewedAtMs: row.reviewed_at_ms === null || row.reviewed_at_ms === undefined ? null : Number(row.reviewed_at_ms),
    publishedChatId: row.published_chat_id === null || row.published_chat_id === undefined ? null : String(row.published_chat_id),
    publishedMessageId:
      row.published_message_id === null || row.published_message_id === undefined ? null : Number(row.published_message_id),
    publishedAtMs: row.published_at_ms === null || row.published_at_ms === undefined ? null : Number(row.published_at_ms),
    lastPublishError:
      row.last_publish_error === null || row.last_publish_error === undefined ? null : String(row.last_publish_error),
    createdAtMs: Number(row.created_at_ms),
  };
}

/**
 * Assign or update an actor's editorial role.
 * @param {object} input
 * @param {string|number} input.actorId
 * @param {'contributor'|'editor'|'publisher'|'admin'} input.role
 * @param {boolean} [input.active=true]
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ actorId: string, role: string, active: boolean, updatedAtMs: number }>}
 */
export async function setActorRole({ actorId, role, active = true, nowUtcMs }) {
  const validActor = requireActorId(actorId);
  if (!VALID_ROLES.has(role)) {
    throw new EditorialError('INVALID_ROLE', 'role must be contributor, editor, publisher, or admin');
  }
  if (typeof active !== 'boolean') {
    throw new EditorialError('INVALID_INPUT', 'active must be a boolean');
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  const activeInt = active ? 1 : 0;

  const res = await db.run(sql`
    INSERT INTO gb_editorial_actors (actor_id, role, active, updated_at_ms)
    VALUES (${validActor}, ${role}, ${activeInt}, ${nowMs})
    ON CONFLICT(actor_id) DO UPDATE SET
      role = excluded.role,
      active = excluded.active,
      updated_at_ms = excluded.updated_at_ms
    RETURNING *
  `);
  const row = res.rows[0];
  return {
    actorId: String(row.actor_id),
    role: String(row.role),
    active: Number(row.active) === 1,
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/**
 * Submit a draft into the review queue. Submitting never approves or publishes.
 * @param {object} input
 * @param {string} input.channelKey
 * @param {string|number} input.authorId
 * @param {string} input.title
 * @param {string} input.body
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<ReturnType<typeof mapItem>>}
 */
export async function submitDraft({ channelKey, authorId, title, body, nowUtcMs }) {
  const validChannel = requireKey(channelKey, 'channelKey');
  const author = requireActorId(authorId, 'authorId');
  await assertActorRole(author, SUBMIT_ROLES);

  if (typeof title !== 'string' || typeof body !== 'string') {
    throw new EditorialError('INVALID_INPUT', 'title and body must be strings');
  }
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  if (cleanTitle.length < 1 || cleanTitle.length > 160) {
    throw new EditorialError('INVALID_INPUT', 'title must be between 1 and 160 characters');
  }
  if (cleanBody.length < 1 || cleanBody.length > 4000) {
    throw new EditorialError('INVALID_INPUT', 'body must be between 1 and 4000 characters');
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();

  const res = await db.run(sql`
    INSERT INTO gb_editorial_items (
      channel_key, author_id, title, body, status, created_at_ms
    )
    VALUES (${validChannel}, ${author}, ${cleanTitle}, ${cleanBody}, 'pending_review', ${nowMs})
    RETURNING *
  `);

  return mapItem(res.rows[0]);
}

/**
 * Approve or reject a pending editorial item. Approving never auto-publishes.
 * By default, authors cannot review their own drafts.
 * @param {object} input
 * @param {number} input.itemId
 * @param {string|number} input.reviewerId
 * @param {'approved'|'rejected'} input.decision
 * @param {string|null} [input.note=null]
 * @param {boolean} [input.allowSelfApproval=false]
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<ReturnType<typeof mapItem>>}
 */
export async function reviewItem({
  itemId,
  reviewerId,
  decision,
  note = null,
  allowSelfApproval = false,
  nowUtcMs,
}) {
  if (!Number.isSafeInteger(itemId) || itemId <= 0) {
    throw new EditorialError('INVALID_INPUT', 'itemId must be a positive integer');
  }
  const reviewer = requireActorId(reviewerId, 'reviewerId');
  await assertActorRole(reviewer, REVIEW_ROLES);

  if (decision !== 'approved' && decision !== 'rejected') {
    throw new EditorialError('INVALID_DECISION', 'decision must be approved or rejected');
  }
  let cleanNote = null;
  if (note !== null && note !== undefined) {
    if (typeof note !== 'string' || note.trim().length > 500) {
      throw new EditorialError('INVALID_INPUT', 'note must be a string up to 500 characters');
    }
    cleanNote = note.trim() || null;
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();

  let updateResult;
  if (allowSelfApproval) {
    updateResult = await db.run(sql`
      UPDATE gb_editorial_items
      SET status = ${decision}, reviewed_by = ${reviewer}, review_note = ${cleanNote}, reviewed_at_ms = ${nowMs}
      WHERE id = ${itemId} AND status = 'pending_review'
      RETURNING *
    `);
  } else {
    updateResult = await db.run(sql`
      UPDATE gb_editorial_items
      SET status = ${decision}, reviewed_by = ${reviewer}, review_note = ${cleanNote}, reviewed_at_ms = ${nowMs}
      WHERE id = ${itemId} AND status = 'pending_review' AND author_id != ${reviewer}
      RETURNING *
    `);
  }

  if (updateResult.rows.length === 1) {
    return mapItem(updateResult.rows[0]);
  }

  const existing = await db.get(sql`SELECT * FROM gb_editorial_items WHERE id = ${itemId}`);
  if (!existing) {
    throw new EditorialError('ITEM_NOT_FOUND', `Editorial item ${itemId} does not exist`);
  }
  if (!allowSelfApproval && existing.author_id === reviewer && existing.status === 'pending_review') {
    throw new EditorialError('SELF_APPROVAL_FORBIDDEN', 'Authors cannot approve or reject their own submissions');
  }
  throw new EditorialError('INVALID_STATE', `Item ${itemId} cannot be reviewed in status ${existing.status}`);
}

/**
 * Explicit publish boundary: atomically claims an approved item, calls Telegram Bot API sendMessage,
 * and either marks it published or rolls back the claim to approved with the error message on failure.
 * @param {object} input
 * @param {number} input.itemId
 * @param {string|number} input.publisherId
 * @param {string|number} input.targetChatId
 * @param {string} [input.parseMode]
 * @param {(item: ReturnType<typeof mapItem>) => string} [input.formatText]
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ published: boolean, alreadyPublished: boolean, item: ReturnType<typeof mapItem> }>}
 */
export async function publishItem({
  itemId,
  publisherId,
  targetChatId,
  parseMode,
  formatText,
  nowUtcMs,
}) {
  if (!Number.isSafeInteger(itemId) || itemId <= 0) {
    throw new EditorialError('INVALID_INPUT', 'itemId must be a positive integer');
  }
  const publisher = requireActorId(publisherId, 'publisherId');
  await assertActorRole(publisher, PUBLISH_ROLES);

  if (targetChatId === undefined || targetChatId === null || String(targetChatId).trim().length === 0) {
    throw new EditorialError('INVALID_INPUT', 'targetChatId is required');
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();

  const claimResult = await db.run(sql`
    UPDATE gb_editorial_items
    SET status = 'publishing', publish_claimed_by = ${publisher}, publish_claimed_at_ms = ${nowMs}
    WHERE id = ${itemId} AND status = 'approved'
    RETURNING *
  `);

  if (claimResult.rows.length === 0) {
    const existing = await db.get(sql`SELECT * FROM gb_editorial_items WHERE id = ${itemId}`);
    if (!existing) {
      throw new EditorialError('ITEM_NOT_FOUND', `Editorial item ${itemId} does not exist`);
    }
    if (existing.status === 'published') {
      return {
        published: false,
        alreadyPublished: true,
        item: mapItem(existing),
      };
    }
    if (existing.status === 'publishing') {
      throw new EditorialError('PUBLISH_IN_PROGRESS', `Editorial item ${itemId} is currently being published`);
    }
    throw new EditorialError('INVALID_STATE', `Editorial item ${itemId} must be approved before publishing (got ${existing.status})`);
  }

  const claimed = mapItem(claimResult.rows[0]);
  const text = formatText ? formatText(claimed) : `${claimed.title}\n\n${claimed.body}`;
  const payload = parseMode
    ? { chat_id: targetChatId, text, parse_mode: parseMode }
    : { chat_id: targetChatId, text };

  try {
    const sent = await api.sendMessage(payload);
    const doneMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
    const publishedRes = await db.run(sql`
      UPDATE gb_editorial_items
      SET
        status = 'published',
        published_chat_id = ${String(targetChatId)},
        published_message_id = ${Number(sent.message_id)},
        published_at_ms = ${doneMs},
        last_publish_error = NULL
      WHERE id = ${itemId} AND status = 'publishing'
      RETURNING *
    `);
    return {
      published: true,
      alreadyPublished: false,
      item: mapItem(publishedRes.rows[0]),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message.slice(0, 300) : 'Publish failed';
    await db.run(sql`
      UPDATE gb_editorial_items
      SET status = 'approved', publish_claimed_by = NULL, publish_claimed_at_ms = NULL, last_publish_error = ${errMsg}
      WHERE id = ${itemId} AND status = 'publishing'
    `);
    throw err;
  }
}

/**
 * List editorial items for a channel, optionally filtered by status.
 * @param {object} input
 * @param {string} input.channelKey
 * @param {string} [input.status]
 * @param {number} [input.limit=20]
 * @returns {Promise<Array<ReturnType<typeof mapItem>>>}
 */
export async function listQueue({ channelKey, status, limit = 20 }) {
  const validChannel = requireKey(channelKey, 'channelKey');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new EditorialError('INVALID_LIMIT', 'limit must be an integer between 1 and 100');
  }
  const rows = status
    ? await db.all(sql`
        SELECT * FROM gb_editorial_items
        WHERE channel_key = ${validChannel} AND status = ${status}
        ORDER BY id DESC
        LIMIT ${limit}
      `)
    : await db.all(sql`
        SELECT * FROM gb_editorial_items
        WHERE channel_key = ${validChannel}
        ORDER BY id DESC
        LIMIT ${limit}
      `);
  return rows.map(mapItem);
}
