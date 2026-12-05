/**
 * Context-safe HTML helpers for Bot API parse_mode: "HTML".
 *
 * Telegram requires that every `<`, `>`, and `&` that is not part of a
 * supported tag or entity be escaped. These helpers escape untrusted text
 * before wrapping it in allowed tags.
 *
 * @see https://core.telegram.org/bots/api#html-style
 */

/**
 * Escape plain text for inclusion in Telegram HTML messages.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  const text = value == null ? "" : String(value);
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Escape a URL for use in an href attribute. Rejects non-http(s)/tg schemes.
 * @param {string} url
 * @returns {string}
 */
export function escapeHref(url) {
  if (typeof url !== "string") {
    throw new Error("href must be a string");
  }
  const trimmed = url.trim();
  if (!/^(https?:\/\/|tg:\/\/)/i.test(trimmed)) {
    throw new Error("href must start with http://, https://, or tg://");
  }
  return escapeHtml(trimmed).replace(/"/g, "&quot;");
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function bold(text) {
  return `<b>${escapeHtml(text)}</b>`;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function italic(text) {
  return `<i>${escapeHtml(text)}</i>`;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function code(text) {
  return `<code>${escapeHtml(text)}</code>`;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function pre(text) {
  return `<pre>${escapeHtml(text)}</pre>`;
}

/**
 * @param {unknown} text
 * @param {string} url
 * @returns {string}
 */
export function link(text, url) {
  return `<a href="${escapeHref(url)}">${escapeHtml(text)}</a>`;
}

/**
 * Inline mention by numeric user id (tg://user?id=…).
 * @param {unknown} text
 * @param {number} userId
 * @returns {string}
 */
export function mention(text, userId) {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error("userId must be a positive integer");
  }
  return link(text, `tg://user?id=${userId}`);
}

/**
 * Join parts that are already HTML-safe (or escaped) with a separator.
 * @param {string[]} parts
 * @param {string} [sep="\n"]
 * @returns {string}
 */
export function joinHtml(parts, sep = "\n") {
  return parts.filter((p) => p != null && p !== "").join(sep);
}

/**
 * Build a sendMessage-ready payload with HTML parse mode.
 * @param {number | string} chatId
 * @param {string} html Already-escaped/structured HTML body
 * @param {object} [extra]
 * @returns {object}
 */
export function htmlMessage(chatId, html, extra = {}) {
  if (typeof html !== "string" || html.length === 0) {
    throw new Error("html body is required");
  }
  return {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    ...extra,
  };
}
