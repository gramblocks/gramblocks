/**
 * Callback query router with actor/chat binding and Bot API callback_data limits.
 *
 * Telegram requires callback_data to be a UTF-8 string of 1..64 bytes
 * (InlineKeyboardButton.callback_data). This module encodes compact routes and
 * verifies the pressing user and chat before dispatching.
 */

const MAX_CALLBACK_BYTES = 64;
const MIN_CALLBACK_BYTES = 1;
const ROUTE_TOKEN = /^[A-Za-z0-9_-]{1,24}$/;

/**
 * @typedef {object} CallbackBinding
 * @property {number} [userId] Bound actor; reject other users when set.
 * @property {number} [chatId] Bound chat; reject other chats when set.
 */

/**
 * @typedef {object} RouteRegistration
 * @property {string} name Route name (ASCII token).
 * @property {(ctx: CallbackRouteContext) => Promise<unknown> | unknown} handler
 * @property {CallbackBinding} [binding] Trusted actor or chat restriction for the entire route.
 * @property {(ctx: { payload: string, query: object }) => Promise<CallbackBinding|null> | CallbackBinding | null} [resolveBinding] Resolve a trusted binding from persistent application state; null denies access.
 */

/**
 * @typedef {object} CallbackRouteContext
 * @property {object} query Raw CallbackQuery payload.
 * @property {string} route Route name.
 * @property {string} payload Decoded payload string (may be empty).
 * @property {number} userId Actor who pressed the button.
 * @property {number | null} chatId Chat id when the originating message is present.
 * @property {string | null} inlineMessageId Inline message id when present.
 * @property {() => Promise<void>} ack Answer the callback query (no-op text).
 * @property {(text?: string, showAlert?: boolean) => Promise<void>} answer Answer with optional notice.
 */

/**
 * @param {string} value
 * @returns {number}
 */
export function utf8ByteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * @param {string} data
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateCallbackData(data) {
  if (typeof data !== "string") {
    return { ok: false, reason: "callback_data must be a string" };
  }
  const bytes = utf8ByteLength(data);
  if (bytes < MIN_CALLBACK_BYTES || bytes > MAX_CALLBACK_BYTES) {
    return {
      ok: false,
      reason: `callback_data must be ${MIN_CALLBACK_BYTES}..${MAX_CALLBACK_BYTES} UTF-8 bytes (got ${bytes})`,
    };
  }
  return { ok: true };
}

/**
 * Encode a route token and optional payload into callback_data.
 * Format: `gb:<route>:<payload>` — route is `[A-Za-z0-9_-]{1,24}`.
 *
 * @param {string} route
 * @param {string} [payload=""]
 * @returns {string}
 */
export function encodeCallbackData(route, payload = "") {
  if (typeof route !== "string" || !ROUTE_TOKEN.test(route)) {
    throw new Error("route must match /^[A-Za-z0-9_-]{1,24}$/");
  }
  if (typeof payload !== "string") {
    throw new Error("payload must be a string");
  }
  if (payload.includes("\n") || payload.includes("\0")) {
    throw new Error("payload must not contain newlines or null bytes");
  }
  const data = `gb:${route}:${payload}`;
  const check = validateCallbackData(data);
  if (!check.ok) {
    throw new Error(check.reason);
  }
  return data;
}

/**
 * @param {string} data
 * @returns {{ route: string, payload: string } | null}
 */
export function decodeCallbackData(data) {
  if (typeof data !== "string" || !data.startsWith("gb:")) {
    return null;
  }
  const rest = data.slice(3);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    return null;
  }
  const route = rest.slice(0, sep);
  const payload = rest.slice(sep + 1);
  if (!ROUTE_TOKEN.test(route)) {
    return null;
  }
  return { route, payload };
}

/**
 * Extract chat id from a CallbackQuery when the originating message is present.
 * @param {object} query
 * @returns {number | null}
 */
export function chatIdFromCallbackQuery(query) {
  const message = query?.message;
  if (message?.chat && typeof message.chat.id === "number") {
    return message.chat.id;
  }
  return null;
}

/**
 * Resolve whether a bot-targeted command is meant for this bot.
 * Telegram delivers `/cmd@BotName` style entities; ignore foreign targets.
 *
 * @param {string | undefined} text Message text
 * @param {string} botUsername Bot username without @
 * @returns {boolean}
 */
export function isCommandForBot(text, botUsername) {
  if (typeof text !== "string" || !botUsername) {
    return false;
  }
  const match = text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/);
  if (!match) {
    return false;
  }
  const target = match[2];
  if (!target) {
    return true;
  }
  return target.toLowerCase() === botUsername.replace(/^@/, "").toLowerCase();
}

