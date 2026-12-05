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
 * Admission requires a successful restrictChatMember call (the Bot API call
 * that lifts the anti-join spam restriction). A failed call leaves the
 * challenge awaiting and never marks the joiner as admitted.
 *
 * Expiry is decided on a later update, never by a timer: every evaluation
 * compares the current time against the stored deadline.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { chatIdFromCallbackQuery, createCallbackRouter, encodeCallbackData } from "./callback-router.js";

/** Callback route token for join captcha answers. */
export const JOIN_CAPTCHA_ROUTE = "join";

/** Default seconds a join challenge stays open. */
export const DEFAULT_JOIN_CAPTCHA_TTL_SECONDS = 300;

/** Lifecycle states of a join challenge. */
export const JOIN_CAPTCHA_STATUSES = Object.freeze(["awaiting", "admitted", "expired"]);

/**
 * @typedef {object} JoinChallengeRecord
 * @property {string} id
 * @property {string | null} eventId
 * @property {number} chatId
 * @property {number} userId
 * @property {"awaiting" | "admitted" | "expired"} status
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number} attempts
 */

/**
 * @typedef {object} JoinChallengeStore
 * @property {(chatId: number, userId: number) => (JoinChallengeRecord | null) | Promise<JoinChallengeRecord | null>} get
 * @property {(chatId: number, userId: number, challenge: JoinChallengeRecord) => (JoinChallengeRecord | null) | Promise<JoinChallengeRecord | null>} save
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
  if (!Number.isInteger(chatId)) return null;
  if (!Number.isInteger(userId) || userId <= 0) return null;
  const createdAt = Number.isFinite(now) ? now : Date.now();
  const ttl = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_JOIN_CAPTCHA_TTL_SECONDS;
  return {
    id: joinChallengeKey(chatId, userId),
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
 * @returns {{ text: string, reply_markup: { inline_keyboard: Array<Array<{ text: string, callback_data: string }>> } }}
 */
