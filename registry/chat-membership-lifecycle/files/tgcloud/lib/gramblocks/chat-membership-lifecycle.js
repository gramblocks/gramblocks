/**
 * Monotonic persistence for Telegram `my_chat_member` updates.
 *
 * Tracks the bot's own membership status per chat (private, group, supergroup,
 * channel). Out-of-order deliveries and older `my_chat_member` updates never
 * overwrite newer stored state. In private chats, `kicked` is stored as
 * `blocked` (`status = 'blocked'`, `isBlocked = true`).
 *
 * @see https://core.telegram.org/bots/api#chatmemberupdated
 * @see https://core.telegram.org/bots/api#chatmember
 */

/** @typedef {'private' | 'group' | 'supergroup' | 'channel'} TelegramChatType */
/** @typedef {'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked'} RawChatMemberStatus */
/** @typedef {RawChatMemberStatus | 'blocked'} LifecycleStatus */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} ChatMembership
 * @property {number} chatId
 * @property {TelegramChatType} chatType
 * @property {LifecycleStatus} status
 * @property {RawChatMemberStatus} rawStatus
 * @property {RawChatMemberStatus | null} oldStatus
 * @property {boolean} isMember
 * @property {boolean} isBlocked
 * @property {boolean | null} canSendMessages
 * @property {number | null} actorUserId
 * @property {number | null} botUserId
 * @property {number} eventDate
 * @property {number | null} lastUpdateId
 * @property {string | null} chatTitle
 * @property {{ viaJoinRequest: boolean, viaChatFolderInviteLink: boolean, hasInviteLink: boolean }} meta
 * @property {number} createdAt
 * @property {number} updatedAt
 */

export const CHAT_TYPES = new Set(["private", "group", "supergroup", "channel"]);
export const RAW_MEMBER_STATUSES = new Set([
  "creator",
  "administrator",
  "member",
  "restricted",
  "left",
  "kicked",
]);
export const LIFECYCLE_STATUSES = new Set([
  ...RAW_MEMBER_STATUSES,
  "blocked",
]);

/**
 * Normalize a Telegram `ChatMemberUpdated` (`my_chat_member`) object.
 * Maps private-chat `kicked` to `status: 'blocked'` while keeping `rawStatus: 'kicked'`.
 *
 * @param {unknown} myChatMember
 * @returns {{ ok: true, value: { chatId: number, chatType: TelegramChatType, status: LifecycleStatus, rawStatus: RawChatMemberStatus, oldStatus: RawChatMemberStatus | null, isMember: boolean, isBlocked: boolean, canSendMessages: boolean | null, actorUserId: number | null, botUserId: number | null, eventDate: number, chatTitle: string | null, meta: { viaJoinRequest: boolean, viaChatFolderInviteLink: boolean, hasInviteLink: boolean } } } | { ok: false, reason: string }}
 */
