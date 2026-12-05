/**
 * Bot `/start` deep-link parser, opaque workflow token store, and single-use
 * replay guard backed by `idempotency-lease`.
 *
 * Telegram limits `?start=<payload>` deep links to 1..64 characters in
 * `[A-Za-z0-9_-]` (up to 64 UTF-8 bytes). Payloads that fit inline are parsed
 * without database state; longer or stateful workflows store an opaque `tok_...`
 * token in `gb_start_deep_links` and guard consumption with `idempotency-lease`.
 *
 * Scope boundary: Mini App launch attribution stays on `mini-app-start-param`,
 * and immutable first-touch referral attribution stays on `referral-attribution`.
 *
 * @see https://core.telegram.org/bots/features#deep-linking
 */

import {
  abortIdempotencyLease,
  beginIdempotencyLease,
  commitIdempotencyLease,
} from "./idempotency-lease.js";

export const MAX_START_PAYLOAD_BYTES = 64;
export const START_PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const TOKEN_PREFIX = "tok_";
export const DEFAULT_LEASE_MS = 30_000;
export const MAX_STORED_PAYLOAD_BYTES = 16_384;

const BOT_USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;
const WORKFLOW_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const INLINE_KIND_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CREATE_SCOPE = "start-deep-link:create";
const CONSUME_SCOPE = "start-deep-link:consume";
const EVENT_SCOPE = "start-deep-link:event";

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * Structured error for programmer/configuration mistakes in start-deep-link.
 */
export class StartDeepLinkError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "StartDeepLinkError";
    this.code = code;
  }
}

/**
 * Compute UTF-8 byte length without Node-only `Buffer`.
 *
 * @param {string} value
 * @returns {number}
 */
export function utf8ByteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Validate a raw `/start` deep-link payload against Telegram's 64-byte and
 * `[A-Za-z0-9_-]` rules.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, raw: string, byteLength: number } | { ok: false, reason: 'empty' | 'not_string' | 'payload_too_long' | 'invalid_charset', byteLength?: number }}
 */
export function validateStartPayload(raw) {
  if (raw == null || raw === "") {
    return { ok: false, reason: "empty" };
  }
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_string" };
  }
  const byteLength = utf8ByteLength(raw);
  if (byteLength > MAX_START_PAYLOAD_BYTES) {
    return { ok: false, reason: "payload_too_long", byteLength };
  }
  if (!START_PAYLOAD_PATTERN.test(raw)) {
    return { ok: false, reason: "invalid_charset", byteLength };
  }
  return { ok: true, raw, byteLength };
}

/**
 * Parse a raw `/start` payload that fits in 64 bytes into an opaque token
 * reference (`tok_<id>`) or a structured inline payload (`<kind>__<arg...>` or raw).
 *
 * @param {unknown} raw
 * @returns {
 *   | { ok: true, raw: string, byteLength: number, mode: 'token', kind: 'token', token: string, payload: string, parts: string[] }
 *   | { ok: true, raw: string, byteLength: number, mode: 'inline', kind: string, payload: string, parts: string[] }
 *   | { ok: false, reason: string, byteLength?: number }
 * }
 */
export function parseStartPayload(raw) {
  const check = validateStartPayload(raw);
  if (!check.ok) {
    return check;
  }

  if (check.raw === TOKEN_PREFIX) {
    return { ok: false, reason: "invalid_token", byteLength: check.byteLength };
  }
  if (check.raw.startsWith(TOKEN_PREFIX)) {
    return {
      ok: true,
      raw: check.raw,
      byteLength: check.byteLength,
      mode: "token",
      kind: "token",
      token: check.raw,
      payload: check.raw.slice(TOKEN_PREFIX.length),
      parts: [],
    };
  }

  if (check.raw.includes("__")) {
    const parts = check.raw.split("__");
    if (parts.length >= 2 && parts.every((part) => part.length > 0)) {
      const [kind, ...rest] = parts;
      return {
        ok: true,
        raw: check.raw,
        byteLength: check.byteLength,
        mode: "inline",
        kind,
        payload: rest.join("__"),
        parts: rest,
      };
    }
  }

  return {
    ok: true,
    raw: check.raw,
    byteLength: check.byteLength,
    mode: "inline",
    kind: "raw",
    payload: check.raw,
    parts: [],
  };
}

/**
 * Parse a `/start` command message text (with optional `@BotUsername` and payload).
 *
 * @param {unknown} text
 * @param {{ botUsername?: string }} [options]
 * @returns {
 *   | { ok: true, hasPayload: false, botTarget: string | null, mode: 'empty', kind: 'empty', raw: null, payload: null, parts: string[], byteLength: 0 }
 *   | { ok: true, hasPayload: true, botTarget: string | null, mode: 'token' | 'inline', kind: string, raw: string, payload: string, parts: string[], byteLength: number, token?: string }
 *   | { ok: false, reason: string, hasPayload?: boolean, botTarget?: string | null, raw?: string, byteLength?: number }
 * }
 */
