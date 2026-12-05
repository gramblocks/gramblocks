/**
 * Forum-topic support desk for Telegram Serverless bots.
 *
 * Opens one forum topic per user ticket in a staff group (createForumTopic),
 * mirrors user DMs into that topic, and relays staff replies back. Requires a
 * forum supergroup. Destructive topic closes are opt-in.
 *
 * Two-phase open (Telegram Bot API and SQLite are separate systems — there is
 * no shared transaction):
 *   1) claimOpen: single-statement INSERT protected by unique open_key
 *      (`staffChatId:userId`), with message_thread_id = -userId (non-routable)
 *   2) createForumTopic via Bot API — never auto-retried on ambiguous failure
 *   3) adoptThread: conditional UPDATE from the pending thread id to the real one
 *
 * Unavoidable partial failures (recovery is explicit, never blind retry):
 *   - createForumTopic succeeded but process died before adopt → orphan topic;
 *     open_key claim stays pending (`topic_claim_incomplete`); call
 *     abandonPendingSupportClaim before a fresh open, or adoptSupportThread if
 *     the real thread id is known.
 *   - adopt lost after createForumTopic → best-effort deleteForumTopic of the
 *     unused topic; winner's mapping is used when present.
 *   - intro sendMessage failed after adopt → ticket row exists (`intro_failed`);
 *     call sendSupportTicketIntro explicitly — do not re-run openSupportTicket
 *     (that would skip create because the ticket is already open).
 *
 * Evidence: gramless/support documents a similar two-phase reservation/adoption
 * pattern on Telegram Serverless; this implementation is original.
 *
 * SQLite ticket ids are minted per claim. A cold isolate must not start again
 * at `t1` and collide with rows already stored. Existing TEXT ids stay
 * addressable; this store does not rewrite them.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { bold, escapeHtml, htmlMessage, joinHtml, mention } from "./html-format.js";

/**
 * @typedef {object} SupportTicket
 * @property {string} id
 * @property {number} userId
 * @property {number} staffChatId
 * @property {number} messageThreadId
 * @property {'open' | 'closed'} status
 * @property {string | null} [openKey]
 * @property {number} createdAt
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} SupportStore
 * @property {(id: string) => Promise<SupportTicket | null> | SupportTicket | null} get
 * @property {(userId: number, staffChatId: number) => Promise<SupportTicket | null> | SupportTicket | null} getOpenByUser
 * @property {(ticket: SupportTicket) => Promise<SupportTicket> | SupportTicket} save
 * @property {(id: string, status: SupportTicket['status']) => Promise<SupportTicket | null> | SupportTicket | null} setStatus
 * @property {(threadId: number, staffChatId: number) => Promise<SupportTicket | null> | SupportTicket | null} getByThread
 * @property {(input: { id: string, userId: number, staffChatId: number, createdAt: number }) => Promise<{ ticket: SupportTicket, claimed: boolean }> | { ticket: SupportTicket, claimed: boolean }} [claimOpen]
 * @property {(input: { id: string, staffChatId: number, pendingThreadId: number, messageThreadId: number }) => Promise<SupportTicket | null> | SupportTicket | null} [adoptThread]
 * @property {(input: { id: string, pendingThreadId: number }) => Promise<SupportTicket | null> | SupportTicket | null} [releaseClaim]
 * @property {() => string} [nextId]
 */

/**
 * @param {number} userId
 * @param {number} staffChatId
 */
export function supportOpenKey(userId, staffChatId) {
  return `${staffChatId}:${userId}`;
}

/**
 * Non-routable placeholder until createForumTopic + adopt.
 * @param {number} userId
 */
export function pendingSupportThreadId(userId) {
  return -Math.abs(userId);
}

/**
 * @param {object} row
 * @returns {SupportTicket}
 */