export function normalizeChatMembership(myChatMember) {
  if (!myChatMember || typeof myChatMember !== "object" || Array.isArray(myChatMember)) {
    return { ok: false, reason: "missing_my_chat_member" };
  }

  const event = /** @type {Record<string, any>} */ (myChatMember);
  const chat = event.chat;
  if (!chat || typeof chat !== "object" || !Number.isSafeInteger(chat.id) || chat.id === 0) {
    return { ok: false, reason: "invalid_chat_id" };
  }
  if (typeof chat.type !== "string" || !CHAT_TYPES.has(chat.type)) {
    return { ok: false, reason: "invalid_chat_type" };
  }
  if (!Number.isSafeInteger(event.date) || event.date < 0) {
    return { ok: false, reason: "invalid_date" };
  }

  const nextMember = event.new_chat_member;
  if (
    !nextMember ||
    typeof nextMember !== "object" ||
    typeof nextMember.status !== "string" ||
    !RAW_MEMBER_STATUSES.has(nextMember.status)
  ) {
    return { ok: false, reason: "invalid_new_chat_member" };
  }

  const prevMember = event.old_chat_member;
  /** @type {RawChatMemberStatus | null} */
  const oldStatus =
    prevMember &&
    typeof prevMember === "object" &&
    typeof prevMember.status === "string" &&
    RAW_MEMBER_STATUSES.has(prevMember.status)
      ? /** @type {RawChatMemberStatus} */ (prevMember.status)
      : null;

  const chatType = /** @type {TelegramChatType} */ (chat.type);
  const rawStatus = /** @type {RawChatMemberStatus} */ (nextMember.status);
  /** @type {LifecycleStatus} */
  const status = chatType === "private" && rawStatus === "kicked" ? "blocked" : rawStatus;
  const isBlocked = status === "blocked";

  let isMember = false;
  if (rawStatus === "creator" || rawStatus === "administrator" || rawStatus === "member") {
    isMember = true;
  } else if (rawStatus === "restricted") {
    isMember = nextMember.is_member === true;
  }

  /** @type {boolean | null} */
  let canSendMessages = null;
  if (!isMember) {
    canSendMessages = false;
  } else if (chatType === "channel") {
    if (rawStatus === "creator") {
      canSendMessages = true;
    } else if (rawStatus === "administrator") {
      canSendMessages =
        typeof nextMember.can_post_messages === "boolean" ? nextMember.can_post_messages : null;
    } else {
      canSendMessages = false;
    }
  } else if (rawStatus === "restricted") {
    canSendMessages =
      typeof nextMember.can_send_messages === "boolean" ? nextMember.can_send_messages : null;
  } else {
    canSendMessages = true;
  }

  const actorUserId = Number.isSafeInteger(event.from?.id) && event.from.id > 0 ? event.from.id : null;
  const botUserId =
    Number.isSafeInteger(nextMember.user?.id) && nextMember.user.id > 0 ? nextMember.user.id : null;
  const chatTitle = typeof chat.title === "string" && chat.title.length > 0 ? chat.title : null;

  return {
    ok: true,
    value: {
      chatId: chat.id,
      chatType,
      status,
      rawStatus,
      oldStatus,
      isMember,
      isBlocked,
      canSendMessages,
      actorUserId,
      botUserId,
      eventDate: event.date,
      chatTitle,
      meta: {
        viaJoinRequest: Boolean(event.via_join_request),
        viaChatFolderInviteLink: Boolean(event.via_chat_folder_invite_link),
        hasInviteLink: Boolean(event.invite_link),
      },
    },
  };
}

/**
 * Persist a `my_chat_member` update monotonically.
 *
 * Ordering guarantees (enforced in a single SQLite statement):
 * - When both the stored row and the incoming update carry `updateId`, the
 *   sequence takes precedence within the same Telegram update sequence.
 * - When either side has no `updateId`, the update applies only if `date > event_date`.
 * - After at least a week without new bot updates, Telegram may choose a new
 *   random update ID. A timestamp at least a week newer permits that rollover.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} [options.update] Full Telegram `Update` containing `my_chat_member` and optional `update_id`
 * @param {object} [options.myChatMember] Direct `ChatMemberUpdated` (`update.my_chat_member`)
 * @param {number | null} [options.updateId] Optional `Update.update_id` override
 * @param {number} [options.now] Current epoch milliseconds
 * @returns {Promise<{ applied: boolean, stale: boolean, duplicate: boolean, reason?: string, membership: ChatMembership | null }>}
 */
