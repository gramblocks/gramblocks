/**
 * Join captcha gate for groups: one challenge per join, one bound answer,
 * fail-closed admission through restrictChatMember.
 *
 * The gate runs on group join context. Duplicate join updates for the same
 * chat member resolve to the same awaiting challenge instead of minting a
 * second one. The answer button is bound to the joiner through the callback
 * router; buttons pressed by other users are refused before any admission
 * work runs.
 *
 * Admission requires a successful restrictChatMember call. An unknown
 * result leaves the challenge claimed for operator reconciliation.
 *
 * Expiry is decided on a later update, never by a timer: every evaluation
 * compares the current time against the stored deadline.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { createCallbackRouter, encodeCallbackData } from "./callback-router.js";

/** Callback route token for join captcha answers. */
export const JOIN_CAPTCHA_ROUTE = "join";

/** Default seconds a join challenge stays open. */
export const DEFAULT_JOIN_CAPTCHA_TTL_SECONDS = 300;

/** Lifecycle states of a join challenge. */
export const JOIN_CAPTCHA_STATUSES = Object.freeze(["awaiting", "admitting", "admitted", "expired"]);

const LIFT_RESTRICTIONS = Object.freeze({
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_react_to_messages: true,
  can_edit_tag: true,
  can_change_info: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_topics: true,
});

/**
 * @typedef {object} JoinChallengeRecord
 * @property {string} id
 * @property {string | null} eventId
 * @property {number} chatId
 * @property {number} userId
 * @property {"awaiting" | "admitting" | "admitted" | "expired"} status
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number} attempts
 */

/**
 * @typedef {object} JoinChallengeStore
 * @property {(chatId: number, userId: number) => (JoinChallengeRecord | null) | Promise<JoinChallengeRecord | null>} get
 * @property {(chatId: number, userId: number, challenge: JoinChallengeRecord) => (JoinChallengeRecord | null) | Promise<JoinChallengeRecord | null>} save
 * @property {(previous: JoinChallengeRecord | null, next: JoinChallengeRecord) => Promise<JoinChallengeRecord | null>} compareAndSwap Atomically save if the previous ID, status and attempts match, or insert when previous is null. Return null on conflict.
 * @property {(chatId: number, userId: number) => void | Promise<void>} clear
 */

/**
 * @param {number} chatId
 * @param {number} userId
 * @returns {string}
 */
export function joinChallengeKey(chatId, userId) {
  return `${chatId}:${userId}`;
}

/**
 * Build a fresh join challenge for one chat member.
 *
 * @param {object} options
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {string} [options.eventId] Caller-stable update identifier.
 * @param {number} [options.now] Injectable clock reading (ms).
 * @param {number} [options.ttlSeconds] Challenge window; defaults to the module TTL.
 * @returns {JoinChallengeRecord | null} Null when the subject is invalid (fail closed).
 */
export function buildJoinChallenge(options) {
  const {
    chatId,
    userId,
    eventId = null,
    now = Date.now(),
    ttlSeconds = DEFAULT_JOIN_CAPTCHA_TTL_SECONDS,
  } = options || {};
  if (!Number.isSafeInteger(chatId)) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  const createdAt = Number.isSafeInteger(now) && now >= 0 ? now : Date.now();
  const ttl = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_JOIN_CAPTCHA_TTL_SECONDS;
  return {
    id: `${userId}.${createdAt.toString(36)}.${Math.random().toString(36).slice(2) || "0"}`,
    eventId: typeof eventId === "string" && eventId.length > 0 ? eventId : null,
    chatId,
    userId,
    status: "awaiting",
    createdAt,
    expiresAt: createdAt + ttl * 1000,
    attempts: 0,
  };
}

/**
 * Build the captcha message payload carrying the single bound answer button.
 *
 * @param {object} options
 * @param {number} options.userId Joiner the button is bound to.
 * @param {string} [options.id] ID returned by createJoinChallenge. Omit only for legacy challenges.
 * @returns {{ text: string, reply_markup: { inline_keyboard: Array<Array<{ text: string, callback_data: string }>> } }}
 */
export function joinCaptchaPrompt(options) {
  const userId = options?.userId;
  const payload = options?.id?.startsWith(`${userId}.`) ? options.id : String(userId);
  const data = encodeCallbackData(JOIN_CAPTCHA_ROUTE, payload);
  return {
    text: "This group requires a quick join verification. Tap the button to confirm your join.",
    reply_markup: {
      inline_keyboard: [[{ text: "Verify I'm human", callback_data: data }]],
    },
  };
}