export function parseStartCommand(text, options = {}) {
  if (typeof text !== "string") {
    return { ok: false, reason: "not_string" };
  }
  const match = text.match(/^\/start(?:@([A-Za-z0-9_]+))?(?=\s|$)([\s\S]*)$/);
  if (!match) {
    return { ok: false, reason: "not_start_command" };
  }

  const botTarget = match[1] ?? null;
  if (botTarget && typeof options.botUsername === "string" && options.botUsername.trim()) {
    const expected = normalizeBotUsername(options.botUsername);
    if (botTarget.toLowerCase() !== expected.toLowerCase()) {
      return { ok: false, reason: "foreign_bot", botTarget };
    }
  }

  const arg = match[2].trim();
  if (arg === "") {
    return {
      ok: true,
      hasPayload: false,
      botTarget,
      mode: "empty",
      kind: "empty",
      raw: null,
      payload: null,
      parts: [],
      byteLength: 0,
    };
  }

  const parsed = parseStartPayload(arg);
  if (!parsed.ok) {
    return {
      ok: false,
      hasPayload: true,
      botTarget,
      raw: arg,
      reason: parsed.reason,
      ...(parsed.byteLength !== undefined ? { byteLength: parsed.byteLength } : {}),
    };
  }

  return {
    ...parsed,
    hasPayload: true,
    botTarget,
  };
}

/**
 * Parse a `/start` command from a Telegram `Message` object.
 *
 * @param {object} message
 * @param {{ botUsername?: string }} [options]
 */
export function parseStartFromMessage(message, options = {}) {
  if (!message || typeof message !== "object") {
    return { ok: false, reason: "missing_message" };
  }
  const parsed = parseStartCommand(message.text, options);
  const userId =
    Number.isSafeInteger(message.from?.id) && message.from.id > 0 ? message.from.id : null;
  const chatId =
    Number.isSafeInteger(message.chat?.id) ? message.chat.id : null;
  return {
    ...parsed,
    userId,
    chatId,
  };
}

/**
 * Encode an inline `/start` payload within Telegram's 64-byte limit.
 * Rejects reserved `tok_` values so callers cannot forge opaque token links.
 *
 * @param {string | { kind: string, payload?: string, parts?: string[] }} input
 * @returns {string}
 */
export function encodeInlinePayload(input) {
  let raw;
  if (typeof input === "string") {
    raw = input;
  } else if (input && typeof input === "object") {
    const { kind, payload, parts } = input;
    if (typeof kind !== "string" || !INLINE_KIND_RE.test(kind) || kind.includes("__")) {
      throw new StartDeepLinkError("INVALID_INPUT", "inline kind must match /^[A-Za-z0-9_-]{1,64}$/ without '__'");
    }
    if (parts !== undefined) {
      if (!Array.isArray(parts) || parts.length === 0 || parts.some((p) => typeof p !== "string" || p.length === 0 || !INLINE_KIND_RE.test(p))) {
        throw new StartDeepLinkError("INVALID_INPUT", "inline parts must be a non-empty array of valid payload segments");
      }
      raw = `${kind}__${parts.join("__")}`;
    } else if (payload !== undefined && payload !== null && payload !== "") {
      if (typeof payload !== "string" || !INLINE_KIND_RE.test(payload)) {
        throw new StartDeepLinkError("INVALID_INPUT", "inline payload must match /^[A-Za-z0-9_-]{1,64}$/");
      }
      raw = `${kind}__${payload}`;
    } else {
      raw = kind;
    }
  } else {
    throw new StartDeepLinkError("INVALID_INPUT", "inline payload input must be a string or descriptor");
  }

  if (raw.startsWith(TOKEN_PREFIX)) {
    throw new StartDeepLinkError("RESERVED_PREFIX", `inline payload cannot start with reserved prefix ${TOKEN_PREFIX}`);
  }
  const check = validateStartPayload(raw);
  if (!check.ok) {
    const code = check.reason === "payload_too_long" ? "PAYLOAD_TOO_LONG" : "INVALID_INPUT";
    throw new StartDeepLinkError(code, `inline payload rejected (${check.reason})`);
  }
  return check.raw;
}

/**
 * Build a Telegram bot `/start` or `/startgroup` deep-link URL.
 *
 * @param {object} options
 * @param {string} options.botUsername
 * @param {string} [options.payload]
 * @param {boolean} [options.startgroup=false]
 * @returns {string}
 */
export function buildStartUrl(options) {
  const { botUsername, payload, startgroup = false } = options || {};
  const username = normalizeBotUsername(botUsername);
  if (payload == null || payload === "") {
    return `https://t.me/${username}`;
  }
  const check = validateStartPayload(payload);
  if (!check.ok) {
    const code = check.reason === "payload_too_long" ? "PAYLOAD_TOO_LONG" : "INVALID_INPUT";
    throw new StartDeepLinkError(code, `deep-link payload rejected (${check.reason})`);
  }
  const param = startgroup ? "startgroup" : "start";
  return `https://t.me/${username}?${param}=${check.raw}`;
}

/**
 * Store an opaque token in `gb_start_deep_links` for workflows that exceed
 * 64 bytes or require single-use, expiration, or user binding.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.workflow
 * @param {unknown} [options.payload={}]
 * @param {boolean} [options.singleUse=true]
 * @param {number | null} [options.maxUses]
 * @param {number | null} [options.ttlMs]
 * @param {number | null} [options.expiresAt]
 * @param {number | null} [options.targetUserId]
 * @param {number | null} [options.createdByUserId]
 * @param {string | null} [options.idempotencyKey]
 * @param {number} [options.leaseMs=30000]
 * @param {string} [options.botUsername]
 * @param {boolean} [options.startgroup=false]
 * @param {number} [options.now]
 */