export async function recordMyChatMember(options) {
  const { db, update, myChatMember, updateId, now = Date.now() } = options || {};
  assertDb(db);
  assertNow(now);

  const rawEvent = myChatMember !== undefined ? myChatMember : /** @type {any} */ (update)?.my_chat_member;
  const resolvedUpdateId =
    updateId !== undefined
      ? updateId
      : /** @type {any} */ (update)?.update_id !== undefined
        ? /** @type {any} */ (update).update_id
        : null;

  if (resolvedUpdateId !== null && (!Number.isSafeInteger(resolvedUpdateId) || resolvedUpdateId < 0)) {
    return { applied: false, stale: false, duplicate: false, reason: "invalid_update_id", membership: null };
  }

  const normalizedResult = normalizeChatMembership(rawEvent);
  if (!normalizedResult.ok) {
    return {
      applied: false,
      stale: false,
      duplicate: false,
      reason: normalizedResult.reason,
      membership: null,
    };
  }

  const n = normalizedResult.value;
  const res = await db.run(
    `INSERT INTO gb_chat_memberships (
       chat_id, chat_type, status, raw_status, old_status,
       is_member, is_blocked, can_send_messages,
       actor_user_id, bot_user_id, event_date, last_update_id,
       chat_title, meta_json, created_at, updated_at
     ) VALUES (
       :chat_id, :chat_type, :status, :raw_status, :old_status,
       :is_member, :is_blocked, :can_send_messages,
       :actor_user_id, :bot_user_id, :event_date, :last_update_id,
       :chat_title, :meta_json, :now, :now
     )
     ON CONFLICT(chat_id) DO UPDATE SET
       chat_type = excluded.chat_type,
       status = excluded.status,
       raw_status = excluded.raw_status,
       old_status = excluded.old_status,
       is_member = excluded.is_member,
       is_blocked = excluded.is_blocked,
       can_send_messages = excluded.can_send_messages,
       actor_user_id = excluded.actor_user_id,
       bot_user_id = excluded.bot_user_id,
       event_date = excluded.event_date,
       last_update_id = excluded.last_update_id,
       chat_title = excluded.chat_title,
       meta_json = excluded.meta_json,
       updated_at = excluded.updated_at
     WHERE (
       gb_chat_memberships.last_update_id IS NOT NULL
       AND excluded.last_update_id IS NOT NULL
       AND excluded.last_update_id > gb_chat_memberships.last_update_id
       AND excluded.event_date >= gb_chat_memberships.event_date
     ) OR (
       (gb_chat_memberships.last_update_id IS NULL OR excluded.last_update_id IS NULL)
       AND excluded.event_date > gb_chat_memberships.event_date
     ) OR excluded.event_date - gb_chat_memberships.event_date >= 7 * 24 * 60 * 60
     RETURNING *`,
    {
      ":chat_id": n.chatId,
      ":chat_type": n.chatType,
      ":status": n.status,
      ":raw_status": n.rawStatus,
      ":old_status": n.oldStatus,
      ":is_member": n.isMember ? 1 : 0,
      ":is_blocked": n.isBlocked ? 1 : 0,
      ":can_send_messages": n.canSendMessages === null ? null : n.canSendMessages ? 1 : 0,
      ":actor_user_id": n.actorUserId,
      ":bot_user_id": n.botUserId,
      ":event_date": n.eventDate,
      ":last_update_id": resolvedUpdateId,
      ":chat_title": n.chatTitle,
      ":meta_json": JSON.stringify(n.meta),
      ":now": now,
    },
  );

  if (res.rows.length > 0) {
    return {
      applied: true,
      stale: false,
      duplicate: false,
      membership: mapMembershipRow(res.rows[0]),
    };
  }

  const currentRow = await db.get(
    `SELECT * FROM gb_chat_memberships WHERE chat_id = :chat_id`,
    { ":chat_id": n.chatId },
  );
  if (!currentRow) {
    throw new Error("chat membership row missing after conflict");
  }

  const current = mapMembershipRow(currentRow);
  const exactDuplicate =
    (resolvedUpdateId !== null && current.lastUpdateId !== null && current.lastUpdateId === resolvedUpdateId) ||
    (resolvedUpdateId === null && current.lastUpdateId === null && current.eventDate === n.eventDate);

  return {
    applied: false,
    stale: !exactDuplicate,
    duplicate: exactDuplicate,
    reason: exactDuplicate ? "duplicate_update" : "stale_update",
    membership: current,
  };
}

/**
 * Load the stored membership lifecycle record for a chat.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @returns {Promise<ChatMembership | null>}
 */
export async function getChatMembership(options) {
  const { db, chatId } = options || {};
  assertDb(db);
  assertChatId(chatId);
  const row = await db.get(
    `SELECT * FROM gb_chat_memberships WHERE chat_id = :chat_id`,
    { ":chat_id": chatId },
  );
  return row ? mapMembershipRow(row) : null;
}

/**
 * Check whether a chat is currently reachable according to persisted lifecycle state.
 * Unknown chats (no `my_chat_member` recorded yet) report `{ known: false, reachable: true, blocked: false }`.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @returns {Promise<{ known: boolean, reachable: boolean, blocked: boolean, status: LifecycleStatus | null, membership: ChatMembership | null }>}
 */
