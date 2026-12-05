/**
 * User reports routed to authorized staff chats or admins.
 *
 * Validates reporter identity from the Telegram update, stores a report record
 * via an injected store, and notifies staff using HTML-safe formatting.
 * Does not ban or delete — staff act separately after review.
 *
 * Stable `eventId` values dedupe Telegram redeliveries: a replay of a fully
 * notified report returns the existing row without another staff message. If
 * the row exists but `notified` is still 0 (sendMessage may have succeeded
 * while the process died before markNotified), recovery is explicit via
 * notifyReportStaff — never an automatic second attempt from submitReport.
 *
 * Unavoidable partial failure: Bot API accepted sendMessage but markNotified
 * did not persist → a later explicit notifyReportStaff may duplicate the
 * external staff message. Prefer that rare duplicate over silent loss.
 *
 * SQLite ids are minted per insert. A cold isolate must not start again at
 * `r1` and collide with rows already stored. Existing TEXT ids are left as
 * they are; callers can still get() them.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { bold, code, escapeHtml, htmlMessage, joinHtml, mention } from "./html-format.js";
import { encodeCallbackData } from "./callback-router.js";

/**
 * @typedef {object} ReportRecord
 * @property {string} id
 * @property {string | null} [eventId]
 * @property {number} chatId
 * @property {number} staffChatId
 * @property {number} reporterId
 * @property {number} [targetUserId]
 * @property {number} [targetMessageId]
 * @property {string} reason
 * @property {number} createdAt
 * @property {'open' | 'closed'} status
 * @property {boolean} notified
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} ReportStore
 * @property {(report: Omit<ReportRecord, 'status' | 'notified'> & { status?: ReportRecord['status'], notified?: boolean }) => Promise<ReportRecord> | ReportRecord} create
 * @property {(id: string) => Promise<ReportRecord | null> | ReportRecord | null} get
 * @property {(eventId: string) => Promise<ReportRecord | null> | ReportRecord | null} [getByEventId]
 * @property {(id: string, status: ReportRecord['status']) => Promise<ReportRecord | null> | ReportRecord | null} setStatus
 * @property {(id: string) => Promise<ReportRecord | null> | ReportRecord | null} [markNotified]
 * @property {(report: Omit<ReportRecord, 'status' | 'notified'> & { status?: ReportRecord['status'], notified?: boolean }) => Promise<{ report: ReportRecord, created: boolean }> | { report: ReportRecord, created: boolean }} [createOnce]
 */

/**
 * @param {object} row
 * @returns {ReportRecord}
 */
function mapReportRow(row) {
  return {
    id: String(row.id),
    eventId:
      row.event_id == null && row.eventId == null
        ? null
        : String(row.event_id ?? row.eventId),
    chatId: Number(row.chat_id ?? row.chatId),
    staffChatId: Number(row.staff_chat_id ?? row.staffChatId),
    reporterId: Number(row.reporter_id ?? row.reporterId),
    targetUserId:
      row.target_user_id == null && row.targetUserId == null
        ? undefined
        : Number(row.target_user_id ?? row.targetUserId),
    targetMessageId:
      row.target_message_id == null && row.targetMessageId == null
        ? undefined
        : Number(row.target_message_id ?? row.targetMessageId),
    reason: String(row.reason),
    createdAt: Number(row.created_at ?? row.createdAt),
    status: /** @type {'open' | 'closed'} */ (String(row.status)),
    notified: row.notified === true || Number(row.notified) === 1,
  };
}

/**
 * Build a stable event id from a reporter message when the caller has no
 * update_id. Prefer `update:<update_id>` from the outer update when available.
 *
 * @param {object} message
 * @returns {string | null}
 */
export function eventIdFromMessage(message) {
  if (!message?.chat || typeof message.chat.id !== "number") return null;
  if (typeof message.message_id !== "number") return null;
  return `msg:${message.chat.id}:${message.message_id}`;
}

/**
 * @returns {ReportStore}
 */
