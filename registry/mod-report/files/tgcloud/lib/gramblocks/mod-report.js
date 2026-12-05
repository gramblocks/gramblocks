/**
 * User reports routed to authorized staff chats or admins.
 *
 * Validates reporter identity from the Telegram update, stores a report record
 * via an injected store, and notifies staff using HTML-safe formatting.
 * Does not ban or delete — staff act separately after review.
 */

import { checkAdminAccess } from "./admin-acl.js";
import { bold, code, escapeHtml, htmlMessage, joinHtml, mention } from "./html-format.js";
import { encodeCallbackData } from "./callback-router.js";

/**
 * @typedef {object} ReportRecord
 * @property {string} id
 * @property {number} chatId
 * @property {number} reporterId
 * @property {number} [targetUserId]
 * @property {number} [targetMessageId]
 * @property {string} reason
 * @property {number} createdAt
 * @property {'open' | 'closed'} status
 */

/**
 * @typedef {object} ReportStore
 * @property {(report: Omit<ReportRecord, 'status'> & { status?: ReportRecord['status'] }) => Promise<ReportRecord> | ReportRecord} create
 * @property {(id: string) => Promise<ReportRecord | null> | ReportRecord | null} get
 * @property {(id: string, status: ReportRecord['status']) => Promise<ReportRecord | null> | ReportRecord | null} setStatus
 */

/**
 * @returns {ReportStore}
 */
export function createMemoryReportStore() {
  /** @type {Map<string, ReportRecord>} */
  const reports = new Map();
  let seq = 1;
  return {
    create(report) {
      const id = report.id || `r${seq++}`;
      const record = {
        id,
        chatId: report.chatId,
        reporterId: report.reporterId,
        targetUserId: report.targetUserId,
        targetMessageId: report.targetMessageId,
        reason: report.reason,
        createdAt: report.createdAt || Date.now(),
        status: report.status || "open",
      };
      reports.set(id, record);
      return record;
    },
    get(id) {
      return reports.get(id) || null;
    },
    setStatus(id, status) {
      const current = reports.get(id);
      if (!current) return null;
      const next = { ...current, status };
      reports.set(id, next);
      return next;
    },
  };
}

/**
 * Build a report from a message context (reply recommended).
 * @param {object} options
 * @param {object} options.message Reporter's command message
 * @param {string} [options.reason]
 * @returns {{ ok: true, draft: Omit<ReportRecord, 'id' | 'status' | 'createdAt'> } | { ok: false, reason: string }}
 */
export function draftReportFromMessage(options) {
  const { message, reason = "" } = options || {};
  if (!message?.from || typeof message.from.id !== "number") {
    return { ok: false, reason: "missing_reporter" };
  }
  if (!message.chat || typeof message.chat.id !== "number") {
    return { ok: false, reason: "missing_chat" };
  }

  const reply = message.reply_to_message;
  const cleaned = String(reason || "").trim().slice(0, 500);
  if (!cleaned && !reply) {
    return { ok: false, reason: "reason_or_reply_required" };
  }

  return {
    ok: true,
    draft: {
      chatId: message.chat.id,
      reporterId: message.from.id,
      targetUserId: reply?.from?.id,
      targetMessageId: reply?.message_id,
      reason: cleaned || "(reply report)",
    },
  };
}

/**
 * Notify staff about a report. staffChatId is required — never inferred from clients.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {ReportStore} options.store
 * @param {Omit<ReportRecord, 'id' | 'status' | 'createdAt'> & { id?: string, createdAt?: number }} options.draft
 * @param {number | string} options.staffChatId
 * @param {number[]} [options.staffUserIds] If set, each recipient must pass admin-acl in staffChatId
 * @returns {Promise<{ ok: boolean, report?: ReportRecord, reason?: string }>}
 */
export async function submitReport(options) {
  const {
    apiInjected,
    store,
    draft,
    staffChatId,
    staffUserIds,
  } = options || {};

  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  if (!store || typeof store.create !== "function") {
    return { ok: false, reason: "missing_store" };
  }
  if (!draft || typeof draft.chatId !== "number" || typeof draft.reporterId !== "number") {
    return { ok: false, reason: "invalid_draft" };
  }
  if (staffChatId == null || staffChatId === "") {
    return { ok: false, reason: "missing_staff_chat" };
  }

  if (Array.isArray(staffUserIds) && staffUserIds.length > 0) {
    for (const staffId of staffUserIds) {
      const access = await checkAdminAccess({
        apiInjected,
        chatId: draft.chatId,
        userId: staffId,
        required: ["can_restrict_members"],
      });
      if (!access.allowed) {
        return { ok: false, reason: `staff_unauthorized_${staffId}` };
      }
    }
  }

  const report = await store.create({
    ...draft,
    createdAt: draft.createdAt || Date.now(),
    status: "open",
  });

  const lines = [
    bold("New report"),
    `${bold("Id")}: ${code(report.id)}`,
    `${bold("Chat")}: ${code(String(report.chatId))}`,
    `${bold("Reporter")}: ${mention(String(report.reporterId), report.reporterId)}`,
  ];
  if (report.targetUserId) {
    lines.push(
      `${bold("Target")}: ${mention(String(report.targetUserId), report.targetUserId)}`,
    );
  }
  if (report.targetMessageId) {
    lines.push(`${bold("Message")}: ${code(String(report.targetMessageId))}`);
  }
  lines.push(`${bold("Reason")}: ${escapeHtml(report.reason)}`);

  const closeData = encodeCallbackData("rpt", `c|${report.id}`);
  try {
    await apiInjected("sendMessage", {
      ...htmlMessage(staffChatId, joinHtml(lines)),
      reply_markup: {
        inline_keyboard: [
          [{ text: "Mark closed", callback_data: closeData }],
        ],
      },
    });
  } catch (error) {
    const err = /** @type {{ description?: string, message?: string }} */ (error || {});
    return {
      ok: false,
      report,
      reason: err.description || err.message || "notify_failed",
    };
  }

  return { ok: true, report };
}

/**
 * Handle staff callback to close a report. Verifies actor via admin-acl in the origin chat.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {ReportStore} options.store
 * @param {object} options.query CallbackQuery
 * @param {string} options.payload Decoded callback payload (`c|<id>`)
 * @param {number} options.originChatId Chat where admin rights are checked
 * @returns {Promise<{ ok: boolean, reason?: string, report?: ReportRecord }>}
 */
export async function handleReportStaffAction(options) {
  const { apiInjected, store, query, payload, originChatId } = options || {};
  if (!query?.from || typeof query.from.id !== "number") {
    return { ok: false, reason: "missing_actor" };
  }
  if (typeof payload !== "string" || !payload.startsWith("c|")) {
    return { ok: false, reason: "invalid_payload" };
  }
  const reportId = payload.slice(2);
  const access = await checkAdminAccess({
    apiInjected,
    chatId: originChatId,
    userId: query.from.id,
    required: ["can_restrict_members"],
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden" };
  }
  const report = await store.setStatus(reportId, "closed");
  if (!report) {
    return { ok: false, reason: "not_found" };
  }
  return { ok: true, report };
}
