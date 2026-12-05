/**
 * Admin-gated warning ladder for Telegram group moderation.
 *
 * - Actors must pass live admin-acl checks (`can_restrict_members`).
 * - Chat admins (creator / administrator) cannot be warned; API failures fail closed.
 * - Threshold punishment claims are atomic in SQLite so concurrent warnings
 *   crossing the threshold execute the Bot API punishment at most once.
 * - All mutations record structured events in operation-journal.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { appendOperation } from "./operation-journal.js";

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/** @typedef {'mute' | 'kick' | 'ban'} WarnPunishMode */
/** @typedef {'none' | 'claimed' | 'punished' | 'failed' | 'outcome_unknown'} PunishStatus */

/**
 * @typedef {object} WarnRule
 * @property {number} chatId
 * @property {number} threshold
 * @property {WarnPunishMode} mode
 * @property {number | null} durationSec
 * @property {boolean} resetOnPunish
 * @property {number} updatedAt
 * @property {boolean} [isDefault]
 */

/**
 * @typedef {object} WarnStrike
 * @property {number} id
 * @property {number} chatId
 * @property {number} userId
 * @property {number} actorId
 * @property {string} reason
 * @property {string | null} eventId
 * @property {'active' | 'pardoned' | 'consumed'} status
 * @property {number} createdAt
 * @property {number | null} clearedAt
 * @property {number | null} clearedBy
 */

export const WARN_PUNISH_MODES = Object.freeze(["mute", "kick", "ban"]);
const WARN_MODE_SET = new Set(WARN_PUNISH_MODES);
const MIN_DURATION_SEC = 30;
const MAX_DURATION_SEC = 366 * 86400;
const MAX_THRESHOLD = 100;

export const DEFAULT_WARN_RULE = Object.freeze({
  threshold: 3,
  mode: /** @type {WarnPunishMode} */ ("mute"),
  durationSec: null,
  resetOnPunish: true,
});

const MUTE_PERMISSIONS = Object.freeze({
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
});

let claimBurst = 0;

/**
 * Mint an isolate-unique claim token without Node globals.
 * @param {number} now
 * @returns {string}
 */
