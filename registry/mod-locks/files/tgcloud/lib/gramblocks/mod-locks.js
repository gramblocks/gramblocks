/**
 * Content-type locks for groups (MissRose-inspired locktypes, original code).
 *
 * Classifies inbound messages and consults a per-chat lock set. Destructive
 * Bot API actions (deleteMessage) are opt-in via enforceOptions.allowDelete.
 * Admins should be checked upstream with admin-acl before mutating lock state.
 */

/** Supported lock type identifiers (subset of common moderation locktypes). */
export const LOCK_TYPES = Object.freeze([
  "text",
  "photo",
  "video",
  "animation",
  "sticker",
  "voice",
  "video_note",
  "audio",
  "document",
  "contact",
  "location",
  "poll",
  "game",
  "venue",
  "dice",
  "forward",
  "url",
  "command",
  "invitelink",
]);

const LOCK_TYPE_SET = new Set(LOCK_TYPES);

/**
 * @param {string} type
 * @returns {boolean}
 */
export function isLockType(type) {
  return LOCK_TYPE_SET.has(type);
}

/**
 * In-memory / injectable lock store contract.
 * @typedef {object} LockStore
 * @property {(chatId: number) => Promise<Set<string>> | Set<string>} getLocks
 * @property {(chatId: number, types: string[]) => Promise<Set<string>> | Set<string>} addLocks
 * @property {(chatId: number, types: string[]) => Promise<Set<string>> | Set<string>} removeLocks
 */

/**
 * @returns {LockStore}
 */
export function createMemoryLockStore() {
  /** @type {Map<number, Set<string>>} */
  const byChat = new Map();
  return {
    getLocks(chatId) {
      return new Set(byChat.get(chatId) || []);
    },
    addLocks(chatId, types) {
      const current = new Set(byChat.get(chatId) || []);
      for (const t of types) {
        if (isLockType(t)) current.add(t);
      }
      byChat.set(chatId, current);
      return current;
    },
    removeLocks(chatId, types) {
      const current = new Set(byChat.get(chatId) || []);
      for (const t of types) current.delete(t);
      byChat.set(chatId, current);
      return current;
    },
  };
}

/**
 * Detect locktypes present on a Message payload.
 * @param {object} message
 * @returns {string[]}
 */
export function classifyMessageLocks(message) {
  if (!message || typeof message !== "object") {
    return [];
  }
  /** @type {Set<string>} */
  const hits = new Set();

  if (typeof message.text === "string" && message.text.length > 0) {
    hits.add("text");
    if (message.text.startsWith("/")) hits.add("command");
    if (/\bhttps?:\/\//i.test(message.text) || /\bt\.me\//i.test(message.text)) {
      hits.add("url");
    }
    if (/t\.me\/(?:joinchat\/|\+)/i.test(message.text) || /(?:^|\s)\+[A-Za-z0-9_-]{8,}/.test(message.text)) {
      hits.add("invitelink");
    }
  }
  if (typeof message.caption === "string") {
    if (/\bhttps?:\/\//i.test(message.caption) || /\bt\.me\//i.test(message.caption)) {
      hits.add("url");
    }
    if (/t\.me\/(?:joinchat\/|\+)/i.test(message.caption)) {
      hits.add("invitelink");
    }
  }

  if (message.photo) hits.add("photo");
  if (message.video) hits.add("video");
  if (message.animation) hits.add("animation");
  if (message.sticker) hits.add("sticker");
  if (message.voice) hits.add("voice");
  if (message.video_note) hits.add("video_note");
  if (message.audio) hits.add("audio");
  if (message.document) hits.add("document");
  if (message.contact) hits.add("contact");
  if (message.location) hits.add("location");
  if (message.poll) hits.add("poll");
  if (message.game) hits.add("game");
  if (message.venue) hits.add("venue");
  if (message.dice) hits.add("dice");
  if (message.forward_origin || message.forward_date || message.forward_from) {
    hits.add("forward");
  }

  return [...hits];
}

/**
 * @param {Set<string> | string[]} locks
 * @param {string[]} present
 * @returns {string[]}
 */
export function matchedLocks(locks, present) {
  const set = locks instanceof Set ? locks : new Set(locks);
  return present.filter((t) => set.has(t));
}

/**
 * Evaluate whether a message violates active locks.
 * @param {object} options
 * @param {object} options.message
 * @param {Set<string> | string[]} options.locks
 * @param {boolean} [options.actorIsAdmin=false] Admins bypass locks
 * @returns {{ violated: boolean, matched: string[], present: string[] }}
 */
export function evaluateLocks(options) {
  const { message, locks, actorIsAdmin = false } = options || {};
  const present = classifyMessageLocks(message);
  if (actorIsAdmin) {
    return { violated: false, matched: [], present };
  }
  const matched = matchedLocks(locks || [], present);
  return { violated: matched.length > 0, matched, present };
}

/**
 * Enforce locks. Deletes only when allowDelete is true AND actor/context were
 * validated upstream (pass actorValidated: true).
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {object} options.message
 * @param {Set<string> | string[]} options.locks
 * @param {boolean} [options.actorIsAdmin=false]
 * @param {boolean} [options.allowDelete=false] Opt-in destructive action
 * @param {boolean} [options.actorValidated=false] Must be true to delete
 * @returns {Promise<{ violated: boolean, matched: string[], deleted: boolean, reason?: string }>}
 */
export async function enforceLocks(options) {
  const {
    apiInjected,
    message,
    locks,
    actorIsAdmin = false,
    allowDelete = false,
    actorValidated = false,
  } = options || {};

  const evaluation = evaluateLocks({ message, locks, actorIsAdmin });
  if (!evaluation.violated) {
    return { violated: false, matched: [], deleted: false };
  }

  if (!allowDelete) {
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: "delete_not_enabled",
    };
  }
  if (!actorValidated) {
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: "actor_not_validated",
    };
  }
  if (typeof apiInjected !== "function") {
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: "missing_api",
    };
  }
  const chatId = message?.chat?.id;
  const messageId = message?.message_id;
  if (typeof chatId !== "number" || typeof messageId !== "number") {
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: "missing_message_identity",
    };
  }

  try {
    await apiInjected("deleteMessage", {
      chat_id: chatId,
      message_id: messageId,
    });
    return { violated: true, matched: evaluation.matched, deleted: true };
  } catch (error) {
    const err = /** @type {{ description?: string, message?: string }} */ (error || {});
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: err.description || err.message || "delete_failed",
    };
  }
}
