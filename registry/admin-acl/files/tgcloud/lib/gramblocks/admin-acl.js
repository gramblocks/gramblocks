/**
 * Fail-closed admin access checks using live getChatMember permissions.
 *
 * Never trusts client-supplied role claims. On Bot API errors, missing members,
 * or incomplete permission payloads, access is denied.
 */

/** @typedef {'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked'} ChatMemberStatus */

/**
 * Permission flags on ChatMemberAdministrator / ChatAdministratorRights.
 * @typedef {'can_manage_chat' | 'can_delete_messages' | 'can_manage_video_chats' | 'can_restrict_members' | 'can_promote_members' | 'can_change_info' | 'can_invite_users' | 'can_post_messages' | 'can_edit_messages' | 'can_pin_messages' | 'can_manage_topics' | 'can_post_stories' | 'can_edit_stories' | 'can_delete_stories' | 'can_manage_direct_messages'} AdminPermission
 */

const ADMIN_STATUSES = new Set(["creator", "administrator"]);

/**
 * Telegram Serverless throws `BotApiError` with numeric `.code` and
 * `.description`. Older call sites and tests throw plain errors that only set
 * Bot API `error_code`. Prefer `.code` when it is a finite number; ignore
 * non-numeric `.code` (Node syscall codes) and fall back to `error_code`.
 *
 * @param {unknown} error
 * @param {string} [fallback]
 * @returns {{ error_code?: number, description: string }}
 */
export function readBotApiError(error, fallback = "api_failed") {
  if (!error || typeof error !== "object") {
    const text = typeof error === "string" && error.length > 0 ? error : fallback;
    return { description: text };
  }
  const err = /** @type {{ code?: unknown, error_code?: unknown, description?: unknown, message?: unknown }} */ (
    error
  );
  const sdkCode = typeof err.code === "number" && Number.isFinite(err.code) ? err.code : undefined;
  const legacyCode =
    typeof err.error_code === "number" && Number.isFinite(err.error_code) ? err.error_code : undefined;
  const errorCode = sdkCode ?? legacyCode;
  const description =
    (typeof err.description === "string" && err.description) ||
    (typeof err.message === "string" && err.message) ||
    fallback;
  return errorCode === undefined ? { description } : { error_code: errorCode, description };
}

/**
 * @param {unknown} error
 * @returns {{ ok: false, error_code?: number, description: string }}
 */
function normalizeApiError(error) {
  return { ok: false, ...readBotApiError(error, "getChatMember failed") };
}

/**
 * @param {object} member ChatMember result
 * @param {AdminPermission[]} [required]
 * @returns {{ allowed: boolean, status: string, reason?: string }}
 */
export function evaluateMemberAccess(member, required = []) {
  if (!member || typeof member !== "object" || typeof member.status !== "string") {
    return { allowed: false, status: "unknown", reason: "invalid_member" };
  }

  const status = member.status;
  if (!ADMIN_STATUSES.has(status)) {
    return { allowed: false, status, reason: "not_admin" };
  }

  // Chat owners implicitly hold all rights.
  if (status === "creator") {
    return { allowed: true, status };
  }

  for (const perm of required) {
    if (member[perm] !== true) {
      return { allowed: false, status, reason: `missing_${perm}` };
    }
  }
  return { allowed: true, status };
}

/**
 * Live membership check. Fail closed on transport/API failures.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.userId
 * @param {AdminPermission[]} [options.required] Extra administrator rights (ignored for creator)
 * @returns {Promise<{ allowed: boolean, status?: string, reason?: string, member?: object, error_code?: number, description?: string }>}
 */
export async function checkAdminAccess(options) {
  const { apiInjected, chatId, userId, required = [] } = options || {};
  if (typeof apiInjected !== "function") {
    return { allowed: false, reason: "missing_api" };
  }
  if (chatId == null || chatId === "") {
    return { allowed: false, reason: "missing_chat_id" };
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return { allowed: false, reason: "missing_user_id" };
  }

  let member;
  try {
    member = await apiInjected("getChatMember", {
      chat_id: chatId,
      user_id: userId,
    });
  } catch (error) {
    return { ...normalizeApiError(error), allowed: false, reason: "api_error" };
  }

  if (!member || typeof member !== "object") {
    return { allowed: false, reason: "empty_member" };
  }

  const decision = evaluateMemberAccess(member, required);
  return { ...decision, member };
}

/**
 * Require admin access or throw a structured denial (for handler early-exit).
 * @param {Parameters<typeof checkAdminAccess>[0]} options
 */
export async function assertAdminAccess(options) {
  const result = await checkAdminAccess(options);
  if (!result.allowed) {
    const err = new Error(result.reason || result.description || "forbidden");
    err.name = "AdminAccessDenied";
    Object.assign(err, result);
    throw err;
  }
  return result;
}

/**
 * True when status indicates the user is presently in the chat.
 * @param {string} status
 * @param {object} [member]
 * @returns {boolean}
 */
export function isPresentMember(status, member) {
  if (status === "member" || status === "administrator" || status === "creator") {
    return true;
  }
  if (status === "restricted") {
    return member?.is_member === true;
  }
  return false;
}