export async function createStartToken(options) {
  const {
    db,
    workflow,
    payload = {},
    singleUse = true,
    maxUses = null,
    ttlMs = null,
    expiresAt = null,
    targetUserId = null,
    createdByUserId = null,
    idempotencyKey = null,
    leaseMs = DEFAULT_LEASE_MS,
    botUsername,
    startgroup = false,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  assertWorkflow(workflow);
  assertNow(now);
  assertLeaseMs(leaseMs);

  if (typeof singleUse !== "boolean") {
    throw new StartDeepLinkError("INVALID_INPUT", "singleUse must be a boolean");
  }
  const resolvedMaxUses = normalizeMaxUses(singleUse, maxUses);
  const resolvedExpiresAt = normalizeExpiration({ ttlMs, expiresAt, now });
  const resolvedTargetUserId = normalizeOptionalUserId(targetUserId, "targetUserId");
  const resolvedCreatedByUserId = normalizeOptionalUserId(createdByUserId, "createdByUserId");
  const payloadJson = serializePayload(payload);
  const cleanUsername = botUsername ? normalizeBotUsername(botUsername) : null;

  if (idempotencyKey != null) {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 256) {
      throw new StartDeepLinkError("INVALID_INPUT", "idempotencyKey must be a non-empty string <= 256 chars");
    }
    const fingerprint = computeFingerprint([
      workflow,
      payloadJson,
      singleUse,
      resolvedMaxUses,
      resolvedTargetUserId,
      resolvedCreatedByUserId,
    ]);
    const owner = await mintRandomHex(db);
    const lease = await beginIdempotencyLease({
      db,
      scope: CREATE_SCOPE,
      key: idempotencyKey,
      owner,
      leaseMs,
      now,
    });

    if (lease.outcome === "in_flight") {
      throw new StartDeepLinkError("IN_FLIGHT", "Token creation for idempotencyKey is already in flight");
    }
    if (lease.outcome === "committed") {
      const prior = lease.result;
      if (!prior || typeof prior.token !== "string") {
        throw new StartDeepLinkError("STORAGE_ERROR", "Committed create receipt is missing token");
      }
      if (prior.fingerprint !== fingerprint) {
        throw new StartDeepLinkError("IDEMPOTENCY_CONFLICT", "idempotencyKey already bound to different token parameters");
      }
      const existing = await db.get(
        `SELECT * FROM gb_start_deep_links WHERE token = :token`,
        { ":token": prior.token },
      );
      if (!existing) {
        throw new StartDeepLinkError("STORAGE_ERROR", "Stored token missing for committed idempotencyKey");
      }
      return formatCreatedToken(mapTokenRow(existing, now), {
        created: false,
        botUsername: cleanUsername,
        startgroup,
      });
    }

    try {
      const row = await insertTokenRow(db, {
        workflow,
        payloadJson,
        singleUse,
        maxUses: resolvedMaxUses,
        expiresAt: resolvedExpiresAt,
        targetUserId: resolvedTargetUserId,
        createdByUserId: resolvedCreatedByUserId,
        now,
      });
      const commitNow = options?.now !== undefined ? options.now : Date.now();
      const committed = await commitIdempotencyLease({
        db,
        scope: CREATE_SCOPE,
        key: idempotencyKey,
        owner,
        result: { token: row.token, fingerprint },
        now: commitNow,
      });
      if (committed.outcome !== "committed") {
        throw new StartDeepLinkError("LEASE_LOST", `Failed to commit token creation lease (${committed.reason ?? committed.outcome})`);
      }
      return formatCreatedToken(mapTokenRow(row, now), {
        created: true,
        botUsername: cleanUsername,
        startgroup,
      });
    } catch (error) {
      await abortIdempotencyLease({
        db,
        scope: CREATE_SCOPE,
        key: idempotencyKey,
        owner,
        now: options?.now !== undefined ? options.now : Date.now(),
      }).catch(() => {});
      throw error;
    }
  }

  const row = await insertTokenRow(db, {
    workflow,
    payloadJson,
    singleUse,
    maxUses: resolvedMaxUses,
    expiresAt: resolvedExpiresAt,
    targetUserId: resolvedTargetUserId,
    createdByUserId: resolvedCreatedByUserId,
    now,
  });

  return formatCreatedToken(mapTokenRow(row, now), {
    created: true,
    botUsername: cleanUsername,
    startgroup,
  });
}

/**
 * Prepare a `/start` deep-link payload: uses a compact inline payload if it fits
 * within 64 bytes without stateful constraints, or automatically stores an opaque
 * token in `gb_start_deep_links` for longer or stateful workflows.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.workflow
 * @param {unknown} [options.payload]
 * @param {boolean} [options.singleUse]
 * @param {number | null} [options.maxUses]
 * @param {number | null} [options.ttlMs]
 * @param {number | null} [options.expiresAt]
 * @param {number | null} [options.targetUserId]
 * @param {number | null} [options.createdByUserId]
 * @param {string | null} [options.idempotencyKey]
 * @param {number} [options.leaseMs=30000]
 * @param {string} [options.botUsername]
 * @param {boolean} [options.startgroup=false]
 * @param {number} [options.now]
 */