function mintClaimOwner(now) {
  claimBurst = (claimBurst + 1) % 1296;
  const entropy = Math.floor(Math.random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0");
  return `wl_${now.toString(36)}_${entropy}_${claimBurst.toString(36).padStart(2, "0")}`;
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
 * @param {unknown} raw
 * @returns {number | null}
 */
function normalizeChatId(raw) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw !== 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?[1-9]\d{0,15}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n !== 0 ? n : null;
  }
  return null;
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function normalizeUserId(raw) {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

/**
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeNow(raw) {
  const now = raw === undefined ? Date.now() : raw;
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative integer timestamp in ms");
  }
  return now;
}

/**
 * @param {unknown} reason
 * @param {string} fallback
 * @returns {string}
 */
function normalizeReason(reason, fallback) {
  const cleaned = String(reason ?? "")
    .trim()
    .slice(0, 500);
  return cleaned || fallback;
}

/**
 * @param {object} options
 * @param {number} options.threshold
 * @param {WarnPunishMode} options.mode
 * @param {number | null | undefined} options.durationSec
 * @param {boolean} options.resetOnPunish
 */
function validateRuleInput({ threshold, mode, durationSec, resetOnPunish }) {
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_THRESHOLD) {
    throw new Error(`threshold must be an integer 1..${MAX_THRESHOLD}`);
  }
  if (!WARN_MODE_SET.has(mode)) {
    throw new Error("mode must be one of: mute, kick, ban");
  }
  if (typeof resetOnPunish !== "boolean") {
    throw new Error("resetOnPunish must be a boolean");
  }
  if (durationSec !== null && durationSec !== undefined) {
    if (mode === "kick") {
      throw new Error("durationSec is not supported for kick mode");
    }
    if (!Number.isSafeInteger(durationSec) || durationSec < MIN_DURATION_SEC || durationSec > MAX_DURATION_SEC) {
      throw new Error(`durationSec must be null or an integer ${MIN_DURATION_SEC}..${MAX_DURATION_SEC}`);
    }
  }
}

/**
 * @param {object} row
 * @returns {WarnRule}
 */
function mapRuleRow(row) {
  return {
    chatId: Number(row.chat_id),
    threshold: Number(row.threshold),
    mode: /** @type {WarnPunishMode} */ (String(row.mode)),
    durationSec: row.duration_sec == null ? null : Number(row.duration_sec),
    resetOnPunish: Number(row.reset_on_punish) === 1,
    updatedAt: Number(row.updated_at),
    isDefault: false,
  };
}

/**
 * @param {object} row
 * @returns {WarnStrike}
 */
function mapStrikeRow(row) {
  return {
    id: Number(row.id),
    chatId: Number(row.chat_id),
    userId: Number(row.user_id),
    actorId: Number(row.actor_id),
    reason: String(row.reason),
    eventId: row.event_id == null ? null : String(row.event_id),
    status: /** @type {WarnStrike['status']} */ (String(row.status)),
    createdAt: Number(row.created_at),
    clearedAt: row.cleared_at == null ? null : Number(row.cleared_at),
    clearedBy: row.cleared_by == null ? null : Number(row.cleared_by),
  };
}

/**
 * @param {object} row
 */
function mapStateRow(row) {
  return {
    chatId: Number(row.chat_id),
    userId: Number(row.user_id),
    activeCount: Number(row.active_count),
    totalCount: Number(row.total_count),
    punishStatus: /** @type {PunishStatus} */ (String(row.punish_status)),
    punishOwner: row.punish_owner == null ? null : String(row.punish_owner),
    punishClaimedAt: row.punish_claimed_at == null ? null : Number(row.punish_claimed_at),
    lastPunishError: row.last_punish_error == null ? null : String(row.last_punish_error),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * @param {SdkDb} db
 * @param {number} chatId
 * @returns {Promise<WarnRule>}
 */
async function loadChatRule(db, chatId) {
  const row = await db.get(`SELECT * FROM gb_warn_rules WHERE chat_id = :chat_id`, {
    ":chat_id": chatId,
  });
  if (!row) {
    return {
      chatId,
      threshold: DEFAULT_WARN_RULE.threshold,
      mode: DEFAULT_WARN_RULE.mode,
      durationSec: DEFAULT_WARN_RULE.durationSec,
      resetOnPunish: DEFAULT_WARN_RULE.resetOnPunish,
      updatedAt: 0,
      isDefault: true,
    };
  }
  return mapRuleRow(row);
}

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.chatId
 * @param {number} options.actorId
 * @returns {Promise<{ ok: true, status?: string } | { ok: false, reason: string, error_code?: number, description?: string }>}
 */
async function requireActorAdmin({ apiInjected, chatId, actorId }) {
  const access = await checkAdminAccess({
    apiInjected,
    chatId,
    userId: actorId,
    required: ["can_restrict_members"],
  });
  if (!access.allowed) {
    return {
      ok: false,
      reason: access.reason || "actor_not_admin",
      ...(access.error_code === undefined ? {} : { error_code: access.error_code }),
      ...(access.description === undefined ? {} : { description: access.description }),
    };
  }
  return { ok: true, status: access.status };
}

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.chatId
 * @param {number} options.targetUserId
 * @returns {Promise<{ ok: true, status?: string } | { ok: false, reason: string, targetStatus?: string, error_code?: number, description?: string }>}
 */
async function requireNonAdminTarget({ apiInjected, chatId, targetUserId }) {
  const target = await checkAdminAccess({
    apiInjected,
    chatId,
    userId: targetUserId,
    required: [],
  });
  if (target.allowed) {
    return {
      ok: false,
      reason: "target_is_admin",
      targetStatus: target.status,
    };
  }
  if (target.reason !== "not_admin") {
    return {
      ok: false,
      reason: target.reason ? `target_${target.reason}` : "target_check_failed",
      ...(target.error_code === undefined ? {} : { error_code: target.error_code }),
      ...(target.description === undefined ? {} : { description: target.description }),
    };
  }
  return { ok: true, status: target.status };
}

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {WarnPunishMode} options.mode
 * @param {number | null} options.durationSec
 * @param {number} options.now
 */
async function executePunishment({ apiInjected, chatId, userId, mode, durationSec, now }) {
  const untilDate = durationSec != null ? Math.floor(now / 1000) + durationSec : undefined;
  if (mode === "mute") {
    await apiInjected("restrictChatMember", {
      chat_id: chatId,
      user_id: userId,
      permissions: MUTE_PERMISSIONS,
      ...(untilDate === undefined ? {} : { until_date: untilDate }),
    });
    return { unbanWarning: null };
  }
  if (mode === "ban") {
    await apiInjected("banChatMember", {
      chat_id: chatId,
      user_id: userId,
      ...(untilDate === undefined ? {} : { until_date: untilDate }),
    });
    return { unbanWarning: null };
  }
  // mode === 'kick': banChatMember removes the user; unbanChatMember lifts the ban.
  await apiInjected("banChatMember", {
    chat_id: chatId,
    user_id: userId,
  });
  try {
    await apiInjected("unbanChatMember", {
      chat_id: chatId,
      user_id: userId,
      only_if_banned: true,
    });
    return { unbanWarning: null };
  } catch (err) {
    return { unbanWarning: readBotApiError(err, "unban_failed") };
  }
}

/**
 * Read the effective warn rule for a chat.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number | string} options.chatId
 * @returns {Promise<WarnRule>}
 */
export async function getWarnRule(options) {
  const { db, chatId: rawChatId } = options || {};
  assertDb(db);
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    throw new Error("valid chatId is required");
  }
  return loadChatRule(db, chatId);
}

/**
 * Configure a chat's warn-ladder threshold and punishment mode (admin-gated).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.actorId
 * @param {number} [options.threshold=3]
 * @param {WarnPunishMode} [options.mode='mute']
 * @param {number | null} [options.durationSec=null]
 * @param {boolean} [options.resetOnPunish=true]
 * @param {number} [options.now]
 * @param {number} [options.journalMaxRows]
 * @returns {Promise<{ ok: boolean, rule?: WarnRule, reason?: string, error_code?: number, description?: string }>}
 */
export async function setWarnRule(options) {
  const {
    db,
    apiInjected,
    chatId: rawChatId,
    actorId: rawActorId,
    threshold = DEFAULT_WARN_RULE.threshold,
    mode = DEFAULT_WARN_RULE.mode,
    durationSec = DEFAULT_WARN_RULE.durationSec,
    resetOnPunish = DEFAULT_WARN_RULE.resetOnPunish,
    now: rawNow,
    journalMaxRows,
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    return { ok: false, reason: "missing_chat_id" };
  }
  const actorId = normalizeUserId(rawActorId);
  if (actorId == null) {
    return { ok: false, reason: "invalid_actor_id" };
  }
  const now = normalizeNow(rawNow);
  const normalizedDuration = durationSec === undefined ? null : durationSec;
  validateRuleInput({ threshold, mode, durationSec: normalizedDuration, resetOnPunish });

  const actorCheck = await requireActorAdmin({ apiInjected, chatId, actorId });
  if (!actorCheck.ok) {
    return actorCheck;
  }

  const saved = await db.run(
    `INSERT INTO gb_warn_rules (chat_id, threshold, mode, duration_sec, reset_on_punish, updated_at)
     VALUES (:chat_id, :threshold, :mode, :duration_sec, :reset_on_punish, :updated_at)
     ON CONFLICT(chat_id) DO UPDATE SET
       threshold = excluded.threshold,
       mode = excluded.mode,
       duration_sec = excluded.duration_sec,
       reset_on_punish = excluded.reset_on_punish,
       updated_at = excluded.updated_at
     RETURNING *`,
    {
      ":chat_id": chatId,
      ":threshold": threshold,
      ":mode": mode,
      ":duration_sec": normalizedDuration,
      ":reset_on_punish": resetOnPunish ? 1 : 0,
      ":updated_at": now,
    },
  );

  const rule = mapRuleRow(saved.rows[0]);
  await appendOperation({
    db,
    actorId,
    action: "warn.rule_set",
    payload: {
      chatId,
      threshold: rule.threshold,
      mode: rule.mode,
      durationSec: rule.durationSec,
      resetOnPunish: rule.resetOnPunish,
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  return { ok: true, rule };
}

/**
 * Issue a warning strike to a non-admin chat member.
 *
 * - Non-admins (or admins lacking `can_restrict_members`) are denied fail-closed.
 * - Chat admins (creator / administrator) cannot be warned; target API failures fail closed.
 * - Concurrent warnings that cross the threshold execute Bot API punishment at most once.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.actorId
 * @param {number} options.targetUserId
 * @param {string} [options.reason]
 * @param {string | null} [options.eventId]
 * @param {number} [options.now]
 * @param {number} [options.journalMaxRows]
 */
export async function warnUser(options) {
  const {
    db,
    apiInjected,
    chatId: rawChatId,
    actorId: rawActorId,
    targetUserId: rawTargetId,
    reason: rawReason,
    eventId: rawEventId,
    now: rawNow,
    journalMaxRows,
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, warned: false, punished: false, reason: "missing_api" };
  }
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    return { ok: false, warned: false, punished: false, reason: "missing_chat_id" };
  }
  const actorId = normalizeUserId(rawActorId);
  if (actorId == null) {
    return { ok: false, warned: false, punished: false, reason: "invalid_actor_id" };
  }
  const targetUserId = normalizeUserId(rawTargetId);
  if (targetUserId == null) {
    return { ok: false, warned: false, punished: false, reason: "invalid_target_user_id" };
  }
  if (actorId === targetUserId) {
    return { ok: false, warned: false, punished: false, reason: "cannot_warn_self" };
  }

  let eventId = null;
  if (rawEventId !== undefined && rawEventId !== null) {
    if (typeof rawEventId !== "string" || rawEventId.trim().length === 0 || rawEventId.length > 128) {
      return { ok: false, warned: false, punished: false, reason: "invalid_event_id" };
    }
    eventId = rawEventId;
  }

  const now = normalizeNow(rawNow);
  const reason = normalizeReason(rawReason, "Warned by admin");

  const actorCheck = await requireActorAdmin({ apiInjected, chatId, actorId });
  if (!actorCheck.ok) {
    return { ...actorCheck, warned: false, punished: false };
  }

  const targetCheck = await requireNonAdminTarget({ apiInjected, chatId, targetUserId });
  if (!targetCheck.ok) {
    return { ...targetCheck, warned: false, punished: false };
  }

  const rule = await loadChatRule(db, chatId);

  const inserted = await db.run(
    `INSERT INTO gb_warn_strikes (
       chat_id, user_id, actor_id, reason, event_id, status, created_at, cleared_at, cleared_by
     ) VALUES (
       :chat_id, :user_id, :actor_id, :reason, :event_id, 'active', :now, NULL, NULL
     )
     ON CONFLICT(event_id) DO NOTHING
     RETURNING *`,
    {
      ":chat_id": chatId,
      ":user_id": targetUserId,
      ":actor_id": actorId,
      ":reason": reason,
      ":event_id": eventId,
      ":now": now,
    },
  );

  if (inserted.rows.length === 0) {
    const existingStrikeRow = eventId
      ? await db.get(`SELECT * FROM gb_warn_strikes WHERE event_id = :event_id`, {
          ":event_id": eventId,
        })
      : null;
    const stateRow = await db.get(
      `SELECT * FROM gb_warn_states WHERE chat_id = :chat_id AND user_id = :user_id`,
      { ":chat_id": chatId, ":user_id": targetUserId },
    );
    const state = stateRow ? mapStateRow(stateRow) : null;
    return {
      ok: true,
      warned: false,
      replayed: true,
      punished: false,
      activeCount: state ? state.activeCount : 0,
      totalCount: state ? state.totalCount : 0,
      threshold: rule.threshold,
      punishStatus: state ? state.punishStatus : "none",
      strike: existingStrikeRow ? mapStrikeRow(existingStrikeRow) : null,
    };
  }

  const strike = mapStrikeRow(inserted.rows[0]);
  const owner = mintClaimOwner(now);

  const stateRes = await db.run(
    `INSERT INTO gb_warn_states (
       chat_id, user_id, active_count, total_count,
       punish_status, punish_owner, punish_claimed_at, last_punish_error, updated_at
     ) VALUES (
       :chat_id, :user_id, 1, 1,
       CASE WHEN 1 >= :threshold THEN 'claimed' ELSE 'none' END,
       CASE WHEN 1 >= :threshold THEN :owner ELSE NULL END,
       CASE WHEN 1 >= :threshold THEN :now ELSE NULL END,
       NULL,
       :now
     )
     ON CONFLICT(chat_id, user_id) DO UPDATE SET
       active_count = gb_warn_states.active_count + 1,
       total_count = gb_warn_states.total_count + 1,
       punish_status = CASE
         WHEN gb_warn_states.punish_status = 'none'
           AND (gb_warn_states.active_count + 1) >= :threshold
         THEN 'claimed'
         ELSE gb_warn_states.punish_status
       END,
       punish_owner = CASE
         WHEN gb_warn_states.punish_status = 'none'
           AND (gb_warn_states.active_count + 1) >= :threshold
         THEN :owner
         ELSE gb_warn_states.punish_owner
       END,
       punish_claimed_at = CASE
         WHEN gb_warn_states.punish_status = 'none'
           AND (gb_warn_states.active_count + 1) >= :threshold
         THEN :now
         ELSE gb_warn_states.punish_claimed_at
       END,
       updated_at = :now
     RETURNING *`,
    {
      ":chat_id": chatId,
      ":user_id": targetUserId,
      ":threshold": rule.threshold,
      ":owner": owner,
      ":now": now,
    },
  );

  let state = mapStateRow(stateRes.rows[0]);
  const thresholdReached = state.activeCount >= rule.threshold;
  const claimedPunishment = state.punishStatus === "claimed" && state.punishOwner === owner;

  await appendOperation({
    db,
    actorId,
    action: "warn.strike",
    payload: {
      chatId,
      targetUserId,
      strikeId: strike.id,
      activeCount: state.activeCount,
      threshold: rule.threshold,
      reason,
      ...(eventId ? { eventId } : {}),
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  if (!claimedPunishment) {
    return {
      ok: true,
      warned: true,
      replayed: false,
      punished: false,
      thresholdReached,
      punishmentInProgress: state.punishStatus === "claimed",
      punishStatus: state.punishStatus,
      activeCount: state.activeCount,
      totalCount: state.totalCount,
      threshold: rule.threshold,
      strike,
    };
  }

  let punishOutcome;
  try {
    punishOutcome = await executePunishment({
      apiInjected,
      chatId,
      userId: targetUserId,
      mode: rule.mode,
      durationSec: rule.durationSec,
      now,
    });
  } catch (error) {
    const parsed = readBotApiError(error, "punish_failed");
    const isKnown4xx =
      typeof parsed.error_code === "number" && parsed.error_code >= 400 && parsed.error_code < 500;
    const failedStatus = /** @type {PunishStatus} */ (isKnown4xx ? "failed" : "outcome_unknown");
    const errText = parsed.description.slice(0, 300);

    const failedStateRes = await db.run(
      `UPDATE gb_warn_states
       SET punish_status = :punish_status,
           punish_owner = NULL,
           punish_claimed_at = NULL,
           last_punish_error = :last_punish_error,
           updated_at = :now
       WHERE chat_id = :chat_id
         AND user_id = :user_id
         AND punish_status = 'claimed'
         AND punish_owner = :owner
       RETURNING *`,
      {
        ":punish_status": failedStatus,
        ":last_punish_error": errText,
        ":now": now,
        ":chat_id": chatId,
        ":user_id": targetUserId,
        ":owner": owner,
      },
    );
    if (failedStateRes.rows[0]) {
      state = mapStateRow(failedStateRes.rows[0]);
    }

    await appendOperation({
      db,
      actorId,
      action: "warn.punish_failed",
      payload: {
        chatId,
        targetUserId,
        mode: rule.mode,
        durationSec: rule.durationSec,
        status: failedStatus,
        errorCode: parsed.error_code ?? null,
        description: errText,
      },
      now,
      ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
    });

    return {
      ok: false,
      warned: true,
      replayed: false,
      punished: false,
      thresholdReached: true,
      punishStatus: state.punishStatus,
      action: rule.mode,
      durationSec: rule.durationSec,
      activeCount: state.activeCount,
      totalCount: state.totalCount,
      threshold: rule.threshold,
      strike,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }

  if (rule.resetOnPunish) {
    await db.run(
      `UPDATE gb_warn_strikes
       SET status = 'consumed', cleared_at = :now, cleared_by = :actor_id
       WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'`,
      {
        ":now": now,
        ":actor_id": actorId,
        ":chat_id": chatId,
        ":user_id": targetUserId,
      },
    );
    const resetRes = await db.run(
      `UPDATE gb_warn_states
       SET active_count = (
             SELECT COUNT(*) FROM gb_warn_strikes
             WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
           ),
           punish_status = 'none',
           punish_owner = NULL,
           punish_claimed_at = NULL,
           last_punish_error = NULL,
           updated_at = :now
       WHERE chat_id = :chat_id
         AND user_id = :user_id
         AND punish_status = 'claimed'
         AND punish_owner = :owner
       RETURNING *`,
      {
        ":now": now,
        ":chat_id": chatId,
        ":user_id": targetUserId,
        ":owner": owner,
      },
    );
    if (resetRes.rows[0]) {
      state = mapStateRow(resetRes.rows[0]);
    }
  } else {
    const doneRes = await db.run(
      `UPDATE gb_warn_states
       SET punish_status = 'punished',
           punish_owner = NULL,
           punish_claimed_at = NULL,
           last_punish_error = NULL,
           updated_at = :now
       WHERE chat_id = :chat_id
         AND user_id = :user_id
         AND punish_status = 'claimed'
         AND punish_owner = :owner
       RETURNING *`,
      {
        ":now": now,
        ":chat_id": chatId,
        ":user_id": targetUserId,
        ":owner": owner,
      },
    );
    if (doneRes.rows[0]) {
      state = mapStateRow(doneRes.rows[0]);
    }
  }

  await appendOperation({
    db,
    actorId,
    action: "warn.punish",
    payload: {
      chatId,
      targetUserId,
      mode: rule.mode,
      durationSec: rule.durationSec,
      resetOnPunish: rule.resetOnPunish,
      threshold: rule.threshold,
      ...(punishOutcome.unbanWarning ? { unbanWarning: punishOutcome.unbanWarning } : {}),
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  return {
    ok: true,
    warned: true,
    replayed: false,
    punished: true,
    thresholdReached: true,
    punishStatus: state.punishStatus,
    action: rule.mode,
    durationSec: rule.durationSec,
    activeCount: state.activeCount,
    totalCount: state.totalCount,
    threshold: rule.threshold,
    strike,
    ...(punishOutcome.unbanWarning ? { unbanWarning: punishOutcome.unbanWarning } : {}),
  };
}

/**
 * Remove (pardon) the most recent active warning strike for a user (admin-gated).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.actorId
 * @param {number} options.targetUserId
 * @param {string} [options.reason]
 * @param {number} [options.now]
 * @param {number} [options.journalMaxRows]
 */
export async function pardonLastWarn(options) {
  const {
    db,
    apiInjected,
    chatId: rawChatId,
    actorId: rawActorId,
    targetUserId: rawTargetId,
    reason: rawReason,
    now: rawNow,
    journalMaxRows,
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, pardoned: false, reason: "missing_api" };
  }
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    return { ok: false, pardoned: false, reason: "missing_chat_id" };
  }
  const actorId = normalizeUserId(rawActorId);
  if (actorId == null) {
    return { ok: false, pardoned: false, reason: "invalid_actor_id" };
  }
  const targetUserId = normalizeUserId(rawTargetId);
  if (targetUserId == null) {
    return { ok: false, pardoned: false, reason: "invalid_target_user_id" };
  }
  const now = normalizeNow(rawNow);
  const reason = normalizeReason(rawReason, "Pardoned by admin");

  const actorCheck = await requireActorAdmin({ apiInjected, chatId, actorId });
  if (!actorCheck.ok) {
    return { ...actorCheck, pardoned: false };
  }

  const rule = await loadChatRule(db, chatId);

  const pardonedRes = await db.run(
    `UPDATE gb_warn_strikes
     SET status = 'pardoned', cleared_at = :now, cleared_by = :actor_id
     WHERE id = (
       SELECT id FROM gb_warn_strikes
       WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
       ORDER BY id DESC LIMIT 1
     )
     AND status = 'active'
     RETURNING *`,
    {
      ":now": now,
      ":actor_id": actorId,
      ":chat_id": chatId,
      ":user_id": targetUserId,
    },
  );

  if (pardonedRes.rows.length === 0) {
    const stateRow = await db.get(
      `SELECT * FROM gb_warn_states WHERE chat_id = :chat_id AND user_id = :user_id`,
      { ":chat_id": chatId, ":user_id": targetUserId },
    );
    return {
      ok: true,
      pardoned: false,
      activeCount: stateRow ? Number(stateRow.active_count) : 0,
      threshold: rule.threshold,
      reason: "no_active_warns",
    };
  }

  const pardonedStrike = mapStrikeRow(pardonedRes.rows[0]);
  const stateRes = await db.run(
    `UPDATE gb_warn_states
     SET active_count = (
           SELECT COUNT(*) FROM gb_warn_strikes
           WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
         ),
         punish_status = CASE
           WHEN punish_status IN ('punished', 'failed')
             AND (
               SELECT COUNT(*) FROM gb_warn_strikes
               WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
             ) < :threshold
           THEN 'none'
           ELSE punish_status
         END,
         updated_at = :now
     WHERE chat_id = :chat_id AND user_id = :user_id
     RETURNING *`,
    {
      ":chat_id": chatId,
      ":user_id": targetUserId,
      ":threshold": rule.threshold,
      ":now": now,
    },
  );

  const state = stateRes.rows[0] ? mapStateRow(stateRes.rows[0]) : null;
  await appendOperation({
    db,
    actorId,
    action: "warn.pardon",
    payload: {
      chatId,
      targetUserId,
      strikeId: pardonedStrike.id,
      activeCount: state ? state.activeCount : 0,
      reason,
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  return {
    ok: true,
    pardoned: true,
    strike: pardonedStrike,
    activeCount: state ? state.activeCount : 0,
    threshold: rule.threshold,
    punishStatus: state ? state.punishStatus : "none",
  };
}

/**
 * Reset all active warnings and punishment state for a user in a chat (admin-gated).
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.actorId
 * @param {number} options.targetUserId
 * @param {string} [options.reason]
 * @param {number} [options.now]
 * @param {number} [options.journalMaxRows]
 */
export async function resetWarns(options) {
  const {
    db,
    apiInjected,
    chatId: rawChatId,
    actorId: rawActorId,
    targetUserId: rawTargetId,
    reason: rawReason,
    now: rawNow,
    journalMaxRows,
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, reset: false, reason: "missing_api" };
  }
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    return { ok: false, reset: false, reason: "missing_chat_id" };
  }
  const actorId = normalizeUserId(rawActorId);
  if (actorId == null) {
    return { ok: false, reset: false, reason: "invalid_actor_id" };
  }
  const targetUserId = normalizeUserId(rawTargetId);
  if (targetUserId == null) {
    return { ok: false, reset: false, reason: "invalid_target_user_id" };
  }
  const now = normalizeNow(rawNow);
  const reason = normalizeReason(rawReason, "Reset by admin");

  const actorCheck = await requireActorAdmin({ apiInjected, chatId, actorId });
  if (!actorCheck.ok) {
    return { ...actorCheck, reset: false };
  }

  const cleared = await db.run(
    `UPDATE gb_warn_strikes
     SET status = 'pardoned', cleared_at = :now, cleared_by = :actor_id
     WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'`,
    {
      ":now": now,
      ":actor_id": actorId,
      ":chat_id": chatId,
      ":user_id": targetUserId,
    },
  );

  await db.run(
    `UPDATE gb_warn_states
     SET active_count = (
           SELECT COUNT(*) FROM gb_warn_strikes
           WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
         ),
         punish_status = 'none',
         punish_owner = NULL,
         punish_claimed_at = NULL,
         last_punish_error = NULL,
         updated_at = :now
     WHERE chat_id = :chat_id AND user_id = :user_id`,
    {
      ":now": now,
      ":chat_id": chatId,
      ":user_id": targetUserId,
    },
  );

  await appendOperation({
    db,
    actorId,
    action: "warn.reset",
    payload: {
      chatId,
      targetUserId,
      clearedCount: cleared.rowsAffected,
      reason,
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  return {
    ok: true,
    reset: true,
    clearedCount: cleared.rowsAffected,
    activeCount: 0,
  };
}

/**
 * Reconcile a held punishment state (`outcome_unknown`, `failed`, or stuck `claimed`)
 * without making any Bot API punishment calls.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number | string} options.chatId
 * @param {number} options.actorId
 * @param {number} options.targetUserId
 * @param {'punished' | 'not_punished'} options.resolution
 * @param {string} [options.reason]
 * @param {number} [options.now]
 * @param {number} [options.journalMaxRows]
 */
export async function reconcilePunishment(options) {
  const {
    db,
    apiInjected,
    chatId: rawChatId,
    actorId: rawActorId,
    targetUserId: rawTargetId,
    resolution,
    reason: rawReason,
    now: rawNow,
    journalMaxRows,
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    return { ok: false, reason: "missing_chat_id" };
  }
  const actorId = normalizeUserId(rawActorId);
  if (actorId == null) {
    return { ok: false, reason: "invalid_actor_id" };
  }
  const targetUserId = normalizeUserId(rawTargetId);
  if (targetUserId == null) {
    return { ok: false, reason: "invalid_target_user_id" };
  }
  if (resolution !== "punished" && resolution !== "not_punished") {
    return { ok: false, reason: "invalid_resolution" };
  }
  const now = normalizeNow(rawNow);
  const reason = normalizeReason(rawReason, `Reconciled as ${resolution}`);

  const actorCheck = await requireActorAdmin({ apiInjected, chatId, actorId });
  if (!actorCheck.ok) {
    return actorCheck;
  }

  const existingRow = await db.get(
    `SELECT * FROM gb_warn_states WHERE chat_id = :chat_id AND user_id = :user_id`,
    { ":chat_id": chatId, ":user_id": targetUserId },
  );
  if (!existingRow) {
    return { ok: false, reason: "state_not_found" };
  }
  const existing = mapStateRow(existingRow);
  if (existing.punishStatus === "none") {
    return { ok: false, reason: "nothing_to_reconcile", state: existing };
  }

  const rule = await loadChatRule(db, chatId);
  let nextState;

  if (resolution === "punished") {
    if (rule.resetOnPunish) {
      await db.run(
        `UPDATE gb_warn_strikes
         SET status = 'consumed', cleared_at = :now, cleared_by = :actor_id
         WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'`,
        { ":now": now, ":actor_id": actorId, ":chat_id": chatId, ":user_id": targetUserId },
      );
      const updated = await db.run(
        `UPDATE gb_warn_states
         SET active_count = (
               SELECT COUNT(*) FROM gb_warn_strikes
               WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
             ),
             punish_status = 'none',
             punish_owner = NULL,
             punish_claimed_at = NULL,
             last_punish_error = NULL,
             updated_at = :now
         WHERE chat_id = :chat_id AND user_id = :user_id
         RETURNING *`,
        { ":now": now, ":chat_id": chatId, ":user_id": targetUserId },
      );
      nextState = mapStateRow(updated.rows[0]);
    } else {
      const updated = await db.run(
        `UPDATE gb_warn_states
         SET punish_status = 'punished',
             punish_owner = NULL,
             punish_claimed_at = NULL,
             last_punish_error = NULL,
             updated_at = :now
         WHERE chat_id = :chat_id AND user_id = :user_id
         RETURNING *`,
        { ":now": now, ":chat_id": chatId, ":user_id": targetUserId },
      );
      nextState = mapStateRow(updated.rows[0]);
    }
  } else {
    const updated = await db.run(
      `UPDATE gb_warn_states
       SET punish_status = 'none',
           punish_owner = NULL,
           punish_claimed_at = NULL,
           last_punish_error = NULL,
           updated_at = :now
       WHERE chat_id = :chat_id AND user_id = :user_id
       RETURNING *`,
      { ":now": now, ":chat_id": chatId, ":user_id": targetUserId },
    );
    nextState = mapStateRow(updated.rows[0]);
  }

  await appendOperation({
    db,
    actorId,
    action: "warn.reconcile",
    payload: {
      chatId,
      targetUserId,
      previousStatus: existing.punishStatus,
      resolution,
      reason,
    },
    now,
    ...(journalMaxRows == null ? {} : { maxRows: journalMaxRows }),
  });

  return { ok: true, resolution, state: nextState };
}

/**
 * Inspect a user's warning state and strikes in a chat.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number | string} options.chatId
 * @param {number} options.userId
 * @param {boolean} [options.includeCleared=false]
 * @param {number} [options.limit=50]
 */
export async function getWarns(options) {
  const { db, chatId: rawChatId, userId: rawUserId, includeCleared = false, limit = 50 } = options || {};
  assertDb(db);
  const chatId = normalizeChatId(rawChatId);
  if (chatId == null) {
    throw new Error("valid chatId is required");
  }
  const userId = normalizeUserId(rawUserId);
  if (userId == null) {
    throw new Error("valid userId is required");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error("limit must be an integer 1..500");
  }

  const rule = await loadChatRule(db, chatId);
  const stateRow = await db.get(
    `SELECT * FROM gb_warn_states WHERE chat_id = :chat_id AND user_id = :user_id`,
    { ":chat_id": chatId, ":user_id": userId },
  );
  const state = stateRow ? mapStateRow(stateRow) : null;

  const strikeRows = includeCleared
    ? await db.all(
        `SELECT * FROM gb_warn_strikes
         WHERE chat_id = :chat_id AND user_id = :user_id
         ORDER BY id DESC LIMIT :limit`,
        { ":chat_id": chatId, ":user_id": userId, ":limit": limit },
      )
    : await db.all(
        `SELECT * FROM gb_warn_strikes
         WHERE chat_id = :chat_id AND user_id = :user_id AND status = 'active'
         ORDER BY id DESC LIMIT :limit`,
        { ":chat_id": chatId, ":user_id": userId, ":limit": limit },
      );

  return {
    chatId,
    userId,
    activeCount: state ? state.activeCount : 0,
    totalCount: state ? state.totalCount : 0,
    threshold: rule.threshold,
    mode: rule.mode,
    durationSec: rule.durationSec,
    punishStatus: state ? state.punishStatus : /** @type {PunishStatus} */ ("none"),
    lastPunishError: state ? state.lastPunishError : null,
    strikes: strikeRows.map(mapStrikeRow),
  };
}
