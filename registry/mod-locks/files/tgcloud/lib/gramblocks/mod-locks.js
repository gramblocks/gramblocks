/**
 * Content-type locks for groups (MissRose-inspired locktypes, original code).
 *
 * Classifies inbound messages and consults a per-chat lock set. Destructive
 * Bot API actions (deleteMessage) are opt-in via enforceOptions.allowDelete.
 * Admins should be checked upstream with admin-acl before mutating lock state.
 *
 * URL, invite, and command locks consult both visible text/caption and
 * MessageEntity / caption entities. `text_link` hides the target URL from the
 * text body; `bot_command` can sit past the first character.
 */

import { readBotApiError } from "./admin-acl.js";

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
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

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
 * Telegram Serverless-shaped SQLite adapter (db.run / db.get / db.all).
 * One row per chat; locks_json is a JSON array of lock type strings.
 * Corrupt JSON throws so callers do not treat a broken config as "no locks"
 * and then delete — or skip deletes — from a guessed empty set. Unknown
 * type strings are ignored.
 *
 * @param {SdkDb} db
 * @returns {LockStore}
 */
export function createSqliteLockStore(db) {
  assertDb(db);

  /**
   * @param {unknown} raw
   * @returns {Set<string>}
   */
  function parseLockSet(raw) {
    let parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      throw new Error("gb_mod_locks.locks_json is not valid JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("gb_mod_locks.locks_json must be an array");
    }
    /** @type {Set<string>} */
    const set = new Set();
    for (const type of parsed) {
      if (isLockType(type)) set.add(type);
    }
    return set;
  }

  /**
   * @param {number} chatId
   * @param {Set<string>} locks
   */
  async function writeLocks(chatId, locks) {
    await db.run(
      `INSERT INTO gb_mod_locks (chat_id, locks_json, updated_at)
       VALUES (:chat_id, :locks_json, :updated_at)
       ON CONFLICT(chat_id) DO UPDATE SET
         locks_json = excluded.locks_json,
         updated_at = excluded.updated_at`,
      {
        ":chat_id": chatId,
        ":locks_json": JSON.stringify([...locks]),
        ":updated_at": Date.now(),
      },
    );
  }

  async function getLocks(chatId) {
    const row = await db.get(
      `SELECT locks_json FROM gb_mod_locks WHERE chat_id = :chat_id`,
      { ":chat_id": chatId },
    );
    if (!row) return new Set();
    return parseLockSet(/** @type {{ locks_json?: unknown }} */ (row).locks_json);
  }

  return {
    getLocks,
    async addLocks(chatId, types) {
      const current = await getLocks(chatId);
      for (const type of types || []) {
        if (isLockType(type)) current.add(type);
      }
      await writeLocks(chatId, current);
      return current;
    },
    async removeLocks(chatId, types) {
      const current = await getLocks(chatId);
      for (const type of types || []) current.delete(type);
      await writeLocks(chatId, current);
      return current;
    },
  };
}

const URL_RE = /\bhttps?:\/\//i;
const TME_RE = /\bt\.me\//i;
const INVITE_RE = /(?:t\.me\/(?:joinchat\/|\+)|tg:\/\/join\?invite=)/i;
const PLUS_INVITE_RE = /(?:^|\s)\+[A-Za-z0-9_-]{8,}/;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function hasUrl(value) {
  return typeof value === "string" && (URL_RE.test(value) || TME_RE.test(value));
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function hasInvite(value) {
  return typeof value === "string" && (INVITE_RE.test(value) || PLUS_INVITE_RE.test(value));
}

/**
 * @param {Set<string>} hits
 * @param {unknown} value
 * @param {{ commands?: boolean }} [options]
 */
function notePlainText(hits, value, options = {}) {
  if (typeof value !== "string" || value.length === 0) return;
  if (options.commands && value.startsWith("/")) hits.add("command");
  if (hasUrl(value)) hits.add("url");
  if (hasInvite(value)) hits.add("invitelink");
}

/**
 * Telegram entity offsets are UTF-16 code units, which matches String.slice.
 * @param {unknown} source
 * @param {{ offset?: unknown, length?: unknown }} entity
 */
function entityText(source, entity) {
  if (typeof source !== "string") return "";
  if (typeof entity?.offset !== "number" || typeof entity?.length !== "number") return "";
  if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) return "";
  if (entity.offset < 0 || entity.length <= 0) return "";
  return source.slice(entity.offset, entity.offset + entity.length);
}

/**
 * @param {Set<string>} hits
 * @param {unknown} source
 * @param {unknown} entities
 */
function noteEntities(hits, source, entities) {
  if (!Array.isArray(entities)) return;
  for (const entity of entities) {
    if (!entity || typeof entity.type !== "string") continue;
    if (entity.type === "bot_command") hits.add("command");
    if (entity.type !== "url" && entity.type !== "text_link") continue;
    hits.add("url");
    const visible = entityText(source, entity);
    const target = entity.type === "text_link" && typeof entity.url === "string" ? entity.url : visible;
    if (hasInvite(target) || hasInvite(visible)) hits.add("invitelink");
  }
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
    notePlainText(hits, message.text, { commands: true });
  }
  notePlainText(hits, message.caption, { commands: true });
  noteEntities(hits, message.text, message.entities);
  noteEntities(hits, message.caption, message.caption_entities);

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
    const parsed = readBotApiError(error, "delete_failed");
    return {
      violated: true,
      matched: evaluation.matched,
      deleted: false,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }
}