export async function prepareStartLink(options) {
  const {
    db,
    workflow,
    payload,
    singleUse,
    maxUses = null,
    ttlMs = null,
    expiresAt = null,
    targetUserId = null,
    createdByUserId = null,
    idempotencyKey = null,
    botUsername,
    startgroup = false,
  } = options || {};

  assertWorkflow(workflow);

  const requiresToken =
    singleUse === true ||
    maxUses != null ||
    ttlMs != null ||
    expiresAt != null ||
    targetUserId != null ||
    createdByUserId != null ||
    idempotencyKey != null;

  if (!requiresToken) {
    const inlineCandidate = tryEncodeWorkflowInline(workflow, payload);
    if (inlineCandidate !== null) {
      const url = botUsername
        ? buildStartUrl({ botUsername, payload: inlineCandidate, startgroup })
        : null;
      return {
        mode: "inline",
        workflow,
        startPayload: inlineCandidate,
        byteLength: utf8ByteLength(inlineCandidate),
        token: null,
        singleUse: false,
        ...(url ? { url } : {}),
      };
    }
  }

  const created = await createStartToken({
    ...options,
    db,
    payload: payload === undefined ? null : payload,
    singleUse: singleUse ?? true,
  });

  return {
    mode: "token",
    ...created,
  };
}

/**
 * Read-only inspection of a stored opaque token without consuming it.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.token
 * @param {number} [options.now]
 */
export async function getStartToken(options) {
  const { db, token, now = Date.now() } = options || {};
  assertDb(db);
  assertNow(now);
  if (typeof token !== "string" || !START_PAYLOAD_PATTERN.test(token)) {
    return null;
  }
  const row = await db.get(
    `SELECT * FROM gb_start_deep_links WHERE token = :token`,
    { ":token": token },
  );
  return row ? mapTokenRow(row, now) : null;
}

/**
 * Explicitly revoke an active opaque token so later `/start` attempts fail.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.token
 * @param {number} [options.now]
 * @returns {Promise<{ ok: true, token: string, revokedAt: number } | { ok: false, reason: string }>}
 */
export async function revokeStartToken(options) {
  const { db, token, now = Date.now() } = options || {};
  assertDb(db);
  assertNow(now);
  if (typeof token !== "string" || !START_PAYLOAD_PATTERN.test(token)) {
    return { ok: false, reason: "invalid_token" };
  }

  const updated = await db.run(
    `UPDATE gb_start_deep_links
     SET status = 'revoked', revoked_at = :now, updated_at = :now
     WHERE token = :token AND status = 'active'
     RETURNING token, revoked_at`,
    { ":token": token, ":now": now },
  );

  if (updated.rowsAffected > 0) {
    return {
      ok: true,
      token,
      revokedAt: Number(updated.rows[0].revoked_at),
    };
  }

  const existing = await db.get(
    `SELECT status FROM gb_start_deep_links WHERE token = :token`,
    { ":token": token },
  );
  if (!existing) {
    return { ok: false, reason: "token_not_found" };
  }
  if (existing.status === "revoked") {
    return { ok: false, reason: "already_revoked" };
  }
  if (existing.status === "consumed") {
    return { ok: false, reason: "already_consumed" };
  }
  return { ok: false, reason: "not_active" };
}

/**
 * Consume an opaque `/start` token.
 *
 * Single-use tokens acquire an exclusive `idempotency-lease` under
 * `start-deep-link:consume` and fail closed on concurrent or post-commit replay.
 * Reusable tokens (`singleUse: false`) support optional `idempotencyKey`
 * deduplication (e.g. `update_id`) and atomic `maxUses` enforcement.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.token
 * @param {number} options.userId
 * @param {number} [options.now]
 * @param {number} [options.leaseMs=30000]
 * @param {string | null} [options.idempotencyKey]
 * @param {(record: { token: string, workflow: string, payload: unknown, singleUse: boolean, targetUserId: number | null, expiresAt: number | null, userId: number }) => Promise<unknown> | unknown} [options.onRedeem]
 */
export async function consumeStartToken(options) {
  const {
    db,
    token,
    userId,
    now = Date.now(),
    leaseMs = DEFAULT_LEASE_MS,
    idempotencyKey = null,
    onRedeem,
  } = options || {};

  assertDb(db);
  assertPositiveUserId(userId, "userId");
  assertNow(now);
  assertLeaseMs(leaseMs);
  if (onRedeem !== undefined && typeof onRedeem !== "function") {
    throw new StartDeepLinkError("INVALID_INPUT", "onRedeem must be a function");
  }
  if (idempotencyKey != null && (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 180)) {
    throw new StartDeepLinkError("INVALID_INPUT", "idempotencyKey must be a non-empty string <= 180 chars");
  }

  const tokenCheck = validateStartPayload(token);
  if (!tokenCheck.ok || token === TOKEN_PREFIX) {
    return { ok: false, reason: "invalid_token" };
  }

  const row = await db.get(
    `SELECT * FROM gb_start_deep_links WHERE token = :token`,
    { ":token": token },
  );
  const precheck = checkTokenEligibility(row, userId, now);
  if (!precheck.ok) {
    return precheck;
  }

  if (Number(row.single_use) === 1) {
    return consumeSingleUseToken({
      db,
      row,
      userId,
      now,
      hasExplicitNow: options?.now !== undefined,
      leaseMs,
      onRedeem,
    });
  }

  return consumeReusableToken({
    db,
    row,
    userId,
    now,
    hasExplicitNow: options?.now !== undefined,
    leaseMs,
    idempotencyKey,
    onRedeem,
  });
}