export async function isChatReachable(options) {
  const membership = await getChatMembership(options);
  if (!membership) {
    return {
      known: false,
      reachable: true,
      blocked: false,
      status: null,
      membership: null,
    };
  }
  const reachable = membership.isMember && membership.canSendMessages !== false;
  return {
    known: true,
    reachable,
    blocked: membership.isBlocked,
    status: membership.status,
    membership,
  };
}

/**
 * List persisted chat memberships with bounded keyset pagination.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {LifecycleStatus} [options.status]
 * @param {TelegramChatType} [options.chatType]
 * @param {boolean} [options.blockedOnly=false]
 * @param {number | null} [options.afterChatId=null]
 * @param {number} [options.limit=50]
 * @returns {Promise<{ items: ChatMembership[], nextCursor: number | null, hasMore: boolean }>}
 */
export async function listChatMemberships(options) {
  const {
    db,
    status,
    chatType,
    blockedOnly = false,
    afterChatId = null,
    limit = 50,
  } = options || {};
  assertDb(db);

  if (status !== undefined && !LIFECYCLE_STATUSES.has(status)) {
    throw new Error(`Invalid status filter: ${status}`);
  }
  if (chatType !== undefined && !CHAT_TYPES.has(chatType)) {
    throw new Error(`Invalid chatType filter: ${chatType}`);
  }
  if (typeof blockedOnly !== "boolean") {
    throw new TypeError("blockedOnly must be a boolean");
  }
  if (afterChatId !== null && !Number.isSafeInteger(afterChatId)) {
    throw new TypeError("afterChatId must be a safe integer or null");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new RangeError("limit must be an integer between 1 and 200");
  }

  /** @type {string[]} */
  const clauses = [];
  /** @type {Record<string, unknown>} */
  const params = { ":limit": limit + 1 };

  if (status !== undefined) {
    clauses.push("status = :status");
    params[":status"] = status;
  }
  if (chatType !== undefined) {
    clauses.push("chat_type = :chat_type");
    params[":chat_type"] = chatType;
  }
  if (blockedOnly) {
    clauses.push("is_blocked = 1");
  }
  if (afterChatId !== null) {
    clauses.push("chat_id > :after_chat_id");
    params[":after_chat_id"] = afterChatId;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await db.all(
    `SELECT * FROM gb_chat_memberships
     ${whereSql}
     ORDER BY chat_id ASC
     LIMIT :limit`,
    params,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items = page.map(mapMembershipRow);
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].chatId : null;
  return { items, nextCursor, hasMore };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {ChatMembership}
 */
function mapMembershipRow(row) {
  let meta = { viaJoinRequest: false, viaChatFolderInviteLink: false, hasInviteLink: false };
  try {
    const parsed = JSON.parse(String(row.meta_json || "{}"));
    if (parsed && typeof parsed === "object") {
      meta = {
        viaJoinRequest: Boolean(parsed.viaJoinRequest),
        viaChatFolderInviteLink: Boolean(parsed.viaChatFolderInviteLink),
        hasInviteLink: Boolean(parsed.hasInviteLink),
      };
    }
  } catch {
    // Keep default metadata when stored JSON cannot be parsed.
  }

  return {
    chatId: Number(row.chat_id),
    chatType: /** @type {TelegramChatType} */ (String(row.chat_type)),
    status: /** @type {LifecycleStatus} */ (String(row.status)),
    rawStatus: /** @type {RawChatMemberStatus} */ (String(row.raw_status)),
    oldStatus: row.old_status == null ? null : /** @type {RawChatMemberStatus} */ (String(row.old_status)),
    isMember: Number(row.is_member) === 1,
    isBlocked: Number(row.is_blocked) === 1,
    canSendMessages: row.can_send_messages == null ? null : Number(row.can_send_messages) === 1,
    actorUserId: row.actor_user_id == null ? null : Number(row.actor_user_id),
    botUserId: row.bot_user_id == null ? null : Number(row.bot_user_id),
    eventDate: Number(row.event_date),
    lastUpdateId: row.last_update_id == null ? null : Number(row.last_update_id),
    chatTitle: row.chat_title == null ? null : String(row.chat_title),
    meta,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }
}

/**
 * @param {number} chatId
 */
function assertChatId(chatId) {
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    throw new Error("chatId must be a non-zero safe integer");
  }
}

/**
 * @param {number} now
 */
function assertNow(now) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative safe integer in milliseconds");
  }
}