/**
 * Create or resolve the join challenge. Duplicate join updates for the same
 * chat member keep the existing awaiting challenge instead of minting a new
 * one; an admitted member never receives a second challenge.
 *
 * @param {object} options
 * @param {JoinChallengeStore} options.store
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {string} [options.eventId]
 * @param {number} [options.now]
 * @param {number} [options.ttlSeconds]
 * @returns {Promise<{ ok: boolean, challenge: JoinChallengeRecord | null, created: boolean, replayed?: boolean, reason?: string }>}
 */
export async function createJoinChallenge(options) {
  const { store, chatId, userId, eventId = null, now, ttlSeconds = DEFAULT_JOIN_CAPTCHA_TTL_SECONDS } = options || {};
  if (typeof store?.get !== "function" || typeof store.compareAndSwap !== "function") {
    return { ok: false, challenge: null, created: false, reason: "missing_store" };
  }
  if (!Number.isSafeInteger(chatId)) {
    return { ok: false, challenge: null, created: false, reason: "missing_chat_id" };
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, challenge: null, created: false, reason: "missing_user_id" };
  }

  const challenge = buildJoinChallenge({ chatId, userId, eventId, now, ttlSeconds });
  const existing = await store.get(chatId, userId);
  if (existing && (existing.status === "admitted" || existing.status === "admitting"
    || (eventId != null && eventId === existing.eventId)
    || (existing.status === "awaiting" && challenge.createdAt < existing.expiresAt))) {
    return { ok: true, challenge: existing, created: false, replayed: true };
  }
  const saved = await store.compareAndSwap(existing, challenge);
  if (saved) return { ok: true, challenge: saved, created: true };
  const current = await store.get(chatId, userId);
  if (current) return { ok: true, challenge: current, created: false, replayed: true };
  return { ok: false, challenge: null, created: false, reason: "challenge_changed" };
}

/**
 * Resolve a join challenge and decide expiry on this update. Expiry is never
 * timer driven; it is evaluated here against the stored deadline.
 *
 * @param {object} options
 * @param {JoinChallengeStore} options.store
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {number} [options.now]
 * @param {string} [options.challengeId] Expected challenge ID from the callback.
 * @returns {Promise<{ ok: boolean, status: "awaiting" | "admitting" | "admitted" | "expired" | "none", challenge: JoinChallengeRecord | null, reason?: string }>}
 */
export async function evaluateJoinChallenge(options) {
  const { store, chatId, userId, now, challengeId } = options || {};
  if (typeof store?.get !== "function" || typeof store.compareAndSwap !== "function") {
    return { ok: false, status: "none", challenge: null, reason: "missing_store" };
  }
  if (!Number.isSafeInteger(chatId)) {
    return { ok: false, status: "none", challenge: null, reason: "missing_chat_id" };
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, status: "none", challenge: null, reason: "missing_user_id" };
  }

  const challenge = await store.get(chatId, userId);
  if (!challenge) {
    return { ok: false, status: "none", challenge: null, reason: "no_challenge" };
  }
  if (challengeId != null && challenge.id !== challengeId) {
    return { ok: false, status: "none", challenge: null, reason: "stale_challenge" };
  }
  if (challenge.status === "admitted") {
    return { ok: true, status: "admitted", challenge };
  }
  if (challenge.status === "expired") {
    return { ok: false, status: "expired", challenge, reason: "expired" };
  }
  if (challenge.status !== "awaiting") {
    return { ok: false, status: challenge.status, challenge, reason: "outcome_unknown" };
  }

  const current = Number.isFinite(now) ? now : Date.now();
  if (current >= challenge.expiresAt) {
    const expired = { ...challenge, status: "expired" };
    const saved = await store.compareAndSwap(challenge, expired);
    if (!saved) return { ok: false, status: "none", challenge: null, reason: "challenge_changed" };
    return { ok: false, status: "expired", challenge: saved, reason: "expired" };
  }
  return { ok: true, status: "awaiting", challenge };
}

/**
 * Answer a join captcha. Only the bound joiner may pass, the bot must hold
 * restrict-members rights, and the user counts as admitted only when the
 * restrictChatMember call succeeds. Failures never admit the user.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {JoinChallengeStore} options.store
 * @param {number} options.chatId
 * @param {number} options.userId Joiner being verified.
 * @param {number} [options.actorUserId] Actor pressing the button; defaults to the joiner.
 * @param {number} options.botUserId Bot acting through admin-acl.
 * @param {number} [options.now]
 * @param {string} [options.challengeId] Expected challenge ID from the callback.
 * @returns {Promise<{ ok: boolean, admitted: boolean, reason?: string, error_code?: number, challenge?: JoinChallengeRecord | null }>}
 */