/**
 * Resolve an incoming Telegram `/start` update:
 * - Parses payloads up to 64 bytes
 * - Returns `mode: 'empty'` for bare `/start`
 * - Returns `mode: 'inline'` for inline payloads without touching DB
 * - Consumes `tok_...` opaque tokens via `consumeStartToken` + `idempotency-lease`
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} [options.message] Telegram Message object
 * @param {string} [options.text] Raw command text if `message` is omitted
 * @param {number} [options.userId] Telegram user id if `message` is omitted
 * @param {string} [options.botUsername]
 * @param {number} [options.now]
 * @param {number} [options.leaseMs=30000]
 * @param {string | null} [options.idempotencyKey]
 * @param {(record: { token: string, workflow: string, payload: unknown, singleUse: boolean, targetUserId: number | null, expiresAt: number | null, userId: number }) => Promise<unknown> | unknown} [options.onRedeem]
 */
export async function resolveStartDeepLink(options) {
  const {
    db,
    message,
    text,
    userId,
    botUsername,
    now = Date.now(),
    leaseMs = DEFAULT_LEASE_MS,
    idempotencyKey = null,
    onRedeem,
  } = options || {};

  assertDb(db);
  assertNow(now);
  assertLeaseMs(leaseMs);

  const rawText = text !== undefined ? text : message?.text;
  const parsed = parseStartCommand(rawText, { botUsername });
  if (!parsed.ok) {
    return {
      ok: false,
      stage: "parse",
      reason: parsed.reason,
      ...(parsed.raw !== undefined ? { raw: parsed.raw } : {}),
      ...(parsed.byteLength !== undefined ? { byteLength: parsed.byteLength } : {}),
      ...(parsed.botTarget !== undefined ? { botTarget: parsed.botTarget } : {}),
    };
  }

  if (!parsed.hasPayload) {
    return {
      ok: true,
      mode: "empty",
      kind: "empty",
      botTarget: parsed.botTarget,
      raw: null,
      payload: null,
      parts: [],
      byteLength: 0,
    };
  }

  if (parsed.mode === "inline") {
    return {
      ok: true,
      mode: "inline",
      kind: parsed.kind,
      botTarget: parsed.botTarget,
      raw: parsed.raw,
      payload: parsed.payload,
      parts: parsed.parts,
      byteLength: parsed.byteLength,
    };
  }

  const actorId = userId !== undefined ? userId : message?.from?.id;
  if (!Number.isSafeInteger(actorId) || actorId <= 0) {
    return {
      ok: false,
      stage: "auth",
      mode: "token",
      token: parsed.token,
      reason: "missing_actor",
    };
  }

  const consumed = await consumeStartToken({
    db,
    token: parsed.token,
    userId: actorId,
    now,
    leaseMs,
    idempotencyKey,
    onRedeem,
  });

  if (!consumed.ok) {
    return {
      ...consumed,
      stage: "token",
      mode: "token",
      token: parsed.token,
      botTarget: parsed.botTarget,
      raw: parsed.raw,
      byteLength: parsed.byteLength,
    };
  }

  return {
    ...consumed,
    mode: "token",
    kind: "token",
    botTarget: parsed.botTarget,
    raw: parsed.raw,
    byteLength: parsed.byteLength,
  };
}

/**
 * Bounded cleanup of expired, consumed, or revoked tokens.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.now]
 * @param {number} [options.limit=500]
 * @returns {Promise<{ deletedCount: number }>}
 */
export async function pruneExpiredStartTokens(options) {
  const { db, now = Date.now(), limit = 500 } = options || {};
  assertDb(db);
  assertNow(now);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
    throw new StartDeepLinkError("INVALID_INPUT", "limit must be an integer 1..5000");
  }
  const deleted = await db.run(
    `DELETE FROM gb_start_deep_links
     WHERE rowid IN (
       SELECT rowid FROM gb_start_deep_links
       WHERE status IN ('consumed', 'revoked')
          OR (status = 'active' AND expires_at IS NOT NULL AND expires_at <= :now)
       ORDER BY created_at ASC
       LIMIT :limit
     )`,
    { ":now": now, ":limit": limit },
  );
  return { deletedCount: Number(deleted.rowsAffected ?? 0) };
}