export function joinCaptchaPrompt(options) {
  const userId = options?.userId;
  const data = encodeCallbackData(JOIN_CAPTCHA_ROUTE, String(userId));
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
  if (!store || typeof store.get !== "function") {
    return { ok: false, challenge: null, created: false, reason: "missing_store" };
  }
  if (!Number.isInteger(chatId)) {
    return { ok: false, challenge: null, created: false, reason: "missing_chat_id" };
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return { ok: false, challenge: null, created: false, reason: "missing_user_id" };
  }

  const existing = await store.get(chatId, userId);
  if (existing) {
    if (existing.status === "awaiting" || existing.status === "admitted") {
      return { ok: true, challenge: existing, created: false, replayed: true };
    }
    // An expired challenge is replaced by the next join decision.
    await store.clear(chatId, userId);
  }

  const challenge = buildJoinChallenge({ chatId, userId, eventId, now, ttlSeconds });
  if (!challenge) {
    return { ok: false, challenge: null, created: false, reason: "missing_user_id" };
  }
  const saved = await store.save(chatId, userId, challenge);
  return { ok: true, challenge: saved || challenge, created: true };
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
 * @returns {Promise<{ ok: boolean, status: "awaiting" | "admitted" | "expired" | "none", challenge: JoinChallengeRecord | null, reason?: string }>}
 */
export async function evaluateJoinChallenge(options) {
  const { store, chatId, userId, now } = options || {};
  if (!store || typeof store.get !== "function") {
    return { ok: false, status: "none", challenge: null, reason: "missing_store" };
  }
  if (!Number.isInteger(chatId)) {
    return { ok: false, status: "none", challenge: null, reason: "missing_chat_id" };
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return { ok: false, status: "none", challenge: null, reason: "missing_user_id" };
  }

  const challenge = await store.get(chatId, userId);
  if (!challenge) {
    return { ok: false, status: "none", challenge: null, reason: "no_challenge" };
  }
  if (challenge.status === "admitted") {
    return { ok: true, status: "admitted", challenge };
  }
  if (challenge.status === "expired") {
    return { ok: false, status: "expired", challenge, reason: "expired" };
  }

  const current = Number.isFinite(now) ? now : Date.now();
  if (current >= challenge.expiresAt) {
    const expired = { ...challenge, status: "expired" };
    const saved = await store.save(chatId, userId, expired);
    return { ok: false, status: "expired", challenge: saved || expired, reason: "expired" };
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
 * @returns {Promise<{ ok: boolean, admitted: boolean, reason?: string, error_code?: number, challenge?: JoinChallengeRecord | null }>}
 */
export async function admitJoinChallenge(options) {
  const { apiInjected, store, chatId, userId, actorUserId, botUserId, now } = options || {};
  if (typeof apiInjected !== "function") {
    return { ok: false, admitted: false, reason: "missing_api" };
  }
  if (!store || typeof store.get !== "function") {
    return { ok: false, admitted: false, reason: "missing_store" };
  }
  if (!Number.isInteger(chatId)) {
    return { ok: false, admitted: false, reason: "missing_chat_id" };
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return { ok: false, admitted: false, reason: "missing_user_id" };
  }
  if (!Number.isInteger(botUserId) || botUserId <= 0) {
    return { ok: false, admitted: false, reason: "missing_bot_user_id" };
  }

  const evaluated = await evaluateJoinChallenge({ store, chatId, userId, now });
  const { ok, status, challenge, reason } = evaluated;
  if (!ok) {
    return { ok: false, admitted: false, reason, challenge: challenge || null };
  }
  if (status === "admitted") {
    return { ok: true, admitted: true, challenge };
  }
  if (status !== "awaiting" || !challenge) {
    return { ok: false, admitted: false, reason: reason || "not_admissible", challenge: challenge || null };
  }

  const actor = actorUserId == null ? userId : actorUserId;
  if (actor !== userId) {
    // Another user's button is refused; the joiner never reaches the API call.
    return { ok: false, admitted: false, reason: "actor_mismatch", challenge };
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

  try {
    await apiInjected("restrictChatMember", {
      chat_id: chatId,
      user_id: userId,
      permissions: { can_send_messages: true },
    });
  } catch (error) {
    const parsed = readBotApiError(error, "restrictChatMember failed");
    const attempts = challenge.attempts + 1;
    const next = await store.save(chatId, userId, { ...challenge, attempts });
    return { ok: false, admitted: false, reason: parsed.description, error_code: parsed.error_code, challenge: next || challenge };
  }

  const admittedChallenge = await store.save(chatId, userId, { ...challenge, status: "admitted", attempts: challenge.attempts + 1 });
  return { ok: true, admitted: true, challenge: admittedChallenge || { ...challenge, status: "admitted" } };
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
      const userId = Number(payload);
      if (!Number.isInteger(userId) || userId <= 0) {
        return null;
      }
      return { userId };
    },
    handler: async (ctx) => {
      const chatId = typeof ctx.chatId === "number" ? ctx.chatId : chatIdFromCallbackQuery(ctx.query);
      const decision = await admitJoinChallenge({
        apiInjected,
        store,
        chatId,
        userId: ctx.userId,
        actorUserId: ctx.userId,
        botUserId,
        now: Date.now(),
      });
      if (decision.ok && decision.admitted) {
        await ctx.answer("Verification passed").catch(() => {});
        return { ok: true, admitted: true };
      }
      await ctx.answer("Join verification failed. Please try again.", true).catch(() => {});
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
    async clear(chatId, userId) {
      challenges.delete(joinChallengeKey(chatId, userId));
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
      status: /** @type {"awaiting" | "admitted" | "expired"} */ (String(row.status)),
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
      const inserted = await db.run(
        `INSERT INTO gb_join_captchas (
           id, event_id, chat_id, user_id, status, created_at, expires_at, attempts
         ) VALUES (
           :id, :event_id, :chat_id, :user_id, :status, :created_at, :expires_at, :attempts
         )
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
           event_id = excluded.event_id,
           status = excluded.status,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at,
           attempts = excluded.attempts
         RETURNING *`,
        {
          ":id": challenge.id,
          ":event_id": challenge.eventId,
          ":chat_id": challenge.chatId,
          ":user_id": challenge.userId,
          ":status": challenge.status,
          ":created_at": challenge.createdAt,
          ":expires_at": challenge.expiresAt,
          ":attempts": challenge.attempts,
        },
      );
      return inserted.rows.length > 0 ? mapRow(inserted.rows[0]) : challenge;
    },
    async clear(chatId, userId) {
      await db.run(
        `DELETE FROM gb_join_captchas WHERE chat_id = :chat_id AND user_id = :user_id`,
        { ":chat_id": chatId, ":user_id": userId },
      );
    },
  };
  return store;
}