export async function admitJoinChallenge(options) {
  const { apiInjected, store, chatId, userId, actorUserId, botUserId, now, challengeId } = options || {};
  if (typeof apiInjected !== "function") {
    return { ok: false, admitted: false, reason: "missing_api" };
  }
  if (!Number.isSafeInteger(chatId)) {
    return { ok: false, admitted: false, reason: "missing_chat_id" };
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, admitted: false, reason: "missing_user_id" };
  }
  if (!Number.isSafeInteger(botUserId) || botUserId <= 0) {
    return { ok: false, admitted: false, reason: "missing_bot_user_id" };
  }

  if (actorUserId != null && actorUserId !== userId) {
    return { ok: false, admitted: false, reason: "actor_mismatch" };
  }

  const evaluated = await evaluateJoinChallenge({ store, chatId, userId, now, challengeId });
  const { ok, status, challenge, reason } = evaluated;
  if (!ok) {
    return { ok: false, admitted: false, reason, challenge: challenge || null };
  }
  if (status === "admitted") {
    return { ok: true, admitted: true, challenge };
  }
  const access = await checkAdminAccess({
    apiInjected,
    chatId,
    userId: botUserId,
    required: ["can_restrict_members"],
  });
  if (!access.allowed) {
    return { ok: false, admitted: false, reason: access.reason || "admin_denied", error_code: access.error_code, challenge };
  }

  if ((Number.isFinite(now) ? now : Date.now()) >= challenge.expiresAt) {
    return { ok: false, admitted: false, reason: "expired", challenge };
  }
  const claimed = await store.compareAndSwap(challenge, {
    ...challenge, status: "admitting", attempts: challenge.attempts + 1,
  });
  if (!claimed) return { ok: false, admitted: false, reason: "challenge_changed" };

  let result;
  try {
    result = await apiInjected("restrictChatMember", {
      chat_id: chatId,
      user_id: userId,
      permissions: { ...LIFT_RESTRICTIONS },
    });
  } catch (error) {
    const parsed = readBotApiError(error, "restrictChatMember failed");
    if (parsed.error_code >= 400 && parsed.error_code < 500) {
      const next = await store.compareAndSwap(claimed, { ...claimed, status: "awaiting" });
      return { ok: false, admitted: false, reason: parsed.description, error_code: parsed.error_code, challenge: next };
    }
    return { ok: false, admitted: false, reason: "outcome_unknown", error_code: parsed.error_code, challenge: claimed };
  }
  if (result !== true) return { ok: false, admitted: false, reason: "outcome_unknown", challenge: claimed };
  const admitted = await store.compareAndSwap(claimed, { ...claimed, status: "admitted" });
  if (!admitted) return { ok: false, admitted: false, reason: "challenge_changed" };
  return { ok: true, admitted: true, challenge: admitted };
}

/**
 * Create the join captcha callback router. The `join` route is pre-bound to the
 * joiner encoded in the callback payload, so any other user pressing the button
 * is answered and refused by the router.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {JoinChallengeStore} options.store
 * @param {number} options.botUserId
 * @returns {{ register: (registration: object) => void, handle: (query: object) => Promise<object> }}
 */
export function createJoinCaptcha(options) {
  const { apiInjected, store, botUserId } = options || {};
  const router = createCallbackRouter({ apiInjected });
  router.register({
    name: JOIN_CAPTCHA_ROUTE,
    resolveBinding: ({ payload }) => {
      const match = /^([1-9]\d*)(?:\.[a-z0-9]+\.[a-z0-9]+)?$/.exec(payload);
      const userId = Number(match?.[1]);
      if (!Number.isSafeInteger(userId)) {
        return null;
      }
      return { userId };
    },
    handler: async (ctx) => {
      const chatId = ctx.chatId;
      const decision = await admitJoinChallenge({
        apiInjected,
        store,
        chatId,
        userId: ctx.userId,
        actorUserId: ctx.userId,
        botUserId,
        challengeId: ctx.payload.includes(".") ? ctx.payload : joinChallengeKey(chatId, ctx.userId),
      });
      if (decision.ok && decision.admitted) {
        await ctx.answer("Verification passed").catch(() => {});
        return { ok: true, admitted: true };
      }
      const message = decision.reason === "outcome_unknown"
        ? "Verification is pending. Contact a moderator if it stays pending."
        : "Join verification failed.";
      await ctx.answer(message, true).catch(() => {});
      return { ok: false, reason: decision.reason, admitted: false };
    },
  });
  return router;
}