export function createMemoryReportStore() {
  /** @type {Map<string, ReportRecord>} */
  const reports = new Map();
  /** @type {Map<string, string>} */
  const byEvent = new Map();
  let seq = 1;

  /** @type {ReportStore} */
  const store = {
    create(report) {
      if (report.eventId) {
        const existingId = byEvent.get(report.eventId);
        if (existingId) {
          const existing = reports.get(existingId);
          if (existing) return existing;
        }
      }
      const id = report.id || `r${seq++}`;
      const record = {
        id,
        eventId: report.eventId || null,
        chatId: report.chatId,
        staffChatId: report.staffChatId,
        reporterId: report.reporterId,
        targetUserId: report.targetUserId,
        targetMessageId: report.targetMessageId,
        reason: report.reason,
        createdAt: report.createdAt || Date.now(),
        status: report.status || "open",
        notified: report.notified === true,
      };
      reports.set(id, record);
      if (record.eventId) byEvent.set(record.eventId, id);
      return record;
    },
    createOnce(report) {
      if (report.eventId) {
        const existingId = byEvent.get(report.eventId);
        if (existingId) {
          const existing = reports.get(existingId);
          if (existing) return { report: existing, created: false };
        }
      }
      return { report: store.create(report), created: true };
    },
    get(id) {
      return reports.get(id) || null;
    },
    getByEventId(eventId) {
      const id = byEvent.get(eventId);
      return id ? reports.get(id) || null : null;
    },
    setStatus(id, status) {
      const current = reports.get(id);
      if (!current) return null;
      const next = { ...current, status };
      reports.set(id, next);
      return next;
    },
    markNotified(id) {
      const current = reports.get(id);
      if (!current) return null;
      const next = { ...current, notified: true };
      reports.set(id, next);
      return next;
    },
  };
  return store;
}

/**
 * Telegram Serverless-shaped SQLite adapter (db.run / db.get / db.all).
 * @param {SdkDb} db
 * @returns {ReportStore}
 */
export function createSqliteReportStore(db) {
  assertDb(db);

  /** @type {ReportStore} */
  const store = {
    async create(report) {
      const once = await store.createOnce(report);
      return once.report;
    },
    async createOnce(report) {
      const explicitId = typeof report.id === "string" && report.id.length > 0 ? report.id : null;
      const attempts = explicitId ? 1 : 4;
      let lastError;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const id = explicitId || durableId("r");
        try {
          return await insertReportOnce(db, report, id);
        } catch (error) {
          lastError = error;
          if (explicitId || !isRowIdConflict(error, "gb_mod_reports")) throw error;
        }
      }
      throw lastError;
    },
    async get(id) {
      const row = await db.get(`SELECT * FROM gb_mod_reports WHERE id = :id`, {
        ":id": id,
      });
      return row ? mapReportRow(row) : null;
    },
    async getByEventId(eventId) {
      const row = await db.get(
        `SELECT * FROM gb_mod_reports WHERE event_id = :event_id`,
        { ":event_id": eventId },
      );
      return row ? mapReportRow(row) : null;
    },
    async setStatus(id, status) {
      const updated = await db.run(
        `UPDATE gb_mod_reports SET status = :status WHERE id = :id RETURNING *`,
        { ":status": status, ":id": id },
      );
      return updated.rows[0] ? mapReportRow(updated.rows[0]) : null;
    },
    async markNotified(id) {
      const updated = await db.run(
        `UPDATE gb_mod_reports SET notified = 1 WHERE id = :id RETURNING *`,
        { ":id": id },
      );
      return updated.rows[0] ? mapReportRow(updated.rows[0]) : null;
    },
  };
  return store;
}

/**
 * Build a report from a message context (reply recommended).
 * @param {object} options
 * @param {object} options.message Reporter's command message
 * @param {string} [options.reason]
 * @param {string} [options.eventId]
 * @returns {{ ok: true, draft: Omit<ReportRecord, 'id' | 'status' | 'createdAt' | 'notified' | 'staffChatId'> & { eventId?: string | null } } | { ok: false, reason: string }}
 */
export function draftReportFromMessage(options) {
  const { message, reason = "", eventId } = options || {};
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

  const resolvedEventId =
    typeof eventId === "string" && eventId.length > 0
      ? eventId.slice(0, 128)
      : eventIdFromMessage(message);

  return {
    ok: true,
    draft: {
      chatId: message.chat.id,
      reporterId: message.from.id,
      targetUserId: reply?.from?.id,
      targetMessageId: reply?.message_id,
      reason: cleaned || "(reply report)",
      eventId: resolvedEventId,
    },
  };
}