function mapTicketRow(row) {
  return {
    id: String(row.id),
    userId: Number(row.user_id ?? row.userId),
    staffChatId: Number(row.staff_chat_id ?? row.staffChatId),
    messageThreadId: Number(row.message_thread_id ?? row.messageThreadId),
    status: /** @type {'open' | 'closed'} */ (String(row.status)),
    openKey:
      row.open_key == null && row.openKey == null
        ? null
        : String(row.open_key ?? row.openKey),
    createdAt: Number(row.created_at ?? row.createdAt),
  };
}

/**
 * @param {SupportTicket} ticket
 */
function isRoutableThread(ticket) {
  return Number.isInteger(ticket.messageThreadId) && ticket.messageThreadId > 0;
}

/**
 * @returns {SupportStore}
 */
export function createMemorySupportStore() {
  /** @type {Map<string, SupportTicket>} */
  const byId = new Map();
  /** @type {Map<string, string>} */
  const openByKey = new Map();
  /** @type {Map<string, string>} */
  const byThread = new Map();
  let seq = 1;

  /**
   * @param {SupportTicket} ticket
   */
  function indexTicket(ticket) {
    byId.set(ticket.id, ticket);
    const threadKey = `${ticket.staffChatId}:${ticket.messageThreadId}`;
    byThread.set(threadKey, ticket.id);
    if (ticket.status === "open" && ticket.openKey) {
      openByKey.set(ticket.openKey, ticket.id);
    }
  }

  /** @type {SupportStore} */
  const store = {
    get(id) {
      return byId.get(id) || null;
    },
    getOpenByUser(userId, staffChatId) {
      if (typeof staffChatId !== "number") return null;
      const id = openByKey.get(supportOpenKey(userId, staffChatId));
      if (!id) return null;
      const ticket = byId.get(id);
      return ticket && ticket.status === "open" ? ticket : null;
    },
    save(ticket) {
      const openKey =
        ticket.status === "open"
          ? ticket.openKey || supportOpenKey(ticket.userId, ticket.staffChatId)
          : null;
      const prev = byId.get(ticket.id);
      if (prev) {
        byThread.delete(`${prev.staffChatId}:${prev.messageThreadId}`);
        if (prev.openKey) openByKey.delete(prev.openKey);
      }
      const next = { ...ticket, openKey };
      indexTicket(next);
      return next;
    },
    setStatus(id, status) {
      const current = byId.get(id);
      if (!current) return null;
      if (current.openKey && status !== "open") {
        openByKey.delete(current.openKey);
      }
      const next = {
        ...current,
        status,
        openKey: status === "open" ? current.openKey || supportOpenKey(current.userId, current.staffChatId) : null,
      };
      if (next.openKey && status === "open") {
        openByKey.set(next.openKey, next.id);
      }
      byId.set(id, next);
      return next;
    },
    getByThread(threadId, staffChatId) {
      if (!(threadId > 0)) return null;
      const id = byThread.get(`${staffChatId}:${threadId}`);
      return id ? byId.get(id) || null : null;
    },
    claimOpen({ id, userId, staffChatId, createdAt }) {
      const openKey = supportOpenKey(userId, staffChatId);
      const existingId = openByKey.get(openKey);
      if (existingId) {
        const existing = byId.get(existingId);
        if (existing && existing.status === "open") {
          return { ticket: existing, claimed: false };
        }
      }
      const ticket = {
        id,
        userId,
        staffChatId,
        messageThreadId: pendingSupportThreadId(userId),
        status: /** @type {'open'} */ ("open"),
        openKey,
        createdAt,
      };
      indexTicket(ticket);
      return { ticket, claimed: true };
    },
    adoptThread({ id, staffChatId, pendingThreadId, messageThreadId }) {
      const current = byId.get(id);
      if (
        !current ||
        current.staffChatId !== staffChatId ||
        current.messageThreadId !== pendingThreadId ||
        current.status !== "open"
      ) {
        return null;
      }
      byThread.delete(`${staffChatId}:${pendingThreadId}`);
      const next = { ...current, messageThreadId };
      byThread.set(`${staffChatId}:${messageThreadId}`, id);
      byId.set(id, next);
      return next;
    },
    releaseClaim({ id, pendingThreadId }) {
      const current = byId.get(id);
      if (!current || current.messageThreadId !== pendingThreadId) return null;
      if (current.openKey) openByKey.delete(current.openKey);
      byThread.delete(`${current.staffChatId}:${current.messageThreadId}`);
      byId.delete(id);
      return current;
    },
    nextId() {
      return `t${seq++}`;
    },
  };
  return store;
}

