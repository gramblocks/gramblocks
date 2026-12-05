/**
 * Server-side Telegram Mini App launch context parser for endpoints.
 *
 * Telegram Serverless verifies initData before invoking endpoints, except when
 * the Mini App opens from a keyboard button or inline mode where initData is
 * empty (or local `tgcloud run` without `--ctx`). Empty initData leaves the
 * user and launch source unknown and does not satisfy `mini-app-authz`.
 *
 * For direct-link launches, `chat_instance` is an opaque identifier for the
 * originating chat. It can label a room, but it never proves chat membership
 * or authorizes a user.
 */

import { parseStartParam } from "./mini-app-start-param.js";

/** Valid `chat_type` values documented on WebAppInitData for direct links. */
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
 * @typedef {'unknown' | 'direct_link' | 'attachment_menu' | 'inline_button' | 'menu_button'} LaunchSource
 */

/**
 * @typedef {object} WebAppUserLike
 * @property {number} id
 * @property {string} [first_name]
 * @property {string} [last_name]
 * @property {string} [username]
 * @property {string} [language_code]
 * @property {boolean} [is_premium]
 * @property {boolean} [is_bot]
 * @property {boolean} [added_to_attachment_menu]
 * @property {boolean} [allows_write_to_pm]
 * @property {string} [photo_url]
 */

/**
 * @typedef {object} WebAppChatLike
 * @property {number} id
 * @property {string} [type]
 * @property {string} [title]
 * @property {string} [username]
 * @property {string} [photo_url]
 */

/**
 * @typedef {object} LaunchContext
 * @property {boolean} empty
 * @property {LaunchSource} launchSource
 * @property {WebAppUserLike | null} user
 * @property {number | null} userId
 * @property {boolean} authenticated
 * @property {boolean} canAuthorize
 * @property {string | null} chatInstance
 * @property {'sender' | 'private' | 'group' | 'supergroup' | 'channel' | null} chatType
 * @property {WebAppChatLike | null} chat
 * @property {WebAppUserLike | null} receiver
 * @property {string | null} roomLabel
 * @property {false} grantsMembership
 * @property {ReturnType<typeof parseStartParam>} startParam
 * @property {number | null} authDate
 * @property {string | null} queryId
 */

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
 * @param {unknown} id
 * @returns {id is number}
 */