/**
 * In-memory join challenge store for tests and single-isolate runtimes.
 *
 * @returns {JoinChallengeStore}
 */
export function createMemoryJoinCaptchaStore() {
  /** @type {Map<string, JoinChallengeRecord>} */
  const challenges = new Map();
  return {
    async get(chatId, userId) {
      const record = challenges.get(joinChallengeKey(chatId, userId));
      return record ? { ...record } : null;
    },
    async save(chatId, userId, challenge) {
      const next = { ...challenge, chatId, userId };
      challenges.set(joinChallengeKey(chatId, userId), next);
      return { ...next };
    },
    async compareAndSwap(previous, next) {
      const key = joinChallengeKey(next.chatId, next.userId);
      const current = challenges.get(key);
      if (previous ? current?.id !== previous.id || current.status !== previous.status
        || current.attempts !== previous.attempts : current != null) return null;
      challenges.set(key, { ...next });
      return { ...next };
    },
    async clear(chatId, userId) {
      const key = joinChallengeKey(chatId, userId);
      if (challenges.get(key)?.status !== "admitting") challenges.delete(key);
    },
  };
}

/**
 * Telegram Serverless-shaped SQLite adapter (db.run / db.get / db.all).
 * One row per (chat, user) join challenge; event_id keeps duplicate join
 * updates on one row, the unique subject index enforces one live challenge.
 *
 * @param {object} db
 * @returns {JoinChallengeStore}
 */
export function createSqliteJoinCaptchaStore(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }

  /**
   * @param {object} row
   * @returns {JoinChallengeRecord}
   */
  function mapRow(row) {
    return {
      id: String(row.id ?? joinChallengeKey(row.chat_id ?? row.chatId, row.user_id ?? row.userId)),
      eventId: row.event_id == null && row.eventId == null ? null : String(row.event_id ?? row.eventId),
      chatId: Number(row.chat_id ?? row.chatId),
      userId: Number(row.user_id ?? row.userId),
      status: /** @type {JoinChallengeRecord['status']} */ (String(row.status)),
      createdAt: Number(row.created_at ?? row.createdAt),
      expiresAt: Number(row.expires_at ?? row.expiresAt),
      attempts: Number(row.attempts ?? 0),
    };
  }

  /** @type {JoinChallengeStore} */
  const store = {
    async get(chatId, userId) {
      const row = await db.get(
        `SELECT * FROM gb_join_captchas WHERE chat_id = :chat_id AND user_id = :user_id`,
        { ":chat_id": chatId, ":user_id": userId },
      );
      return row ? mapRow(row) : null;
    },
    async save(chatId, userId, challenge) {
      return writeChallenge({ ...challenge, chatId, userId });
    },
    async compareAndSwap(previous, next) {
      return writeChallenge(next, previous);
    },
    async clear(chatId, userId) {
      await db.run(
        `DELETE FROM gb_join_captchas WHERE chat_id = :chat_id AND user_id = :user_id AND status <> 'admitting'`,
        { ":chat_id": chatId, ":user_id": userId },
      );
    },
  };
  return store;

  async function writeChallenge(next, previous) {
    const params = {
      ":id": next.id,
      ":event_id": next.eventId,
      ":chat_id": next.chatId,
      ":user_id": next.userId,
      ":status": next.status,
      ":created_at": next.createdAt,
      ":expires_at": next.expiresAt,
      ":attempts": next.attempts,
    };
    const update = `id = :id, event_id = :event_id, status = :status,
      created_at = :created_at, expires_at = :expires_at, attempts = :attempts`;
    const result = previous ? await db.run(
      `UPDATE gb_join_captchas SET ${update}
       WHERE chat_id = :chat_id AND user_id = :user_id AND id = :previous_id
         AND status = :previous_status AND attempts = :previous_attempts RETURNING *`,
      { ...params, ":previous_id": previous.id, ":previous_status": previous.status, ":previous_attempts": previous.attempts },
    ) : await db.run(
      `INSERT INTO gb_join_captchas (id, event_id, chat_id, user_id, status, created_at, expires_at, attempts)
       VALUES (:id, :event_id, :chat_id, :user_id, :status, :created_at, :expires_at, :attempts)
       ON CONFLICT(chat_id, user_id) ${previous === null ? "DO NOTHING" : `DO UPDATE SET ${update}`} RETURNING *`,
      params,
    );
    return result.rows?.[0] ? mapRow(result.rows[0]) : null;
  }
}
