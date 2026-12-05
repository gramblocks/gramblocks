import { db } from 'sdk';
import { sql } from 'sdk/db';

const CODE_RE = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const CAMPAIGN_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/**
 * Structured error thrown by referral-attribution operations.
 */
export class ReferralError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ReferralError';
    this.code = code;
  }
}

/**
 * @param {string|number} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireUserId(value, fieldName) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ReferralError('INVALID_INPUT', `${fieldName} must be a positive integer or non-empty string`);
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new ReferralError('INVALID_INPUT', `${fieldName} must be a non-empty string up to 64 chars`);
  }
  return value.trim();
}

/**
 * @param {unknown} code
 * @returns {string}
 */
function requireCode(code) {
  if (typeof code !== 'string') {
    throw new ReferralError('INVALID_CODE', 'Referral code must be a string');
  }
  const normalized = code.trim().toLowerCase();
  if (!CODE_RE.test(normalized)) {
    throw new ReferralError('INVALID_CODE', `Referral code must match ${CODE_RE}`);
  }
  return normalized;
}

/**
 * @param {Record<string, unknown>} row
 */
function mapCode(row) {
  return {
    code: String(row.code),
    ownerUserId: String(row.owner_user_id),
    campaignKey: String(row.campaign_key),
    active: Number(row.active) === 1,
    createdAtMs: Number(row.created_at_ms),
  };
}

/**
 * @param {Record<string, unknown>} row
 */
function mapAttribution(row) {
  return {
    referredUserId: String(row.referred_user_id),
    referrerUserId: String(row.referrer_user_id),
    code: String(row.code),
    campaignKey: String(row.campaign_key),
    attributedAtMs: Number(row.attributed_at_ms),
  };
}

/**
 * Register a referral code owned by ownerUserId idempotently.
 * @param {object} input
 * @param {string} input.code
 * @param {string|number} input.ownerUserId
 * @param {string} [input.campaignKey='default']
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ created: boolean, referralCode: ReturnType<typeof mapCode> }>}
 */
export async function registerReferralCode({ code, ownerUserId, campaignKey = 'default', nowUtcMs }) {
  const validCode = requireCode(code);
  const owner = requireUserId(ownerUserId, 'ownerUserId');
  if (typeof campaignKey !== 'string' || !CAMPAIGN_RE.test(campaignKey)) {
    throw new ReferralError('INVALID_INPUT', `campaignKey must match ${CAMPAIGN_RE}`);
  }
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();

  const insertRes = await db.run(sql`
    INSERT INTO gb_referral_codes (code, owner_user_id, campaign_key, active, created_at_ms)
    VALUES (${validCode}, ${owner}, ${campaignKey}, 1, ${nowMs})
    ON CONFLICT(code) DO NOTHING
    RETURNING *
  `);

  if (insertRes.rows.length === 1) {
    return { created: true, referralCode: mapCode(insertRes.rows[0]) };
  }

  const existing = await db.get(sql`SELECT * FROM gb_referral_codes WHERE code = ${validCode}`);
  if (!existing) {
    throw new ReferralError('STORAGE_ERROR', 'Failed to register referral code');
  }
  if (existing.owner_user_id !== owner || existing.campaign_key !== campaignKey) {
    throw new ReferralError('CODE_TAKEN', `Referral code ${validCode} is already registered to another owner or campaign`);
  }
  return { created: false, referralCode: mapCode(existing) };
}

/**
 * Deactivate a referral code. Only the code owner can deactivate it.
 * @param {object} input
 * @param {string} input.code
 * @param {string|number} input.ownerUserId
 * @returns {Promise<ReturnType<typeof mapCode>>}
 */
export async function deactivateReferralCode({ code, ownerUserId }) {
  const validCode = requireCode(code);
  const owner = requireUserId(ownerUserId, 'ownerUserId');

  const res = await db.run(sql`
    UPDATE gb_referral_codes
    SET active = 0
    WHERE code = ${validCode} AND owner_user_id = ${owner}
    RETURNING *
  `);
  if (res.rows.length === 1) {
    return mapCode(res.rows[0]);
  }
  const existing = await db.get(sql`SELECT * FROM gb_referral_codes WHERE code = ${validCode}`);
  if (!existing) {
    throw new ReferralError('CODE_NOT_FOUND', `Referral code ${validCode} does not exist`);
  }
  throw new ReferralError('FORBIDDEN', 'Only the code owner can deactivate this referral code');
}