/**
 * Telegram Serverless-shaped SQLite adapter (db.run / db.get / db.all).
 * @param {SdkDb} db
 * @returns {SupportStore}
 */
export function createSqliteSupportStore(db) {
  assertDb(db);

  /** @type {SupportStore} */
  const store = {
    async get(id) {
      const row = await db.get(`SELECT * FROM gb_support_tickets WHERE id = :id`, {
        ":id": id,
      });
      return row ? mapTicketRow(row) : null;
    },
    async getOpenByUser(userId, staffChatId) {
      if (typeof staffChatId !== "number") return null;
      const row = await db.get(
        `SELECT * FROM gb_support_tickets
         WHERE user_id = :user_id AND staff_chat_id = :staff_chat_id AND status = 'open'`,
        { ":user_id": userId, ":staff_chat_id": staffChatId },
      );
      return row ? mapTicketRow(row) : null;
    },
    async save(ticket) {
      const openKey =
        ticket.status === "open"
          ? ticket.openKey || supportOpenKey(ticket.userId, ticket.staffChatId)
          : null;
      await db.run(
        `INSERT INTO gb_support_tickets (
           id, user_id, staff_chat_id, message_thread_id, status, open_key, created_at
         ) VALUES (
           :id, :user_id, :staff_chat_id, :message_thread_id, :status, :open_key, :created_at
         )
         ON CONFLICT(id) DO UPDATE SET
           user_id = excluded.user_id,
           staff_chat_id = excluded.staff_chat_id,
           message_thread_id = excluded.message_thread_id,
           status = excluded.status,
           open_key = excluded.open_key`,
        {
          ":id": ticket.id,
          ":user_id": ticket.userId,
          ":staff_chat_id": ticket.staffChatId,
          ":message_thread_id": ticket.messageThreadId,
          ":status": ticket.status,
          ":open_key": openKey,
          ":created_at": ticket.createdAt,
        },
      );
      return { ...ticket, openKey };
    },
    async setStatus(id, status) {
      const openKeyClear = status === "closed";
      const updated = await db.run(
        `UPDATE gb_support_tickets
         SET status = :status,
             open_key = CASE WHEN :clear = 1 THEN NULL ELSE open_key END
         WHERE id = :id
         RETURNING *`,
        { ":status": status, ":clear": openKeyClear ? 1 : 0, ":id": id },
      );
      return updated.rows[0] ? mapTicketRow(updated.rows[0]) : null;
    },
    async getByThread(threadId, staffChatId) {
      if (!(threadId > 0)) return null;
      const row = await db.get(
        `SELECT * FROM gb_support_tickets
         WHERE message_thread_id = :thread AND staff_chat_id = :staff`,
        { ":thread": threadId, ":staff": staffChatId },
      );
      return row ? mapTicketRow(row) : null;
    },
    async claimOpen({ id, userId, staffChatId, createdAt }) {
      const openKey = supportOpenKey(userId, staffChatId);
      const pending = pendingSupportThreadId(userId);
      const inserted = await db.run(
        `INSERT INTO gb_support_tickets (
           id, user_id, staff_chat_id, message_thread_id, status, open_key, created_at
         ) VALUES (
           :id, :user_id, :staff_chat_id, :pending, 'open', :open_key, :created_at
         )
         ON CONFLICT(open_key) DO NOTHING
         RETURNING *`,
        {
          ":id": id,
          ":user_id": userId,
          ":staff_chat_id": staffChatId,
          ":pending": pending,
          ":open_key": openKey,
          ":created_at": createdAt,
        },
      );
      if (inserted.rows.length === 1) {
        return { ticket: mapTicketRow(inserted.rows[0]), claimed: true };
      }
      const existing = await db.get(
        `SELECT * FROM gb_support_tickets WHERE open_key = :open_key`,
        { ":open_key": openKey },
      );
      if (!existing) {
        throw new Error("support claim missing after open_key conflict");
      }
      return { ticket: mapTicketRow(existing), claimed: false };
    },
    async adoptThread({ id, staffChatId, pendingThreadId, messageThreadId }) {
      const updated = await db.run(
        `UPDATE gb_support_tickets
         SET message_thread_id = :thread
         WHERE id = :id
           AND staff_chat_id = :staff
           AND message_thread_id = :pending
           AND status = 'open'
         RETURNING *`,
        {
          ":thread": messageThreadId,
          ":id": id,
          ":staff": staffChatId,
          ":pending": pendingThreadId,
        },
      );
      return updated.rows[0] ? mapTicketRow(updated.rows[0]) : null;
    },
    async releaseClaim({ id, pendingThreadId }) {
      const deleted = await db.run(
        `DELETE FROM gb_support_tickets
         WHERE id = :id AND message_thread_id = :pending AND status = 'open'
         RETURNING *`,
        { ":id": id, ":pending": pendingThreadId },
      );
      return deleted.rows[0] ? mapTicketRow(deleted.rows[0]) : null;
    },
    nextId() {
      return durableId("t");
    },
  };
  return store;
}

