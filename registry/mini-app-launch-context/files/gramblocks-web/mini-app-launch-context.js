/**
 * Browser-side Mini App launch context inspector.
 *
 * Inspects `Telegram.WebApp.initData`, `Telegram.WebApp.initDataUnsafe`, and
 * `location.search` (via `mini-app-start-param`). Values from the browser are
 * advisory UI hints only; empty `initData` (keyboard button or inline mode)
 * leaves user and launch source unknown and cannot authorize server calls.
 */

import { resolveStartAttribution } from "./mini-app-start-param.js";

export const DIRECT_LINK_CHAT_TYPES = Object.freeze([
  "sender",
  "private",
  "group",
  "supergroup",
  "channel",
]);

const DIRECT_LINK_CHAT_TYPE_SET = new Set(DIRECT_LINK_CHAT_TYPES);
const OPAQUE_TOKEN_PATTERN = /^[^\s\u0000-\u001f]{1,256}$/;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeOpaqueToken(value) {
  if (typeof value !== "string" || !OPAQUE_TOKEN_PATTERN.test(value)) {
    return null;
  }
  return value;
}

/**
 * @param {unknown} rawUser
 * @returns {{ id: number } | null}
 */
function normalizeUser(rawUser) {
  if (!isPlainRecord(rawUser)) {
    return null;
  }
  const record = /** @type {Record<string, unknown>} */ (rawUser);
  if (!Number.isSafeInteger(record.id) || /** @type {number} */ (record.id) <= 0) {
    return null;
  }
  /** @type {{ id: number, [key: string]: unknown }} */
  const user = { id: /** @type {number} */ (record.id) };
  for (const field of ["first_name", "last_name", "username", "language_code"]) {
    if (typeof record[field] === "string") {
      user[field] = record[field];
    }
  }
  if (typeof record.is_premium === "boolean") {
    user.is_premium = record.is_premium;
  }
  return user;
}

/**
 * Parse a raw query-encoded `Telegram.WebApp.initData` string into an unsafe preview object.
 * Does not verify any cryptographic hash; Telegram Serverless verifies on endpoints.
 *
 * @param {string} rawInitData
 * @returns {Record<string, unknown>}
 */
function parseRawInitDataString(rawInitData) {
  const params = new URLSearchParams(rawInitData);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of ["query_id", "chat_type", "chat_instance", "start_param"]) {
    const value = params.get(key);
    if (value !== null && value.length > 0) {
      out[key] = value;
    }
  }
  const authDate = params.get("auth_date");
  if (authDate !== null && /^\d+$/.test(authDate)) {
    out.auth_date = Number(authDate);
  }
  for (const jsonKey of ["user", "receiver", "chat"]) {
    const raw = params.get(jsonKey);
    if (raw) {
      try {
        out[jsonKey] = JSON.parse(raw);
      } catch {
        // Ignore malformed JSON segments in client preview parsing.
      }
    }
  }
  return out;
}

/**
 * @typedef {object} ClientLaunchContext
 * @property {boolean} empty
 * @property {boolean} hasInitData
 * @property {'unknown' | 'direct_link' | 'attachment_menu' | 'inline_button' | 'menu_button'} launchSource
 * @property {{ id: number } | null} user
 * @property {number | null} userId
 * @property {boolean} canAuthorizeServer
 * @property {true} advisoryOnly
 * @property {string | null} chatInstance
 * @property {'sender' | 'private' | 'group' | 'supergroup' | 'channel' | null} chatType
 * @property {string | null} roomLabel
 * @property {false} grantsMembership
 * @property {ReturnType<typeof resolveStartAttribution>} startAttribution
 */

/**
 * Resolve Mini App launch context for client UI routing.
 *
 * @param {object} [options]
 * @param {{ initData?: string, initDataUnsafe?: object }} [options.webApp]
 * @param {string} [options.initData]
 * @param {object} [options.initDataUnsafe]
 * @param {string} [options.search]
 * @param {string} [options.explicitStartParam]
 * @returns {ClientLaunchContext}
 */
