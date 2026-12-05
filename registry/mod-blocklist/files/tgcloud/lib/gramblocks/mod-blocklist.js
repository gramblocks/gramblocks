/**
 * Word/phrase blocklist matching for group moderation.
 *
 * Patterns are literal case-insensitive substrings by default, or RegExp
 * sources when wraped as { type: 'regex', source, flags }. Destructive deletes
 * are opt-in and require upstream actor/context validation.
 */

import { readBotApiError } from "./admin-acl.js";

/**
 * @typedef {{ id: string, type: 'literal', value: string }} LiteralPattern
 * @typedef {{ id: string, type: 'regex', source: string, flags?: string }} RegexPattern
 * @typedef {LiteralPattern | RegexPattern} BlocklistPattern
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} BlocklistStore
 * @property {(chatId: number) => Promise<BlocklistPattern[]> | BlocklistPattern[]} list
 * @property {(chatId: number, pattern: BlocklistPattern) => Promise<BlocklistPattern[]> | BlocklistPattern[]} add
 * @property {(chatId: number, id: string) => Promise<BlocklistPattern[]> | BlocklistPattern[]} remove
 */

/**
 * @returns {BlocklistStore}
 */
export function createMemoryBlocklistStore() {
  /** @type {Map<number, BlocklistPattern[]>} */
  const byChat = new Map();
  return {
    list(chatId) {
      return [...(byChat.get(chatId) || [])];
    },
    add(chatId, pattern) {
      const next = [...(byChat.get(chatId) || []), pattern];
      byChat.set(chatId, next);
      return next;
    },
    remove(chatId, id) {
      const next = (byChat.get(chatId) || []).filter((p) => p.id !== id);
      byChat.set(chatId, next);
      return next;
    },
  };
}

/**
 * Telegram Serverless-shaped SQLite adapter (db.run / db.get / db.all).
 * Rows follow gb_mod_blocklist. A corrupt pattern_json row is skipped so it
 * cannot match and cannot cause a delete; valid rows in the same chat still apply.
 *
 * @param {SdkDb} db
 * @returns {BlocklistStore}
 */
export function createSqliteBlocklistStore(db) {
  assertDb(db);

  async function list(chatId) {
    const rows = await db.all(
      `SELECT pattern_json FROM gb_mod_blocklist
       WHERE chat_id = :chat_id
       ORDER BY id ASC`,
      { ":chat_id": chatId },
    );
    /** @type {BlocklistPattern[]} */
    const patterns = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(/** @type {{ pattern_json?: unknown }} */ (row).pattern_json));
        patterns.push(normalizePattern(parsed));
      } catch {
        // Invalid stored pattern: skip (fail closed for that row only).
      }
    }
    return patterns;
  }

  return {
    list,
    async add(chatId, pattern) {
      const normalized = normalizePattern(pattern);
      await db.run(
        `INSERT INTO gb_mod_blocklist (chat_id, pattern_id, pattern_json, created_at)
         VALUES (:chat_id, :pattern_id, :pattern_json, :created_at)`,
        {
          ":chat_id": chatId,
          ":pattern_id": normalized.id,
          ":pattern_json": JSON.stringify(normalized),
          ":created_at": Date.now(),
        },
      );
      return list(chatId);
    },
    async remove(chatId, id) {
      await db.run(
        `DELETE FROM gb_mod_blocklist
         WHERE chat_id = :chat_id AND pattern_id = :pattern_id`,
        { ":chat_id": chatId, ":pattern_id": id },
      );
      return list(chatId);
    },
  };
}

/**
 * @param {BlocklistPattern} pattern
 * @returns {BlocklistPattern}
 */
export function normalizePattern(pattern) {
  if (!pattern || typeof pattern !== "object" || typeof pattern.id !== "string") {
    throw new Error("pattern.id is required");
  }
  if (pattern.type === "literal") {
    if (typeof pattern.value !== "string" || pattern.value.length === 0) {
      throw new Error("literal pattern value is required");
    }
    if (pattern.value.length > 128) {
      throw new Error("literal pattern exceeds 128 characters");
    }
    return { id: pattern.id, type: "literal", value: pattern.value };
  }
  if (pattern.type === "regex") {
    if (typeof pattern.source !== "string" || pattern.source.length === 0) {
      throw new Error("regex pattern source is required");
    }
    // Compile once to validate; reject unsafe flag sets.
    const flags = pattern.flags || "i";
    if (!/^[ims]*$/.test(flags)) {
      throw new Error("regex flags limited to i, m, s");
    }
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern.source, flags);
    } catch {
      throw new Error("invalid regex source");
    }
    return { id: pattern.id, type: "regex", source: pattern.source, flags };
  }
  throw new Error("pattern.type must be literal or regex");
}

/**
 * Extract searchable text from a Message.
 * @param {object} message
 * @returns {string}
 */
export function messageSearchText(message) {
  if (!message || typeof message !== "object") {
    return "";
  }
  const parts = [];
  if (typeof message.text === "string") parts.push(message.text);
  if (typeof message.caption === "string") parts.push(message.caption);
  return parts.join("\n");
}

/**
 * @param {string} text
 * @param {BlocklistPattern[]} patterns
 * @returns {BlocklistPattern[]}
 */
export function matchBlocklist(text, patterns) {
  if (typeof text !== "string" || text.length === 0 || !Array.isArray(patterns)) {
    return [];
  }
  /** @type {BlocklistPattern[]} */
  const hits = [];
  for (const pattern of patterns) {
    try {
      if (pattern.type === "literal") {
        if (text.toLowerCase().includes(pattern.value.toLowerCase())) {
          hits.push(pattern);
        }
      } else if (pattern.type === "regex") {
        const re = new RegExp(pattern.source, pattern.flags || "i");
        if (re.test(text)) {
          hits.push(pattern);
        }
      }
    } catch {
      // Invalid stored regex: skip (fail closed for that pattern only).
    }
  }
  return hits;
}

/**
 * @param {object} options
 * @param {object} options.message
 * @param {BlocklistPattern[]} options.patterns
 * @param {boolean} [options.actorIsAdmin=false]
 * @returns {{ violated: boolean, matched: BlocklistPattern[] }}
 */
export function evaluateBlocklist(options) {
  const { message, patterns, actorIsAdmin = false } = options || {};
  if (actorIsAdmin) {
    return { violated: false, matched: [] };
  }
  const matched = matchBlocklist(messageSearchText(message), patterns || []);
  return { violated: matched.length > 0, matched };
}

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {object} options.message
 * @param {BlocklistPattern[]} options.patterns
 * @param {boolean} [options.actorIsAdmin=false]
 * @param {boolean} [options.allowDelete=false]
 * @param {boolean} [options.actorValidated=false]
 * @returns {Promise<{ violated: boolean, matched: BlocklistPattern[], deleted: boolean, reason?: string }>}
 */
export async function enforceBlocklist(options) {
  const {
    apiInjected,
    message,
    patterns,
    actorIsAdmin = false,
    allowDelete = false,
    actorValidated = false,
  } = options || {};

  const evaluation = evaluateBlocklist({ message, patterns, actorIsAdmin });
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