/**
 * @param {string} name
 * @returns {string}
 */
export function topicNameForUser(name) {
  const cleaned = String(name || "user")
    .replace(/[\n\r]/g, " ")
    .trim()
    .slice(0, 100);
  return cleaned.length > 0 ? `Support · ${cleaned}` : "Support · user";
}

/**
 * Best-effort cleanup of a forum topic that lost adoption. Never retries.
 * @param {(method: string, params: object) => Promise<unknown>} apiInjected
 * @param {number | string} staffChatId
 * @param {number} messageThreadId
 */
async function discardUnusedTopic(apiInjected, staffChatId, messageThreadId) {
  try {
    await apiInjected("deleteForumTopic", {
      chat_id: staffChatId,
      message_thread_id: messageThreadId,
    });
  } catch {
    // Orphan topic may remain; callers must not auto-retry createForumTopic.
  }
}

/**
 * Relay follow-up text into an already-routable open ticket.
 * @param {object} options
 */
async function relayFollowUp(options) {
  const { apiInjected, staffChatId, user, ticket, firstMessage } = options;
  if (!firstMessage) {
    return { ok: true, ticket, created: false };
  }
  try {
    await apiInjected("sendMessage", {
      ...htmlMessage(
        staffChatId,
        joinHtml([
          bold("User follow-up"),
          mention(user.first_name || String(user.id), user.id),
          escapeHtml(firstMessage),
        ]),
      ),
      message_thread_id: ticket.messageThreadId,
    });
  } catch (error) {
    const parsed = readBotApiError(error, "relay_failed");
    return {
      ok: false,
      ticket,
      created: false,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }
  return { ok: true, ticket, created: false };
}

/**
 * Open or reuse a ticket. createForumTopic runs only after a won DB claim.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportStore} options.store
 * @param {number | string} options.staffChatId Forum supergroup id
 * @param {object} options.user Telegram User (from)
 * @param {string} [options.firstMessage]
 * @returns {Promise<{ ok: boolean, ticket?: SupportTicket, created?: boolean, reason?: string, error_code?: number }>}
 */
export async function openSupportTicket(options) {
  const { apiInjected, store, staffChatId, user, firstMessage } = options || {};
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  if (!store) {
    return { ok: false, reason: "missing_store" };
  }
  if (staffChatId == null || staffChatId === "") {
    return { ok: false, reason: "missing_staff_chat" };
  }
  if (!user || typeof user.id !== "number") {
    return { ok: false, reason: "missing_user" };
  }

  const staffId = Number(staffChatId);
  if (!Number.isFinite(staffId)) {
    return { ok: false, reason: "missing_staff_chat" };
  }

  const existing = await store.getOpenByUser(user.id, staffId);
  if (existing && isRoutableThread(existing)) {
    return relayFollowUp({ apiInjected, staffChatId: staffId, user, ticket: existing, firstMessage });
  }
  if (existing && !isRoutableThread(existing)) {
    // Pending claim without a routable topic — do not call createForumTopic again.
    return { ok: false, ticket: existing, reason: "topic_claim_incomplete" };
  }

  if (typeof store.claimOpen !== "function" || typeof store.adoptThread !== "function") {
    return { ok: false, reason: "store_missing_claim" };
  }

  const createdAt = Date.now();
  let claimedTicket;
  let claimed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const generated = typeof store.nextId === "function" ? store.nextId() : `t${user.id}-${createdAt}`;
    const id = attempt === 0 ? generated : `${generated}-${attempt}`;
    try {
      const result = await store.claimOpen({
        id,
        userId: user.id,
        staffChatId: staffId,
        createdAt,
      });
      claimedTicket = result.ticket;
      claimed = result.claimed;
      break;
    } catch (error) {
      if (attempt === 3 || !isRowIdConflict(error, "gb_support_tickets")) throw error;
    }
  }
  if (!claimedTicket) {
    throw new Error("support claim failed");
  }

  if (!claimed) {
    if (isRoutableThread(claimedTicket)) {
      return relayFollowUp({
        apiInjected,
        staffChatId: staffId,
        user,
        ticket: claimedTicket,
        firstMessage,
      });
    }
    return { ok: false, ticket: claimedTicket, reason: "topic_claim_incomplete" };
  }

  let topic;
  try {
    topic = await apiInjected("createForumTopic", {
      chat_id: staffId,
      name: topicNameForUser(user.username ? `@${user.username}` : user.first_name),
    });
  } catch (error) {
    if (typeof store.releaseClaim === "function") {
      await store.releaseClaim({
        id: claimedTicket.id,
        pendingThreadId: claimedTicket.messageThreadId,
      });
    }
    const parsed = readBotApiError(error, "create_topic_failed");
    return {
      ok: false,
      reason: parsed.description,
      error_code: parsed.error_code,
    };
  }

  const threadId = topic?.message_thread_id;
  if (!Number.isInteger(threadId) || threadId <= 0) {
    if (typeof store.releaseClaim === "function") {
      await store.releaseClaim({
        id: claimedTicket.id,
        pendingThreadId: claimedTicket.messageThreadId,
      });
    }
    return { ok: false, reason: "invalid_topic_response" };
  }

  const adopted = await store.adoptThread({
    id: claimedTicket.id,
    staffChatId: staffId,
    pendingThreadId: claimedTicket.messageThreadId,
    messageThreadId: threadId,
  });

  if (!adopted) {
    await discardUnusedTopic(apiInjected, staffId, threadId);
    const winner = await store.getOpenByUser(user.id, staffId);
    if (winner && isRoutableThread(winner)) {
      return relayFollowUp({
        apiInjected,
        staffChatId: staffId,
        user,
        ticket: winner,
        firstMessage,
      });
    }
    return { ok: false, reason: "adopt_lost", ticket: winner || claimedTicket };
  }

  try {
    await apiInjected("sendMessage", {
      ...htmlMessage(
        staffId,
        joinHtml([
          bold("New support ticket"),
          `${bold("User")}: ${mention(user.first_name || String(user.id), user.id)}`,
          firstMessage ? escapeHtml(firstMessage) : italicSafe("(opened)"),
        ]),
      ),
      message_thread_id: threadId,
    });
  } catch (error) {
    const parsed = readBotApiError(error, "intro_failed");
    return {
      ok: false,
      ticket: adopted,
      created: true,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }

  return { ok: true, ticket: adopted, created: true };
}

/**
 * Explicit recovery: send the ticket intro after a prior `intro_failed`.
 * Does not create topics or claims.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportTicket} options.ticket
 * @param {object} options.user
 * @param {string} [options.firstMessage]
 */
export async function sendSupportTicketIntro(options) {
  const { apiInjected, ticket, user, firstMessage } = options || {};
  if (typeof apiInjected !== "function") return { ok: false, reason: "missing_api" };
  if (!ticket || !isRoutableThread(ticket)) return { ok: false, reason: "not_routable" };
  if (!user || typeof user.id !== "number") return { ok: false, reason: "missing_user" };
  try {
    await apiInjected("sendMessage", {
      ...htmlMessage(
        ticket.staffChatId,
        joinHtml([
          bold("New support ticket"),
          `${bold("User")}: ${mention(user.first_name || String(user.id), user.id)}`,
          firstMessage ? escapeHtml(firstMessage) : italicSafe("(opened)"),
        ]),
      ),
      message_thread_id: ticket.messageThreadId,
    });
    return { ok: true, ticket };
  } catch (error) {
    const parsed = readBotApiError(error, "intro_failed");
    return {
      ok: false,
      ticket,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }
}

/**
 * Explicit recovery: adopt a known forum thread onto a pending claim.
 *
 * @param {object} options
 * @param {SupportStore} options.store
 * @param {string} options.ticketId
 * @param {number} options.messageThreadId Real Telegram thread id (> 0)
 */
export async function adoptSupportThread(options) {
  const { store, ticketId, messageThreadId } = options || {};
  if (!store || typeof store.get !== "function" || typeof store.adoptThread !== "function") {
    return { ok: false, reason: "missing_store" };
  }
  if (!Number.isInteger(messageThreadId) || messageThreadId <= 0) {
    return { ok: false, reason: "invalid_thread" };
  }
  const ticket = await store.get(ticketId);
  if (!ticket || ticket.status !== "open") return { ok: false, reason: "not_found" };
  if (isRoutableThread(ticket)) {
    return { ok: true, ticket, alreadyAdopted: true };
  }
  const adopted = await store.adoptThread({
    id: ticket.id,
    staffChatId: ticket.staffChatId,
    pendingThreadId: ticket.messageThreadId,
    messageThreadId,
  });
  if (!adopted) return { ok: false, reason: "adopt_lost", ticket };
  return { ok: true, ticket: adopted, alreadyAdopted: false };
}

/**
 * Explicit recovery: drop a stuck pending claim so a later open can claim again.
 *
 * @param {object} options
 * @param {SupportStore} options.store
 * @param {number} options.userId
 * @param {number} options.staffChatId
 */
export async function abandonPendingSupportClaim(options) {
  const { store, userId, staffChatId } = options || {};
  if (!store || typeof store.getOpenByUser !== "function") {
    return { ok: false, reason: "missing_store" };
  }
  const ticket = await store.getOpenByUser(userId, staffChatId);
  if (!ticket) return { ok: false, reason: "not_found" };
  if (isRoutableThread(ticket)) {
    return { ok: false, ticket, reason: "not_pending" };
  }
  if (typeof store.releaseClaim !== "function") {
    return { ok: false, reason: "store_missing_claim" };
  }
  const released = await store.releaseClaim({
    id: ticket.id,
    pendingThreadId: ticket.messageThreadId,
  });
  return released
    ? { ok: true, ticket: released }
    : { ok: false, ticket, reason: "release_failed" };
}

/** @param {string} text */
function italicSafe(text) {
  return `<i>${escapeHtml(text)}</i>`;
}

/**
 * Relay a private user message into the open ticket topic.
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportStore} options.store
 * @param {object} options.message Private message from user
 * @param {number | string} options.staffChatId
 */
export async function relayUserToStaff(options) {
  const { apiInjected, store, message, staffChatId } = options || {};
  if (!message?.from || message.chat?.type !== "private") {
    return { ok: false, reason: "not_private_user_message" };
  }
  if (message.chat.id !== message.from.id) {
    return { ok: false, reason: "chat_user_mismatch" };
  }
  const text = message.text || message.caption;
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, reason: "empty_text" };
  }
  return openSupportTicket({
    apiInjected,
    store,
    staffChatId,
    user: message.from,
    firstMessage: text,
  });
}