export function resolveClientLaunchContext(options = {}) {
  const webApp = isPlainRecord(options.webApp)
    ? /** @type {{ initData?: unknown, initDataUnsafe?: unknown }} */ (options.webApp)
    : null;
  const rawInitData =
    typeof options.initData === "string"
      ? options.initData
      : typeof webApp?.initData === "string"
        ? webApp.initData
        : undefined;

  const explicitEmptyInitData =
    rawInitData !== undefined && rawInitData.trim().length === 0;

  const providedUnsafe = isPlainRecord(options.initDataUnsafe)
    ? /** @type {Record<string, unknown>} */ (options.initDataUnsafe)
    : isPlainRecord(webApp?.initDataUnsafe)
      ? /** @type {Record<string, unknown>} */ (webApp.initDataUnsafe)
      : null;

  const parsedUnsafe =
    !explicitEmptyInitData && rawInitData
      ? parseRawInitDataString(rawInitData)
      : {};

  const unsafe = explicitEmptyInitData
    ? {}
    : { ...parsedUnsafe, ...(providedUnsafe || {}) };

  const startAttribution = resolveStartAttribution({
    initDataUnsafe: explicitEmptyInitData ? {} : unsafe,
    search: options.search,
    explicit: options.explicitStartParam,
  });

  if (explicitEmptyInitData) {
    return {
      empty: true,
      hasInitData: false,
      launchSource: "unknown",
      user: null,
      userId: null,
      canAuthorizeServer: false,
      advisoryOnly: true,
      chatInstance: null,
      chatType: null,
      roomLabel: null,
      grantsMembership: false,
      startAttribution,
    };
  }

  const user = Object.hasOwn(unsafe, "user") ? normalizeUser(unsafe.user) : null;
  const chatInstance = Object.hasOwn(unsafe, "chat_instance")
    ? normalizeOpaqueToken(unsafe.chat_instance)
    : null;
  const rawChatType = Object.hasOwn(unsafe, "chat_type") ? unsafe.chat_type : null;
  const chatType =
    typeof rawChatType === "string" && DIRECT_LINK_CHAT_TYPE_SET.has(rawChatType)
      ? /** @type {ClientLaunchContext['chatType']} */ (rawChatType)
      : null;
  const queryId = Object.hasOwn(unsafe, "query_id")
    ? normalizeOpaqueToken(unsafe.query_id)
    : null;
  const hasChat =
    Object.hasOwn(unsafe, "chat") &&
    isPlainRecord(unsafe.chat) &&
    Number.isSafeInteger(unsafe.chat.id) &&
    unsafe.chat.id !== 0;
  const hasReceiver = Object.hasOwn(unsafe, "receiver") && normalizeUser(unsafe.receiver) !== null;
  const hasAuthDate =
    Object.hasOwn(unsafe, "auth_date") &&
    Number.isSafeInteger(unsafe.auth_date) &&
    /** @type {number} */ (unsafe.auth_date) > 0;

  /** @type {ClientLaunchContext['launchSource']} */
  let launchSource = "unknown";
  if (chatInstance !== null || chatType !== null) {
    launchSource = "direct_link";
  } else if (hasChat || hasReceiver) {
    launchSource = "attachment_menu";
  } else if (queryId !== null) {
    launchSource = "inline_button";
  } else if (user !== null || hasAuthDate) {
    launchSource = "menu_button";
  }

  const hasInitData =
    typeof rawInitData === "string"
      ? rawInitData.trim().length > 0
      : launchSource !== "unknown";

  return {
    empty: !hasInitData && launchSource === "unknown",
    hasInitData,
    launchSource,
    user,
    userId: user ? user.id : null,
    canAuthorizeServer: Boolean(typeof rawInitData === "string" && rawInitData.trim().length > 0 && user),
    advisoryOnly: true,
    chatInstance,
    chatType,
    roomLabel: chatInstance ? `chat_instance:${chatInstance}` : null,
    grantsMembership: false,
    startAttribution,
  };
}