/**
 * Atomically record immutable first-touch attribution for referredUserId.
 * Rejects self-referral and inactive/missing codes when no prior attribution exists.
 * Never overwrites an existing attribution.
 * @param {object} input
 * @param {string|number} input.referredUserId
 * @param {string} input.code
 * @param {number} [input.nowUtcMs]
 * @returns {Promise<{ attributed: boolean, firstTouchImmutable: boolean, attribution: ReturnType<typeof mapAttribution> }>}
 */
export async function attributeFirstTouch({ referredUserId, code, nowUtcMs }) {
  const referred = requireUserId(referredUserId, 'referredUserId');
  const validCode = requireCode(code);
  const nowMs = nowUtcMs !== undefined ? nowUtcMs : Date.now();

  const insertRes = await db.run(sql`
    INSERT INTO gb_referral_attributions (
      referred_user_id, referrer_user_id, code, campaign_key, attributed_at_ms
    )
    SELECT
      ${referred}, c.owner_user_id, c.code, c.campaign_key, ${nowMs}
    FROM gb_referral_codes c
    WHERE c.code = ${validCode}
      AND c.active = 1
      AND c.owner_user_id != ${referred}
    ON CONFLICT(referred_user_id) DO NOTHING
    RETURNING *
  `);

  if (insertRes.rows.length === 1) {
    return {
      attributed: true,
      firstTouchImmutable: true,
      attribution: mapAttribution(insertRes.rows[0]),
    };
  }

  const existingAttr = await db.get(sql`
    SELECT * FROM gb_referral_attributions WHERE referred_user_id = ${referred}
  `);
  if (existingAttr) {
    return {
      attributed: false,
      firstTouchImmutable: true,
      attribution: mapAttribution(existingAttr),
    };
  }

  const refCode = await db.get(sql`SELECT * FROM gb_referral_codes WHERE code = ${validCode}`);
  if (!refCode) {
    throw new ReferralError('CODE_NOT_FOUND', `Referral code ${validCode} does not exist`);
  }
  if (refCode.owner_user_id === referred) {
    throw new ReferralError('SELF_REFERRAL_FORBIDDEN', 'Users cannot refer themselves');
  }
  if (Number(refCode.active) !== 1) {
    throw new ReferralError('CODE_INACTIVE', `Referral code ${validCode} is inactive`);
  }
  throw new ReferralError('STORAGE_ERROR', 'Failed to attribute referral');
}

/**
 * Look up the immutable first-touch attribution for a referred user.
 * @param {object} input
 * @param {string|number} input.referredUserId
 * @returns {Promise<ReturnType<typeof mapAttribution>|null>}
 */
export async function getAttribution({ referredUserId }) {
  const referred = requireUserId(referredUserId, 'referredUserId');
  const row = await db.get(sql`
    SELECT * FROM gb_referral_attributions WHERE referred_user_id = ${referred}
  `);
  return row ? mapAttribution(row) : null;
}

/**
 * Get aggregate attribution count and bounded code breakdown for a referrer without exposing referred user IDs.
 * @param {object} input
 * @param {string|number} input.referrerUserId
 * @returns {Promise<{ referrerUserId: string, totalAttributed: number, byCode: Array<{ code: string, campaignKey: string, count: number }> }>}
 */
export async function getReferrerStats({ referrerUserId }) {
  const referrer = requireUserId(referrerUserId, 'referrerUserId');
  const rows = await db.all(sql`
    SELECT code, campaign_key, COUNT(*) AS total
    FROM gb_referral_attributions
    WHERE referrer_user_id = ${referrer}
    GROUP BY code, campaign_key
    ORDER BY total DESC, code ASC
  `);
  const byCode = rows.map((r) => ({
    code: String(r.code),
    campaignKey: String(r.campaign_key),
    count: Number(r.total),
  }));
  const totalAttributed = byCode.reduce((acc, item) => acc + item.count, 0);
  return { referrerUserId: referrer, totalAttributed, byCode };
}