/**
 * Relay a staff forum reply back to the user DM.
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportStore} options.store
 * @param {object} options.message Staff message in forum topic
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function relayStaffToUser(options) {
  const { apiInjected, store, message } = options || {};
  if (typeof apiInjected !== "function" || !store) {
    return { ok: false, reason: "missing_deps" };
  }
  if (!message?.from || typeof message.message_thread_id !== "number") {
    return { ok: false, reason: "not_forum_message" };
  }
  if (!message.chat || typeof message.chat.id !== "number") {
    return { ok: false, reason: "missing_chat" };
  }
  if (message.from.is_bot === true) {
    return { ok: false, reason: "skip_bot" };
  }

  const ticket = await store.getByThread(message.message_thread_id, message.chat.id);
  if (!ticket || ticket.status !== "open") {
    return { ok: false, reason: "no_open_ticket" };
  }
  if (ticket.staffChatId !== message.chat.id) {
    return { ok: false, reason: "staff_chat_mismatch" };
  }

  // Ignore messages from the user mirrored earlier — only relay staff/admins.
  if (message.from.id === ticket.userId) {
    return { ok: false, reason: "skip_user_echo" };
  }

  const access = await checkAdminAccess({
    apiInjected,
    chatId: message.chat.id,
    userId: message.from.id,
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "staff_required" };
  }

  const text = message.text || message.caption;
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, reason: "empty_text" };
  }

  try {
    await apiInjected("sendMessage", {
      chat_id: ticket.userId,
      text: `Support: ${text}`,
    });
    return { ok: true };
  } catch (error) {
    const parsed = readBotApiError(error, "dm_failed");
    return {
      ok: false,
      reason: parsed.description,
      ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    };
  }
}

/**
 * Close a ticket. Optionally closes the forum topic when allowCloseTopic is true.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportStore} options.store
 * @param {string} options.ticketId
 * @param {number} options.actorId
 * @param {boolean} [options.allowCloseTopic=false]
 * @param {boolean} [options.actorValidated=false]
 */