/**
 * Create a router that dispatches CallbackQuery updates.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 *   Injected Bot API caller: `(method, params) => api[method](params)`.
 * @param {Map<string, RouteRegistration> | Record<string, RouteRegistration>} [options.routes]
 * @returns {{
 *   register: (registration: RouteRegistration) => void,
 *   encode: (route: string, payload?: string) => { data: string },
 *   handle: (query: object) => Promise<{ handled: boolean, reason?: string, result?: unknown }>,
 * }}
 */
export function createCallbackRouter(options) {
  if (!options?.apiInjected || typeof options.apiInjected !== "function") {
    throw new Error("createCallbackRouter requires options.apiInjected");
  }
  /** @type {Map<string, RouteRegistration>} */
  const routes = new Map();

  function register(registration) {
    const { name, handler } = registration ?? {};
    if (typeof name !== "string" || !ROUTE_TOKEN.test(name) || typeof handler !== "function") {
      throw new TypeError("register requires a valid route name and handler");
    }
    if (routes.has(name)) throw new Error(`Callback route already registered: ${name}`);
    routes.set(name, registration);
  }

  if (options.routes) {
    const entries =
      options.routes instanceof Map
        ? options.routes.values()
        : Object.values(options.routes);
    for (const registration of entries) register(registration);
  }

  return {
    /**
     * @param {RouteRegistration} registration
     */
    register,

    encode(route, payload = "", legacyBinding) {
      if (legacyBinding !== undefined) {
        throw new TypeError("Configure route binding or resolveBinding before encoding an actor-specific callback");
      }
      return { data: encodeCallbackData(route, payload) };
    },

    /**
     * @param {object} query CallbackQuery
     */
    async handle(query) {
      if (!query || typeof query !== "object") {
        return { handled: false, reason: "missing_query" };
      }
      if (!Number.isSafeInteger(query.from?.id) || query.from.id <= 0 || typeof query.id !== "string" || !query.id) {
        return { handled: false, reason: "missing_actor" };
      }
      if (typeof query.data !== "string") {
        return { handled: false, reason: "missing_data" };
      }

      const check = validateCallbackData(query.data);
      if (!check.ok) {
        return { handled: false, reason: "invalid_callback_data" };
      }

      const decoded = decodeCallbackData(query.data);
      if (!decoded) {
        return { handled: false, reason: "unrecognized_prefix" };
      }

      const registration = routes.get(decoded.route);
      if (!registration) {
        return { handled: false, reason: "unknown_route" };
      }

      const userId = query.from.id;
      const chatId = chatIdFromCallbackQuery(query);
      const binding = registration.binding ?? {};
      const resolved = registration.resolveBinding ? await registration.resolveBinding({ payload: decoded.payload, query }) : {};
      if (!resolved || typeof resolved !== "object" || (registration.resolveBinding && resolved.userId == null && resolved.chatId == null)) {
        await options.apiInjected("answerCallbackQuery", { callback_query_id: query.id, text: "This button is unavailable.", show_alert: true });
        return { handled: true, reason: "binding_not_found" };
      }

      if ((binding.userId != null && binding.userId !== userId) || (resolved.userId != null && resolved.userId !== userId)) {
        await options.apiInjected("answerCallbackQuery", {
          callback_query_id: query.id,
          text: "This button is not for you.",
          show_alert: true,
        });
        return { handled: true, reason: "actor_mismatch" };
      }

      if (
        (binding.chatId != null && binding.chatId !== chatId) ||
        (resolved.chatId != null && resolved.chatId !== chatId)
      ) {
        await options.apiInjected("answerCallbackQuery", {
          callback_query_id: query.id,
          text: "This button belongs to another chat.",
          show_alert: true,
        });
        return { handled: true, reason: "chat_mismatch" };
      }

      let answered = false;
      const answer = async (text, showAlert = false) => {
        answered = true;
        await options.apiInjected("answerCallbackQuery", {
          callback_query_id: query.id,
          ...(text ? { text, show_alert: showAlert } : {}),
        });
      };

      /** @type {CallbackRouteContext} */
      const ctx = {
        query,
        route: decoded.route,
        payload: decoded.payload,
        userId,
        chatId,
        inlineMessageId:
          typeof query.inline_message_id === "string"
            ? query.inline_message_id
            : null,
        ack: async () => answer(),
        answer,
      };

      let result;
      try {
        result = await registration.handler(ctx);
      } catch (error) {
        if (!answered) await answer("This action could not be completed.", true).catch(() => {});
        throw error;
      }
      if (!answered) {
        await answer();
      }
      return { handled: true, result };
    },
  };
}