async function consumeSingleUseToken({ db, row, userId, now, hasExplicitNow, leaseMs, onRedeem }) {
  const token = String(row.token);
  const owner = await mintRandomHex(db);
  const lease = await beginIdempotencyLease({
    db,
    scope: CONSUME_SCOPE,
    key: token,
    owner,
    leaseMs,
    now,
  });

  if (lease.outcome === "committed") {
    return {
      ok: false,
      reason: "already_consumed",
      token,
      consumedAt: lease.result?.consumedAt ?? (row.consumed_at != null ? Number(row.consumed_at) : null),
      consumedByUserId: lease.result?.consumedByUserId ?? (row.consumed_by_user_id != null ? Number(row.consumed_by_user_id) : null),
    };
  }
  if (lease.outcome === "in_flight") {
    return {
      ok: false,
      reason: "in_flight",
      token,
      leaseExpiresAt: lease.leaseExpiresAt,
    };
  }

  const parsedPayload = JSON.parse(String(row.payload_json));
  let redeemResult;

  try {
    if (onRedeem) {
      redeemResult = await onRedeem({
        token,
        workflow: String(row.workflow),
        payload: parsedPayload,
        singleUse: true,
        targetUserId: row.target_user_id != null ? Number(row.target_user_id) : null,
        expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
        userId,
      });

      const commitNow = hasExplicitNow ? now : Date.now();
      const committed = await commitIdempotencyLease({
        db,
        scope: CONSUME_SCOPE,
        key: token,
        owner,
        result: { consumedAt: commitNow, consumedByUserId: userId },
        now: commitNow,
      });

      if (committed.outcome === "already_committed") {
        return {
          ok: false,
          reason: "already_consumed",
          token,
          consumedAt: committed.result?.consumedAt ?? null,
          consumedByUserId: committed.result?.consumedByUserId ?? null,
        };
      }
      if (committed.outcome !== "committed") {
        return {
          ok: false,
          reason: "lease_lost",
          token,
        };
      }

      const updated = await db.run(
        `UPDATE gb_start_deep_links
         SET status = 'consumed',
             use_count = use_count + 1,
             consumed_at = :now,
             consumed_by_user_id = :user_id,
             updated_at = :now
         WHERE token = :token AND status = 'active'
         RETURNING *`,
        { ":token": token, ":user_id": userId, ":now": commitNow },
      );

      const finalRow = updated.rows[0] ?? (await db.get(`SELECT * FROM gb_start_deep_links WHERE token = :token`, { ":token": token }));
      return {
        ok: true,
        token,
        workflow: String(row.workflow),
        payload: parsedPayload,
        singleUse: true,
        useCount: Number(finalRow?.use_count ?? 1),
        targetUserId: row.target_user_id != null ? Number(row.target_user_id) : null,
        expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
        consumedAt: commitNow,
        consumedByUserId: userId,
        redeemResult,
      };
    }

    const updated = await db.run(
      `UPDATE gb_start_deep_links
       SET status = 'consumed',
           use_count = use_count + 1,
           consumed_at = :now,
           consumed_by_user_id = :user_id,
           updated_at = :now
       WHERE token = :token
         AND status = 'active'
         AND single_use = 1
         AND (expires_at IS NULL OR expires_at > :now)
         AND (target_user_id IS NULL OR target_user_id = :user_id)
       RETURNING *`,
      { ":token": token, ":user_id": userId, ":now": now },
    );

    if (updated.rowsAffected === 0) {
      await abortIdempotencyLease({ db, scope: CONSUME_SCOPE, key: token, owner, now }).catch(() => {});
      const latest = await db.get(`SELECT * FROM gb_start_deep_links WHERE token = :token`, { ":token": token });
      return checkTokenEligibility(latest, userId, now);
    }

    const committed = await commitIdempotencyLease({
      db,
      scope: CONSUME_SCOPE,
      key: token,
      owner,
      result: { consumedAt: now, consumedByUserId: userId },
      now,
    });
    if (committed.outcome !== "committed") {
      return {
        ok: false,
        reason: committed.outcome === "already_committed" ? "already_consumed" : "lease_lost",
        token,
      };
    }

    const saved = updated.rows[0];
    return {
      ok: true,
      token,
      workflow: String(saved.workflow),
      payload: parsedPayload,
      singleUse: true,
      useCount: Number(saved.use_count),
      targetUserId: saved.target_user_id != null ? Number(saved.target_user_id) : null,
      expiresAt: saved.expires_at != null ? Number(saved.expires_at) : null,
      consumedAt: Number(saved.consumed_at),
      consumedByUserId: Number(saved.consumed_by_user_id),
    };
  } catch (error) {
    await abortIdempotencyLease({
      db,
      scope: CONSUME_SCOPE,
      key: token,
      owner,
      now: hasExplicitNow ? now : Date.now(),
    }).catch(() => {});
    throw error;
  }
}

