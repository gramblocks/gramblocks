/**
 * Forum-topic support desk for Telegram Serverless bots.
 *
 * Opens one forum topic per user ticket in a staff group (createForumTopic),
 * mirrors user DMs into that topic, and relays staff replies back. Requires a
 * forum supergroup. Destructive topic closes are opt-in.
 *
 * Evidence: gramless/support describes forum-topic customer support on
 * Telegram Serverless; this implementation is original.
 */

import { checkAdminAccess } from "./admin-acl.js";
import { bold, escapeHtml, htmlMessage, joinHtml, mention } from "./html-format.js";

/**
 * @typedef {object} SupportTicket
 * @property {string} id
 * @property {number} userId
 * @property {number} staffChatId
 * @property {number} messageThreadId
 * @property {'open' | 'closed'} status
 * @property {number} createdAt
 */

/**
 * @typedef {object} SupportStore
 * @property {(id: string) => Promise<SupportTicket | null> | SupportTicket | null} get
 * @property {(userId: number) => Promise<SupportTicket | null> | SupportTicket | null} getOpenByUser
 * @property {(ticket: SupportTicket) => Promise<SupportTicket> | SupportTicket} save
 * @property {(id: string, status: SupportTicket['status']) => Promise<SupportTicket | null> | SupportTicket | null} setStatus
 * @property {(threadId: number, staffChatId: number) => Promise<SupportTicket | null> | SupportTicket | null} getByThread
 * @property {() => string} [nextId]
 */

/**
 * @returns {SupportStore}
 */
export function createMemorySupportStore() {
  /** @type {Map<string, SupportTicket>} */
  const byId = new Map();
  /** @type {Map<number, string>} */
  const openByUser = new Map();
  /** @type {Map<string, string>} */
  const byThread = new Map();
  let seq = 1;

  /** @type {SupportStore} */
  const store = {
    get(id) {
      return byId.get(id) || null;
    },
    getOpenByUser(userId) {
      const id = openByUser.get(userId);
      if (!id) return null;
      const ticket = byId.get(id);
      return ticket && ticket.status === "open" ? ticket : null;
    },
    save(ticket) {
      byId.set(ticket.id, ticket);
      byThread.set(`${ticket.staffChatId}:${ticket.messageThreadId}`, ticket.id);
      if (ticket.status === "open") {
        openByUser.set(ticket.userId, ticket.id);
      } else {
        openByUser.delete(ticket.userId);
      }
      return ticket;
    },
    setStatus(id, status) {
      const current = byId.get(id);
      if (!current) return null;
      const next = { ...current, status };
      return store.save(next);
    },
    getByThread(threadId, staffChatId) {
      const id = byThread.get(`${staffChatId}:${threadId}`);
      return id ? byId.get(id) || null : null;
    },
    nextId() {
      return `t${seq++}`;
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
 * Open or reuse a ticket. createForumTopic is called only when needed.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {SupportStore} options.store
 * @param {number | string} options.staffChatId Forum supergroup id
 * @param {object} options.user Telegram User (from)
 * @param {string} [options.firstMessage]
 * @returns {Promise<{ ok: boolean, ticket?: SupportTicket, created?: boolean, reason?: string }>}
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

  const existing = await store.getOpenByUser(user.id);
  if (existing) {
    if (firstMessage) {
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
          message_thread_id: existing.messageThreadId,
        });
      } catch (error) {
        const err = /** @type {{ description?: string, message?: string }} */ (error || {});
        return {
          ok: false,
          ticket: existing,
          reason: err.description || err.message || "relay_failed",
        };
      }
    }
    return { ok: true, ticket: existing, created: false };
  }

  let topic;
  try {
    topic = await apiInjected("createForumTopic", {
      chat_id: staffChatId,
      name: topicNameForUser(user.username ? `@${user.username}` : user.first_name),
    });
  } catch (error) {
    const err = /** @type {{ error_code?: number, description?: string, message?: string }} */ (
      error || {}
    );
    return {
      ok: false,
      reason: err.description || err.message || "create_topic_failed",
      error_code: err.error_code,
    };
  }

  const threadId = topic?.message_thread_id;
  if (!Number.isInteger(threadId)) {
    return { ok: false, reason: "invalid_topic_response" };
  }

  const ticket = await store.save({
    id: typeof store.nextId === "function" ? store.nextId() : `t${user.id}-${Date.now()}`,
    userId: user.id,
    staffChatId: Number(staffChatId),
    messageThreadId: threadId,
    status: "open",
    createdAt: Date.now(),
  });

  try {
    await apiInjected("sendMessage", {
      ...htmlMessage(
        staffChatId,
        joinHtml([
          bold("New support ticket"),
          `${bold("User")}: ${mention(user.first_name || String(user.id), user.id)}`,
          firstMessage ? escapeHtml(firstMessage) : italicSafe("(opened)"),
        ]),
      ),
      message_thread_id: threadId,
    });
  } catch (error) {
    const err = /** @type {{ description?: string, message?: string }} */ (error || {});
    return {
      ok: false,
      ticket,
      created: true,
      reason: err.description || err.message || "intro_failed",
    };
  }

  return { ok: true, ticket, created: true };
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

  const ticket = await store.getByThread(message.message_thread_id, message.chat.id);
  if (!ticket || ticket.status !== "open") {
    return { ok: false, reason: "no_open_ticket" };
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
    const err = /** @type {{ description?: string, message?: string }} */ (error || {});
    return { ok: false, reason: err.description || err.message || "dm_failed" };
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
    try {
      await apiInjected("closeForumTopic", {
        chat_id: closed.staffChatId,
        message_thread_id: closed.messageThreadId,
      });
      return { ok: true, ticket: closed, topicClosed: true };
    } catch (error) {
      const err = /** @type {{ description?: string, message?: string }} */ (error || {});
      return {
        ok: true,
        ticket: closed,
        topicClosed: false,
        reason: err.description || err.message || "close_topic_failed",
      };
    }
  }

  return { ok: true, ticket: closed, topicClosed: false };
}