/**
 * @param {ReportRecord} report
 */
function staffNotifyPayload(report, staffChatId) {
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
  return {
    ...htmlMessage(staffChatId, joinHtml(lines)),
    reply_markup: {
      inline_keyboard: [[{ text: "Mark closed", callback_data: closeData }]],
    },
  };
}

/**
 * Notify staff about a report. staffChatId is required — never inferred from clients.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {ReportStore} options.store
 * @param {Omit<ReportRecord, 'id' | 'status' | 'createdAt' | 'notified' | 'staffChatId'> & { id?: string, createdAt?: number, eventId?: string | null }} options.draft
 * @param {number | string} options.staffChatId
 * @param {number[]} [options.staffUserIds] If set, each recipient must pass admin-acl in the origin chat
 * @returns {Promise<{ ok: boolean, report?: ReportRecord, reason?: string, replayed?: boolean, created?: boolean }>}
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
  const staffId = Number(staffChatId);
  if (!Number.isFinite(staffId)) {
    return { ok: false, reason: "missing_staff_chat" };
  }

  if (Array.isArray(staffUserIds) && staffUserIds.length > 0) {
    for (const staffUserId of staffUserIds) {
      const access = await checkAdminAccess({
        apiInjected,
        chatId: draft.chatId,
        userId: staffUserId,
        required: ["can_restrict_members"],
      });
      if (!access.allowed) {
        return { ok: false, reason: `staff_unauthorized_${staffUserId}` };
      }
    }
  }

  const payload = {
    ...draft,
    staffChatId: staffId,
    createdAt: draft.createdAt || Date.now(),
    status: /** @type {'open'} */ ("open"),
    notified: false,
  };

  let report;
  let created = true;
  if (typeof store.createOnce === "function") {
    const once = await store.createOnce(payload);
    report = once.report;
    created = once.created;
  } else {
    report = await store.create(payload);
    created = true;
  }

  if (!created) {
    if (report.notified) {
      return { ok: true, report, replayed: true, created: false };
    }
    // Incomplete notify — do not auto-retry Bot API side effects.
    return {
      ok: false,
      report,
      created: false,
      reason: "notify_incomplete",
    };
  }

  try {
    await apiInjected("sendMessage", staffNotifyPayload(report, staffId));
  } catch (error) {
    const parsed = readBotApiError(error, "notify_failed");
    return {
      ok: false,
      report,
      created: true,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }

  if (typeof store.markNotified === "function") {
    const marked = await store.markNotified(report.id);
    if (marked) report = marked;
  } else {
    report = { ...report, notified: true };
  }

  return { ok: true, report, created: true, replayed: false };
}

/**
 * Explicit recovery for `notify_incomplete` / `notify_failed`.
 * Callers must understand this may duplicate the staff message if Telegram
 * already accepted the prior sendMessage.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {ReportStore} options.store
 * @param {string} options.reportId
 */