async function consumeReusableToken({ db, row, userId, now, hasExplicitNow, leaseMs, idempotencyKey, onRedeem }) {
  const token = String(row.token);
  const parsedPayload = JSON.parse(String(row.payload_json));
  let owner = null;

  if (idempotencyKey != null) {
    owner = await mintRandomHex(db);
    const eventKey = `${token}:${idempotencyKey}`;
    const lease = await beginIdempotencyLease({
      db,
      scope: EVENT_SCOPE,
      key: eventKey,
      owner,
      leaseMs,
      now,
    });
    if (lease.outcome === "committed") {
      return {
        ok: false,
        reason: "duplicate_event",
        token,
        idempotencyKey,
      };
    }
    if (lease.outcome === "in_flight") {
      return {
        ok: false,
        reason: "in_flight",
        token,
        leaseExpiresAt: lease.leaseExpiresAt,
      };
    }
  }

  try {
    let redeemResult;
    if (onRedeem) {
      redeemResult = await onRedeem({
        token,
        workflow: String(row.workflow),
        payload: parsedPayload,
        singleUse: false,
        targetUserId: row.target_user_id != null ? Number(row.target_user_id) : null,
        expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
        userId,
      });
    }

    const commitNow = hasExplicitNow ? now : Date.now();
    const updated = await db.run(
      `UPDATE gb_start_deep_links
       SET use_count = use_count + 1,
           consumed_at = :now,
           consumed_by_user_id = :user_id,
           updated_at = :now,
           status = CASE WHEN max_uses IS NOT NULL AND use_count + 1 >= max_uses THEN 'consumed' ELSE 'active' END
       WHERE token = :token
         AND status = 'active'
         AND single_use = 0
         AND (expires_at IS NULL OR expires_at > :now)
         AND (target_user_id IS NULL OR target_user_id = :user_id)
         AND (max_uses IS NULL OR use_count < max_uses)
       RETURNING *`,
      { ":token": token, ":user_id": userId, ":now": commitNow },
    );

    if (updated.rowsAffected === 0) {
      if (owner) {
        await abortIdempotencyLease({
          db,
          scope: EVENT_SCOPE,
          key: `${token}:${idempotencyKey}`,
          owner,
          now: commitNow,
        }).catch(() => {});
      }
      const latest = await db.get(`SELECT * FROM gb_start_deep_links WHERE token = :token`, { ":token": token });
      return checkTokenEligibility(latest, userId, commitNow);
    }

    if (owner) {
      const committed = await commitIdempotencyLease({
        db,
        scope: EVENT_SCOPE,
        key: `${token}:${idempotencyKey}`,
        owner,
        result: { userId, consumedAt: commitNow },
        now: commitNow,
      });
      if (committed.outcome !== "committed") {
        return {
          ok: false,
          reason: committed.outcome === "already_committed" ? "duplicate_event" : "lease_lost",
          token,
        };
      }
    }

    const saved = updated.rows[0];
    return {
      ok: true,
      token,
      workflow: String(saved.workflow),
      payload: parsedPayload,
      singleUse: false,
      useCount: Number(saved.use_count),
      maxUses: saved.max_uses != null ? Number(saved.max_uses) : null,
      targetUserId: saved.target_user_id != null ? Number(saved.target_user_id) : null,
      expiresAt: saved.expires_at != null ? Number(saved.expires_at) : null,
      consumedAt: Number(saved.consumed_at),
      consumedByUserId: Number(saved.consumed_by_user_id),
      ...(onRedeem ? { redeemResult } : {}),
    };
  } catch (error) {
    if (owner) {
      await abortIdempotencyLease({
        db,
        scope: EVENT_SCOPE,
        key: `${token}:${idempotencyKey}`,
        owner,
        now: hasExplicitNow ? now : Date.now(),
      }).catch(() => {});
    }
    throw error;
  }
}

function checkTokenEligibility(row, userId, now) {
  if (!row) {
    return { ok: false, reason: "token_not_found" };
  }
  const token = String(row.token);
  if (row.status === "revoked") {
    return {
      ok: false,
      reason: "token_revoked",
      token,
      revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
    };
  }
  if (row.status === "consumed") {
    return {
      ok: false,
      reason: Number(row.single_use) === 1 ? "already_consumed" : "max_uses_reached",
      token,
      consumedAt: row.consumed_at != null ? Number(row.consumed_at) : null,
      consumedByUserId: row.consumed_by_user_id != null ? Number(row.consumed_by_user_id) : null,
    };
  }
  if (row.expires_at != null && Number(row.expires_at) <= now) {
    return {
      ok: false,
      reason: "token_expired",
      token,
      expiresAt: Number(row.expires_at),
    };
  }
  if (row.target_user_id != null && Number(row.target_user_id) !== userId) {
    return {
      ok: false,
      reason: "user_mismatch",
      token,
    };
  }
  if (row.max_uses != null && Number(row.use_count) >= Number(row.max_uses)) {
    return {
      ok: false,
      reason: Number(row.single_use) === 1 ? "already_consumed" : "max_uses_reached",
      token,
    };
  }
  return { ok: true };
}

function tryEncodeWorkflowInline(workflow, payload) {
  if (!INLINE_KIND_RE.test(workflow) || workflow.includes("__") || workflow.startsWith(TOKEN_PREFIX)) {
    return null;
  }
  if (payload === undefined || payload === null || payload === "") {
    return utf8ByteLength(workflow) <= MAX_START_PAYLOAD_BYTES ? workflow : null;
  }
  if (typeof payload !== "string") {
    return null;
  }
  if (!INLINE_KIND_RE.test(payload)) {
    return null;
  }
  const candidate = `${workflow}__${payload}`;
  if (candidate.startsWith(TOKEN_PREFIX)) {
    return null;
  }
  return utf8ByteLength(candidate) <= MAX_START_PAYLOAD_BYTES ? candidate : null;
}

async function insertTokenRow(db, input) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const hex = await mintRandomHex(db);
    const token = `${TOKEN_PREFIX}${hex}`;
    const inserted = await db.run(
      `INSERT INTO gb_start_deep_links (
         token, workflow, payload_json, single_use, status,
         target_user_id, created_by_user_id, use_count, max_uses,
         expires_at, consumed_at, consumed_by_user_id, revoked_at,
         created_at, updated_at
       ) VALUES (
         :token, :workflow, :payload_json, :single_use, 'active',
         :target_user_id, :created_by_user_id, 0, :max_uses,
         :expires_at, NULL, NULL, NULL,
         :now, :now
       )
       ON CONFLICT(token) DO NOTHING
       RETURNING *`,
      {
        ":token": token,
        ":workflow": input.workflow,
        ":payload_json": input.payloadJson,
        ":single_use": input.singleUse ? 1 : 0,
        ":target_user_id": input.targetUserId,
        ":created_by_user_id": input.createdByUserId,
        ":max_uses": input.maxUses,
        ":expires_at": input.expiresAt,
        ":now": input.now,
      },
    );
    if (inserted.rowsAffected === 1 && inserted.rows[0]) {
      return inserted.rows[0];
    }
  }
  throw new StartDeepLinkError("STORAGE_ERROR", "Failed to allocate unique deep-link token");
}