export async function closeSupportTicket(options) {
  const {
    apiInjected,
    store,
    ticketId,
    actorId,
    allowCloseTopic = false,
    actorValidated = false,
  } = options || {};

  if (!store || typeof store.get !== "function") {
    return { ok: false, reason: "missing_store" };
  }
  if (typeof actorId !== "number") {
    return { ok: false, reason: "missing_actor" };
  }

  const ticket = await store.get(ticketId);
  if (!ticket) {
    return { ok: false, reason: "not_found" };
  }

  const access = await checkAdminAccess({
    apiInjected,
    chatId: ticket.staffChatId,
    userId: actorId,
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden" };
  }

  const closed = await store.setStatus(ticketId, "closed");
  if (!closed) {
    return { ok: false, reason: "not_found" };
  }

  if (allowCloseTopic) {
    if (!actorValidated) {
      return {
        ok: true,
        ticket: closed,
        topicClosed: false,
        reason: "actor_not_validated",
      };
    }
    if (!isRoutableThread(closed)) {
      return { ok: true, ticket: closed, topicClosed: false, reason: "not_routable" };
    }
    try {
      await apiInjected("closeForumTopic", {
        chat_id: closed.staffChatId,
        message_thread_id: closed.messageThreadId,
      });
      return { ok: true, ticket: closed, topicClosed: true };
    } catch (error) {
      const parsed = readBotApiError(error, "close_topic_failed");
      return {
        ok: true,
        ticket: closed,
        topicClosed: false,
        reason: parsed.description,
        ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
      };
    }
  }

  return { ok: true, ticket: closed, topicClosed: false };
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
 * Id that cannot collide with legacy `t1` rows after a cold start.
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
