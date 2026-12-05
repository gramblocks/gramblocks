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
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options);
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
 * Numeric Bot API code from the SDK (`BotApiError.code`) or a raw `error_code`.
 * A 4xx code is a definite refusal. Transport failures, 5xx, and missing codes are ambiguous.
 * @param {unknown} err
 * @returns {number | null}
 */
function botApiCode(err) {
  if (!err || typeof err !== 'object') return null;
  const candidate = /** @type {{ code?: unknown, error_code?: unknown }} */ (err);
  if (Number.isInteger(candidate.code)) return candidate.code;
  if (Number.isInteger(candidate.error_code)) return candidate.error_code;
  return null;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isKnownPublishRefusal(err) {
  const code = botApiCode(err);
  return code != null && code >= 400 && code < 500;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function describePublishError(err) {
  if (err instanceof Error && err.message) return err.message.slice(0, 300);
  return 'Publish failed';
}

/**
 * @param {number} itemId
 * @param {string} errMsg
 */
async function releaseKnownRefusal(itemId, errMsg) {
  await db.run(sql`
    UPDATE gb_editorial_items
    SET status = 'approved', publish_claimed_by = NULL, publish_claimed_at_ms = NULL, last_publish_error = ${errMsg}
    WHERE id = ${itemId} AND status = 'publishing'
  `);
}

/**
 * Hold the claim after an ambiguous send. Does not return the item to approved.
 * @param {number} itemId
 * @param {unknown} err
 * @param {string} errMsg
 */
async function holdAmbiguousOutcome(itemId, err, errMsg) {
  const updated = await db.run(sql`
    UPDATE gb_editorial_items
    SET status = 'outcome_unknown', last_publish_error = ${errMsg}
    WHERE id = ${itemId} AND status = 'publishing'
  `);
  if (Number(updated.rowsAffected) < 1) {
    const current = await db.get(sql`SELECT status FROM gb_editorial_items WHERE id = ${itemId}`);
    const status = current ? String(current.status) : 'missing';
    throw new EditorialError(
      'PUBLISH_SUPERSEDED',
      `Editorial item ${itemId} is ${status} after an ambiguous send; that state was preserved`,
      err instanceof Error ? { cause: err } : undefined,
    );
  }
  throw new EditorialError(
    'OUTCOME_UNKNOWN',
    errMsg,
    err instanceof Error ? { cause: err } : undefined,
  );
}

/**
 * @param {number} itemId
 */
async function preservedEditorialOutcome(itemId) {
  const current = await db.get(sql`SELECT * FROM gb_editorial_items WHERE id = ${itemId}`);
  if (!current) {
    throw new EditorialError('ITEM_NOT_FOUND', `Editorial item ${itemId} does not exist`);
  }
  if (current.status === 'published') {
    return { reconciled: false, alreadyPublished: true, preserved: true, sent: false, item: mapItem(current) };
  }
  throw new EditorialError(
    'STATE_CHANGED',
    `Editorial item ${itemId} is ${current.status}; reconciliation left that state in place`,
  );
}

/**
 * Explicit publish boundary: atomically claims an approved item, then calls sendMessage.
 * A 4xx Bot API refusal releases the claim back to approved. Any other result keeps the
 * claim (`outcome_unknown` or a stuck `publishing` row) and does not send again.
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
    if (existing.status === 'outcome_unknown') {
      throw new EditorialError(
        'OUTCOME_UNKNOWN',
        `Editorial item ${itemId} has an unknown publish outcome and was not sent again`,
      );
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

  let sent;
  try {
    sent = await api.sendMessage(payload);
  } catch (err) {
    const errMsg = describePublishError(err);
    if (isKnownPublishRefusal(err)) {
      await releaseKnownRefusal(itemId, errMsg);
      throw err;
    }
    await holdAmbiguousOutcome(itemId, err, errMsg);
  }

  if (!sent || !Number.isInteger(sent.message_id) || sent.message_id <= 0) {
    await holdAmbiguousOutcome(itemId, new Error('sendMessage returned no message_id'), 'sendMessage returned no message_id');
  }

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
  if (publishedRes.rows.length !== 1) {
    const preserved = await preservedEditorialOutcome(itemId);
    if (preserved.alreadyPublished) return { published: false, alreadyPublished: true, item: preserved.item };
    throw new EditorialError('PUBLISH_SUPERSEDED', `Editorial item ${itemId} changed during publish; that state was preserved`);
  }
  return {
    published: true,
    alreadyPublished: false,
    item: mapItem(publishedRes.rows[0]),
  };
}

/**
 * Record a verified outcome for a stuck editorial publish claim.
 * Never calls the Bot API. `publishing` may still be in flight, so pass
 * confirmStuckClaim only after that attempt has stopped. `outcome_unknown`
 * means the attempt already finished without a definite 4xx refusal.
 *
 * Residual: this does not ask Telegram whether the message exists. A wrong
 * not_delivered lets a later publishItem send a new copy. If the original
 * attempt is still running, confirmStuckClaim can race it; the conditional
 * update will not overwrite a row that already left the claim.
 * @param {object} input
 * @param {number} input.itemId
 * @param {string|number} input.actorId
 * @param {'delivered'|'not_delivered'} input.resolution
 * @param {number} [input.messageId]
 * @param {string|number} [input.targetChatId]
 * @param {boolean} [input.confirmStuckClaim=false]
 * @param {number} [input.nowUtcMs]
 */
export async function reconcilePublishOutcome({
  itemId,
  actorId,
  resolution,
  messageId,
  targetChatId,
  confirmStuckClaim = false,
  nowUtcMs,
}) {
  if (!Number.isSafeInteger(itemId) || itemId <= 0) {
    throw new EditorialError('INVALID_INPUT', 'itemId must be a positive integer');
  }
  const actor = requireActorId(actorId, 'actorId');
  await assertActorRole(actor, PUBLISH_ROLES);
  if (resolution !== 'delivered' && resolution !== 'not_delivered') {
    throw new EditorialError('INVALID_RESOLUTION', 'resolution must be delivered or not_delivered');
  }

  const existing = await db.get(sql`SELECT * FROM gb_editorial_items WHERE id = ${itemId}`);
  if (!existing) {
    throw new EditorialError('ITEM_NOT_FOUND', `Editorial item ${itemId} does not exist`);
  }
  if (existing.status === 'published') {
    return { reconciled: false, alreadyPublished: true, sent: false, item: mapItem(existing) };
  }
  if (existing.status !== 'publishing' && existing.status !== 'outcome_unknown') {
    throw new EditorialError(
      'INVALID_STATE',
      `Editorial item ${itemId} cannot be reconciled from status ${existing.status}`,
    );
  }
  if (existing.status === 'publishing' && confirmStuckClaim !== true) {
    throw new EditorialError(
      'PUBLISH_IN_PROGRESS',
      'confirmStuckClaim is required to reconcile a publishing claim that may still be in flight',
    );
  }

  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  if (resolution === 'delivered') {
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      throw new EditorialError('INVALID_INPUT', 'messageId must be a positive integer for delivered');
    }
    if (targetChatId === undefined || targetChatId === null || String(targetChatId).trim().length === 0) {
      throw new EditorialError('INVALID_INPUT', 'targetChatId is required');
    }
    const updated = await db.run(sql`
      UPDATE gb_editorial_items
      SET
        status = 'published',
        published_chat_id = ${String(targetChatId)},
        published_message_id = ${messageId},
        published_at_ms = ${nowMs},
        last_publish_error = NULL
      WHERE id = ${itemId} AND status IN ('publishing', 'outcome_unknown')
      RETURNING *
    `);
    if (updated.rows.length !== 1) return preservedEditorialOutcome(itemId);
    return { reconciled: true, resolution: 'delivered', sent: false, item: mapItem(updated.rows[0]) };
  }

  const updated = await db.run(sql`
    UPDATE gb_editorial_items
    SET
      status = 'approved',
      publish_claimed_by = NULL,
      publish_claimed_at_ms = NULL,
      last_publish_error = ${'reconciled_not_delivered'}
    WHERE id = ${itemId} AND status IN ('publishing', 'outcome_unknown')
    RETURNING *
  `);
  if (updated.rows.length !== 1) return preservedEditorialOutcome(itemId);
  return { reconciled: true, resolution: 'not_delivered', sent: false, item: mapItem(updated.rows[0]) };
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