function isTelegramUserId(id) {
  return Number.isSafeInteger(id) && id > 0;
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
 * @returns {WebAppUserLike | null}
 */
function normalizeUser(rawUser) {
  if (!isPlainRecord(rawUser)) {
    return null;
  }
  const record = /** @type {Record<string, unknown>} */ (rawUser);
  if (!isTelegramUserId(record.id)) {
    return null;
  }
  /** @type {WebAppUserLike} */
  const user = { id: record.id };
  for (const field of ["first_name", "last_name", "username", "language_code", "photo_url"]) {
    if (typeof record[field] === "string") {
      user[field] = record[field];
    }
  }
  for (const field of ["is_premium", "is_bot", "added_to_attachment_menu", "allows_write_to_pm"]) {
    if (typeof record[field] === "boolean") {
      user[field] = record[field];
    }
  }
  return user;
}

/**
 * @param {unknown} rawChat
 * @returns {WebAppChatLike | null}
 */
function normalizeChat(rawChat) {
  if (!isPlainRecord(rawChat)) {
    return null;
  }
  const record = /** @type {Record<string, unknown>} */ (rawChat);
  if (!Number.isSafeInteger(record.id) || record.id === 0) {
    return null;
  }
  /** @type {WebAppChatLike} */
  const chat = { id: /** @type {number} */ (record.id) };
  for (const field of ["type", "title", "username", "photo_url"]) {
    if (typeof record[field] === "string") {
      chat[field] = record[field];
    }
  }
  return chat;
}

/**
 * Format a room label from an opaque direct-link `chat_instance`.
 *
 * @param {string | null | undefined} chatInstance
 * @returns {string | null}
 */
export function formatRoomLabel(chatInstance) {
  const token = normalizeOpaqueToken(chatInstance);
  return token ? `chat_instance:${token}` : null;
}

/**
 * Parse verified `initData` into a normalized launch context.
 * Empty `initData` yields `empty: true`, `launchSource: "unknown"`, `user: null`,
 * and `authenticated: false` (`canAuthorize: false`).
 *
 * @param {unknown} initData
 * @returns {LaunchContext}
 */
export function parseLaunchContext(initData) {
  if (!isPlainRecord(initData)) {
    return {
      empty: true,
      launchSource: "unknown",
      user: null,
      userId: null,
      authenticated: false,
      canAuthorize: false,
      chatInstance: null,
      chatType: null,
      chat: null,
      receiver: null,
      roomLabel: null,
      grantsMembership: false,
      startParam: parseStartParam(undefined),
      authDate: null,
      queryId: null,
    };
  }

  const record = /** @type {Record<string, unknown>} */ (initData);
  const user = Object.hasOwn(record, "user") ? normalizeUser(record.user) : null;
  const chatInstance = Object.hasOwn(record, "chat_instance")
    ? normalizeOpaqueToken(record.chat_instance)
    : null;
  const rawChatType = Object.hasOwn(record, "chat_type") ? record.chat_type : null;
  const chatType =
    typeof rawChatType === "string" && DIRECT_LINK_CHAT_TYPE_SET.has(rawChatType)
      ? /** @type {LaunchContext['chatType']} */ (rawChatType)
      : null;
  const chat = Object.hasOwn(record, "chat") ? normalizeChat(record.chat) : null;
  const receiver = Object.hasOwn(record, "receiver")
    ? normalizeUser(record.receiver)
    : null;
  const queryId = Object.hasOwn(record, "query_id")
    ? normalizeOpaqueToken(record.query_id)
    : null;
  const rawAuthDate = Object.hasOwn(record, "auth_date") ? record.auth_date : null;
  const authDate =
    Number.isSafeInteger(rawAuthDate) && /** @type {number} */ (rawAuthDate) > 0
      ? /** @type {number} */ (rawAuthDate)
      : null;
  const startParam = parseStartParam(
    Object.hasOwn(record, "start_param") ? record.start_param : undefined,
  );

  /** @type {LaunchSource} */
  let launchSource = "unknown";
  if (chatInstance !== null || chatType !== null) {
    launchSource = "direct_link";
  } else if (chat !== null || receiver !== null) {
    launchSource = "attachment_menu";
  } else if (queryId !== null) {
    launchSource = "inline_button";
  } else if (user !== null || authDate !== null) {
    launchSource = "menu_button";
  }

  const empty =
    launchSource === "unknown" &&
    !startParam.ok;

  return {
    empty,
    launchSource,
    user,
    userId: user ? user.id : null,
    authenticated: user !== null,
    canAuthorize: user !== null,
    chatInstance,
    chatType,
    chat,
    receiver,
    roomLabel: formatRoomLabel(chatInstance),
    grantsMembership: false,
    startParam,
    authDate,
    queryId,
  };
}

/**
 * Read launch context from an endpoint `ctx` object (`ctx.initData`).
 *
 * @param {object} [ctx]
 * @returns {LaunchContext}
 */
export function readLaunchContext(ctx) {
  return parseLaunchContext(ctx?.initData);
}

/**
 * Build a room-labeling summary from a `ctx` or parsed `LaunchContext`.
 * `chat_instance` only labels the room; `grantsMembership` and `membershipVerified`
 * are always `false`.
 *
 * @param {object} [ctxOrLaunch]
 * @returns {{
 *   labeled: boolean,
 *   roomLabel: string | null,
 *   chatInstance: string | null,
 *   chatType: LaunchContext['chatType'],
 *   grantsMembership: false,
 *   membershipVerified: false,
 *   actorId: number | null,
 *   authenticated: boolean,
 * }}
 */
export function labelRoomFromLaunch(ctxOrLaunch) {
  const launch =
    ctxOrLaunch &&
    typeof ctxOrLaunch === "object" &&
    Object.hasOwn(ctxOrLaunch, "launchSource") &&
    Object.hasOwn(ctxOrLaunch, "grantsMembership")
      ? /** @type {LaunchContext} */ (ctxOrLaunch)
      : readLaunchContext(ctxOrLaunch);

  return {
    labeled: launch.roomLabel !== null,
    roomLabel: launch.roomLabel,
    chatInstance: launch.chatInstance,
    chatType: launch.chatType,
    grantsMembership: false,
    membershipVerified: false,
    actorId: launch.userId,
    authenticated: launch.authenticated,
  };
}

/**
 * Require a verified `initData.user` on the launch context, throwing `EndpointError`
 * with `MISSING_INIT_USER` when `initData` is empty or omits `user`.
 *
 * @param {object} ctx
 * @param {new (message: string, parameters?: object) => Error} EndpointError
 * @returns {LaunchContext & { user: WebAppUserLike, userId: number, authenticated: true, canAuthorize: true }}
 */
export function requireAuthenticatedLaunch(ctx, EndpointError) {
  if (typeof EndpointError !== "function") {
    throw new Error("requireAuthenticatedLaunch requires EndpointError from sdk");
  }
  const launch = readLaunchContext(ctx);
  if (!launch.authenticated || !launch.user || launch.userId === null) {
    throw new EndpointError("Authenticated Mini App user is required", {
      code: "MISSING_INIT_USER",
    });
  }
  return /** @type {LaunchContext & { user: WebAppUserLike, userId: number, authenticated: true, canAuthorize: true }} */ (
    launch
  );
}

/**
 * Require both an authenticated user and a direct-link `chat_instance` room label.
 * Still never grants chat membership (`grantsMembership: false`).
 *
 * @param {object} ctx
 * @param {new (message: string, parameters?: object) => Error} EndpointError
 * @returns {{
 *   roomLabel: string,
 *   chatInstance: string,
 *   chatType: LaunchContext['chatType'],
 *   actorId: number,
 *   user: WebAppUserLike,
 *   grantsMembership: false,
 *   membershipVerified: false,
 *   startParam: ReturnType<typeof parseStartParam>,
 * }}
 */
export function resolveDirectLinkRoom(ctx, EndpointError) {
  const launch = requireAuthenticatedLaunch(ctx, EndpointError);
  if (!launch.roomLabel || !launch.chatInstance) {
    throw new EndpointError(
      "Direct-link chat_instance is required to label the room",
      { code: "MISSING_CHAT_INSTANCE" },
    );
  }
  return {
    roomLabel: launch.roomLabel,
    chatInstance: launch.chatInstance,
    chatType: launch.chatType,
    actorId: launch.userId,
    user: launch.user,
    grantsMembership: false,
    membershipVerified: false,
    startParam: launch.startParam,
  };
}