export async function notifyReportStaff(options) {
  const { apiInjected, store, reportId } = options || {};
  if (typeof apiInjected !== "function") return { ok: false, reason: "missing_api" };
  if (!store || typeof store.get !== "function") return { ok: false, reason: "missing_store" };

  const report = await store.get(reportId);
  if (!report) return { ok: false, reason: "not_found" };
  if (report.notified) {
    return { ok: true, report, alreadyNotified: true };
  }

  try {
    await apiInjected("sendMessage", staffNotifyPayload(report, report.staffChatId));
  } catch (error) {
    const parsed = readBotApiError(error, "notify_failed");
    return {
      ok: false,
      report,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }

  let next = report;
  if (typeof store.markNotified === "function") {
    next = (await store.markNotified(report.id)) || { ...report, notified: true };
  } else {
    next = { ...report, notified: true };
  }
  return { ok: true, report: next, alreadyNotified: false };
}

/**
 * Handle staff callback to close a report. Verifies actor via admin-acl in the origin chat.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {ReportStore} options.store
 * @param {object} options.query CallbackQuery
 * @param {string} options.payload Decoded callback payload (`c|<id>`)
 * @param {number} options.originChatId Chat where admin rights are checked (moderated group)
 * @param {number} [options.staffChatId] When set, callback message chat must match
 * @returns {Promise<{ ok: boolean, reason?: string, report?: ReportRecord }>}
 */
export async function handleReportStaffAction(options) {
  const { apiInjected, store, query, payload, originChatId, staffChatId } = options || {};
  if (!query?.from || typeof query.from.id !== "number") {
    return { ok: false, reason: "missing_actor" };
  }
  if (query.from.is_bot === true) {
    return { ok: false, reason: "skip_bot" };
  }
  if (typeof originChatId !== "number") {
    return { ok: false, reason: "missing_origin_chat" };
  }
  if (typeof payload !== "string" || !payload.startsWith("c|")) {
    return { ok: false, reason: "invalid_payload" };
  }

  if (staffChatId != null) {
    const callbackChatId = query.message?.chat?.id;
    if (typeof callbackChatId === "number" && callbackChatId !== Number(staffChatId)) {
      return { ok: false, reason: "staff_chat_mismatch" };
    }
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

  const existing = await store.get(reportId);
  if (!existing) {
    return { ok: false, reason: "not_found" };
  }
  if (existing.chatId !== originChatId) {
    return { ok: false, reason: "origin_chat_mismatch" };
  }
  if (staffChatId != null && existing.staffChatId !== Number(staffChatId)) {
    return { ok: false, reason: "staff_chat_mismatch" };
  }

  const report = await store.setStatus(reportId, "closed");
  if (!report) {
    return { ok: false, reason: "not_found" };
  }
  return { ok: true, report };
}

/**
 * @param {SdkDb} db
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    throw new Error("db with run/get/all is required");
  }
}

/** Same-isolate tie-break only. Cross-isolate uniqueness is time + entropy. */
let idBurst = 0;

/**
 * Id that cannot collide with legacy `r1` / `t1` rows after a cold start.
 * Fits under Telegram's 64-byte callback_data budget (`gb:rpt:c|<id>`).
 * @param {string} prefix
 */
function durableId(prefix) {
  idBurst = (idBurst + 1) % 1296;
  const time = Date.now().toString(36);
  const entropy = Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, "0");
  const burst = idBurst.toString(36).padStart(2, "0");
  return `${prefix}${time}${entropy}${burst}`;
}

/**
 * @param {unknown} error
 * @param {string} table
 */
function isRowIdConflict(error, table) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return new RegExp(`unique constraint failed: ${table}\\.id\\b`, "i").test(message);
}

/**
 * @param {SdkDb} db
 * @param {object} report
 * @param {string} id
 */
async function insertReportOnce(db, report, id) {
  const eventId = report.eventId || null;
  const inserted = await db.run(
    `INSERT INTO gb_mod_reports (
       id, event_id, chat_id, staff_chat_id, reporter_id, target_user_id,
       target_message_id, reason, status, notified, created_at
     ) VALUES (
       :id, :event_id, :chat_id, :staff_chat_id, :reporter_id, :target_user_id,
       :target_message_id, :reason, :status, :notified, :created_at
     )
     ON CONFLICT(event_id) DO NOTHING
     RETURNING *`,
    {
      ":id": id,
      ":event_id": eventId,
      ":chat_id": report.chatId,
      ":staff_chat_id": report.staffChatId,
      ":reporter_id": report.reporterId,
      ":target_user_id": report.targetUserId ?? null,
      ":target_message_id": report.targetMessageId ?? null,
      ":reason": report.reason,
      ":status": report.status || "open",
      ":notified": report.notified === true ? 1 : 0,
      ":created_at": report.createdAt || Date.now(),
    },
  );
  if (inserted.rows.length === 1) {
    return { report: mapReportRow(inserted.rows[0]), created: true };
  }
  if (!eventId) {
    throw new Error("mod-report insert failed without event_id conflict");
  }
  const existing = await db.get(
    `SELECT * FROM gb_mod_reports WHERE event_id = :event_id`,
    { ":event_id": eventId },
  );
  if (!existing) {
    throw new Error("mod-report missing after event_id conflict");
  }
  return { report: mapReportRow(existing), created: false };
}