async function mintRandomHex(db) {
  const row = await db.get(`SELECT lower(hex(randomblob(16))) AS rnd`);
  if (!row || typeof row.rnd !== "string" || row.rnd.length !== 32) {
    throw new StartDeepLinkError("STORAGE_ERROR", "SQLite randomblob(16) returned invalid entropy");
  }
  return row.rnd;
}

function mapTokenRow(row, now) {
  const expiresAt = row.expires_at != null ? Number(row.expires_at) : null;
  const expired = row.status === "active" && expiresAt != null && expiresAt <= now;
  return {
    token: String(row.token),
    startPayload: String(row.token),
    workflow: String(row.workflow),
    payload: JSON.parse(String(row.payload_json)),
    singleUse: Number(row.single_use) === 1,
    status: String(row.status),
    effectiveStatus: expired ? "expired" : String(row.status),
    expired,
    targetUserId: row.target_user_id != null ? Number(row.target_user_id) : null,
    createdByUserId: row.created_by_user_id != null ? Number(row.created_by_user_id) : null,
    useCount: Number(row.use_count),
    maxUses: row.max_uses != null ? Number(row.max_uses) : null,
    expiresAt,
    consumedAt: row.consumed_at != null ? Number(row.consumed_at) : null,
    consumedByUserId: row.consumed_by_user_id != null ? Number(row.consumed_by_user_id) : null,
    revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function formatCreatedToken(record, { created, botUsername, startgroup }) {
  const url = botUsername
    ? buildStartUrl({ botUsername, payload: record.token, startgroup })
    : null;
  return {
    ...record,
    created,
    ...(url ? { url } : {}),
  };
}

function normalizeBotUsername(botUsername) {
  if (typeof botUsername !== "string") {
    throw new StartDeepLinkError("INVALID_INPUT", "botUsername must be a string");
  }
  const clean = botUsername.trim().replace(/^@/, "");
  if (!BOT_USERNAME_RE.test(clean)) {
    throw new StartDeepLinkError("INVALID_INPUT", `botUsername must match ${BOT_USERNAME_RE}`);
  }
  return clean;
}

function normalizeMaxUses(singleUse, maxUses) {
  if (singleUse) {
    if (maxUses != null && maxUses !== 1) {
      throw new StartDeepLinkError("INVALID_INPUT", "maxUses must be 1 or null when singleUse is true");
    }
    return 1;
  }
  if (maxUses == null) {
    return null;
  }
  if (!Number.isSafeInteger(maxUses) || maxUses < 1) {
    throw new StartDeepLinkError("INVALID_INPUT", "maxUses must be a positive integer or null");
  }
  return maxUses;
}

function normalizeExpiration({ ttlMs, expiresAt, now }) {
  if (ttlMs != null && expiresAt != null) {
    throw new StartDeepLinkError("INVALID_INPUT", "Specify either ttlMs or expiresAt, not both");
  }
  if (ttlMs != null) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
      throw new StartDeepLinkError("INVALID_INPUT", "ttlMs must be a positive integer");
    }
    const target = now + ttlMs;
    if (!Number.isSafeInteger(target)) {
      throw new StartDeepLinkError("INVALID_INPUT", "ttlMs exceeds supported integer range");
    }
    return target;
  }
  if (expiresAt != null) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
      throw new StartDeepLinkError("INVALID_INPUT", "expiresAt must be an integer greater than now");
    }
    return expiresAt;
  }
  return null;
}

function normalizeOptionalUserId(value, fieldName) {
  if (value == null) return null;
  assertPositiveUserId(value, fieldName);
  return value;
}

function serializePayload(payload) {
  if (payload === undefined) {
    throw new StartDeepLinkError("INVALID_INPUT", "payload cannot be undefined");
  }
  let encoded;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    throw new StartDeepLinkError("INVALID_INPUT", "payload must be JSON-serializable");
  }
  if (typeof encoded !== "string") {
    throw new StartDeepLinkError("INVALID_INPUT", "payload must be JSON-serializable");
  }
  if (utf8ByteLength(encoded) > MAX_STORED_PAYLOAD_BYTES) {
    throw new StartDeepLinkError("PAYLOAD_TOO_LARGE", `stored payload exceeds ${MAX_STORED_PAYLOAD_BYTES} UTF-8 bytes`);
  }
  return encoded;
}

function computeFingerprint(parts) {
  const canonical = JSON.stringify(parts);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${canonical.length}`;
}

function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new StartDeepLinkError("INVALID_INPUT", "db with run/get is required");
  }
}

function assertWorkflow(workflow) {
  if (typeof workflow !== "string" || !WORKFLOW_RE.test(workflow)) {
    throw new StartDeepLinkError("INVALID_INPUT", `workflow must match ${WORKFLOW_RE}`);
  }
}

function assertPositiveUserId(userId, fieldName) {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new StartDeepLinkError("INVALID_INPUT", `${fieldName} must be a positive Telegram user ID`);
  }
}

function assertNow(now) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new StartDeepLinkError("INVALID_INPUT", "now must be a non-negative integer in milliseconds");
  }
}

function assertLeaseMs(leaseMs) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new StartDeepLinkError("INVALID_INPUT", "leaseMs must be a positive integer");
  }
}
