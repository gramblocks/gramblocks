import { db } from 'sdk';
import { sql } from 'sdk/db';

const KEY_RE = /^[a-zA-Z0-9:_-]{2,80}$/;
const TOPIC_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/**
 * Structured error thrown by lead-intake operations.
 */
export class LeadIntakeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'LeadIntakeError';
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
    throw new LeadIntakeError('INVALID_INPUT', `${fieldName} must match ${KEY_RE}`);
  }
  return value;
}

/**
 * @param {string|number} value
 * @returns {string}
 */
function requireActorId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new LeadIntakeError('INVALID_INPUT', 'actorId must be a positive integer or non-empty string');
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new LeadIntakeError('INVALID_INPUT', 'actorId must be a non-empty string up to 64 chars');
  }
  return value.trim();
}

/**
 * Canonical payload fingerprint without non-portable crypto globals.
 * @param {{ topic: string, message: string, contactChannel: string|null }} payload
 * @returns {string}
 */
function computePayloadFingerprint(payload) {
  const canonical = JSON.stringify([payload.topic, payload.message, payload.contactChannel]);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${canonical.length}`;
}

/**
 * @param {Record<string, unknown>} row
 */
function mapLead(row) {
  return {
    id: Number(row.id),
    campaignKey: String(row.campaign_key),
    idempotencyKey: String(row.idempotency_key),
    actorId: String(row.actor_id),
    topic: String(row.topic),
    message: String(row.message),
    contactChannel: row.contact_channel === null || row.contact_channel === undefined ? null : String(row.contact_channel),
    consentRecorded: Number(row.consent_recorded) === 1,
    status: String(row.status),
    createdAtMs: Number(row.created_at_ms),
  };
}

/**
 * Submit a privacy-scoped lead with explicit consent and idempotent event receipt.
 * Only explicit inquiry fields are persisted; extra Telegram profile metadata is ignored.
 * @param {object} input
 * @param {string} input.campaignKey
 * @param {string|number} input.idempotencyKey
 * @param {string|number} input.actorId
 * @param {string} input.topic
 * @param {string} input.message
 * @param {string|null} [input.contactChannel=null]
 * @param {boolean} input.consentGiven
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ created: boolean, duplicate: boolean, lead: ReturnType<typeof mapLead> }>}
 */
export async function submitLead({
  campaignKey,
  idempotencyKey,
  actorId,
  topic,
  message,
  contactChannel = null,
  consentGiven,
  nowUtcMs,
}) {
  if (consentGiven !== true) {
    throw new LeadIntakeError('CONSENT_REQUIRED', 'Explicit user consent (consentGiven: true) is required');
  }
  const validCampaign = requireKey(campaignKey, 'campaignKey');
  const rawIdemp = typeof idempotencyKey === 'number' && Number.isSafeInteger(idempotencyKey)
    ? String(idempotencyKey)
    : idempotencyKey;
  const validIdemp = requireKey(rawIdemp, 'idempotencyKey');
  const actor = requireActorId(actorId);

  if (typeof topic !== 'string' || !TOPIC_RE.test(topic)) {
    throw new LeadIntakeError('INVALID_INPUT', `topic must match ${TOPIC_RE}`);
  }
  if (typeof message !== 'string') {
    throw new LeadIntakeError('INVALID_INPUT', 'message must be a string');
  }
  const cleanMessage = message.trim();
  if (cleanMessage.length < 1 || cleanMessage.length > 1000) {
    throw new LeadIntakeError('INVALID_INPUT', 'message must be between 1 and 1000 characters');
  }

  let cleanContact = null;
  if (contactChannel !== null && contactChannel !== undefined) {
    if (typeof contactChannel !== 'string') {
      throw new LeadIntakeError('INVALID_INPUT', 'contactChannel must be a string or null');
    }
    const trimmed = contactChannel.trim();
    if (trimmed.length > 160) {
      throw new LeadIntakeError('INVALID_INPUT', 'contactChannel must be 160 characters or fewer');
    }
    cleanContact = trimmed.length > 0 ? trimmed : null;
  }

  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new LeadIntakeError('INVALID_INPUT', 'nowUtcMs must be a non-negative integer');
  }

  const scopeKey = `${validCampaign}::${validIdemp}`;
  const fingerprint = computePayloadFingerprint({
    topic,
    message: cleanMessage,
    contactChannel: cleanContact,
  });

  const insertResult = await db.run(sql`
    INSERT INTO gb_lead_submissions (
      campaign_key, idempotency_key, scope_key, actor_id, topic, message,
      contact_channel, consent_recorded, payload_fingerprint, status, created_at_ms
    )
    VALUES (
      ${validCampaign}, ${validIdemp}, ${scopeKey}, ${actor}, ${topic}, ${cleanMessage},
      ${cleanContact}, 1, ${fingerprint}, 'received', ${nowMs}
    )
    ON CONFLICT(scope_key) DO NOTHING
    RETURNING *
  `);

  if (insertResult.rows.length === 1) {
    return {
      created: true,
      duplicate: false,
      lead: mapLead(insertResult.rows[0]),
    };
  }

  const existing = await db.get(sql`SELECT * FROM gb_lead_submissions WHERE scope_key = ${scopeKey}`);
  if (!existing) {
    throw new LeadIntakeError('STORAGE_ERROR', 'Failed to insert or read lead submission');
  }
  if (existing.actor_id !== actor) {
    throw new LeadIntakeError('IDENTITY_MISMATCH', 'idempotencyKey is already bound to a different actor');
  }
  if (existing.payload_fingerprint !== fingerprint) {
    throw new LeadIntakeError('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used with a different payload');
  }

  return {
    created: false,
    duplicate: true,
    lead: mapLead(existing),
  };
}

/**
 * Fetch a single lead only if it belongs to actorId.
 * @param {object} input
 * @param {number} input.leadId
 * @param {string|number} input.actorId
 * @returns {Promise<ReturnType<typeof mapLead>|null>}
 */
export async function getLeadForActor({ leadId, actorId }) {
  if (!Number.isSafeInteger(leadId) || leadId <= 0) {
    throw new LeadIntakeError('INVALID_INPUT', 'leadId must be a positive integer');
  }
  const actor = requireActorId(actorId);
  const row = await db.get(sql`
    SELECT * FROM gb_lead_submissions
    WHERE id = ${leadId} AND actor_id = ${actor}
  `);
  return row ? mapLead(row) : null;
}

/**
 * List bounded leads owned by actorId.
 * @param {object} input
 * @param {string|number} input.actorId
 * @param {number} [input.limit=20]
 * @returns {Promise<Array<ReturnType<typeof mapLead>>>}
 */
export async function listLeadsForActor({ actorId, limit = 20 }) {
  const actor = requireActorId(actorId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new LeadIntakeError('INVALID_LIMIT', 'limit must be an integer between 1 and 50');
  }
  const rows = await db.all(sql`
    SELECT * FROM gb_lead_submissions
    WHERE actor_id = ${actor}
    ORDER BY created_at_ms DESC, id DESC
    LIMIT ${limit}
  `);
  return rows.map(mapLead);
}

/**
 * Delete all stored lead submissions for actorId (optionally scoped to one campaignKey).
 * @param {object} input
 * @param {string|number} input.actorId
 * @param {string} [input.campaignKey]
 * @returns {Promise<{ deletedCount: number }>}
 */
export async function purgeLeadsForActor({ actorId, campaignKey }) {
  const actor = requireActorId(actorId);
  let res;
  if (campaignKey !== undefined && campaignKey !== null) {
    const validCampaign = requireKey(campaignKey, 'campaignKey');
    res = await db.run(sql`
      DELETE FROM gb_lead_submissions
      WHERE actor_id = ${actor} AND campaign_key = ${validCampaign}
    `);
  } else {
    res = await db.run(sql`
      DELETE FROM gb_lead_submissions
      WHERE actor_id = ${actor}
    `);
  }
  return { deletedCount: Number(res.rowsAffected) };
}
