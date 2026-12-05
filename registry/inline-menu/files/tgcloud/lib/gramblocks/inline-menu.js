/**
 * Paginated inline keyboard builder that stays within callback_data byte limits.
 *
 * Depends on callback-router encodeCallbackData / validateCallbackData semantics
 * (gb:<route>:<payload>). Pagination payload format: `<menuId>|<page>`.
 */

import {
  encodeCallbackData,
  utf8ByteLength,
  validateCallbackData,
} from "./callback-router.js";

/**
 * @typedef {object} MenuItem
 * @property {string} id Stable item id (payload fragment; keep short).
 * @property {string} label Button label text.
 */

/**
 * @typedef {object} MenuPage
 * @property {object} reply_markup InlineKeyboardMarkup
 * @property {number} page Zero-based page index
 * @property {number} pageCount
 * @property {MenuItem[]} items Items on this page
 */

/**
 * @param {string} menuId
 * @param {number} page
 * @returns {string}
 */
export function encodePagePayload(menuId, page) {
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(menuId)) {
    throw new Error("menuId must match /^[A-Za-z0-9_-]{1,16}$/");
  }
  if (!Number.isInteger(page) || page < 0) {
    throw new Error("page must be a non-negative integer");
  }
  return `${menuId}|${page}`;
}

/**
 * @param {string} payload
 * @returns {{ menuId: string, page: number } | null}
 */
export function decodePagePayload(payload) {
  if (typeof payload !== "string") {
    return null;
  }
  const sep = payload.lastIndexOf("|");
  if (sep <= 0) {
    return null;
  }
  const menuId = payload.slice(0, sep);
  const page = Number(payload.slice(sep + 1));
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(menuId) || !Number.isInteger(page) || page < 0) {
    return null;
  }
  return { menuId, page };
}

/**
 * @param {string} menuId
 * @param {number} page
 * @param {string} itemId
 * @returns {string}
 */
export function encodeItemPayload(menuId, page, itemId) {
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(itemId)) {
    throw new Error("itemId must match /^[A-Za-z0-9_-]{1,24}$/");
  }
  return `${encodePagePayload(menuId, page)}|${itemId}`;
}

/**
 * @param {string} payload
 * @returns {{ menuId: string, page: number, itemId: string } | null}
 */
export function decodeItemPayload(payload) {
  if (typeof payload !== "string") {
    return null;
  }
  const parts = payload.split("|");
  if (parts.length !== 3) {
    return null;
  }
  const [menuId, pageRaw, itemId] = parts;
  const page = Number(pageRaw);
  if (
    !/^[A-Za-z0-9_-]{1,16}$/.test(menuId) ||
    !Number.isInteger(page) ||
    page < 0 ||
    !/^[A-Za-z0-9_-]{1,24}$/.test(itemId)
  ) {
    return null;
  }
  return { menuId, page, itemId };
}

/**
 * Build one page of an inline menu.
 *
 * @param {object} options
 * @param {string} options.menuId
 * @param {MenuItem[]} options.items
 * @param {number} [options.page=0]
 * @param {number} [options.pageSize=5]
 * @param {string} [options.selectRoute="mnu"] Route for item presses
 * @param {string} [options.navRoute="mnv"] Route for prev/next
 * @param {number} [options.columns=1]
 * @returns {MenuPage}
 */
export function buildMenuPage(options) {
  const {
    menuId,
    items,
    page = 0,
    pageSize = 5,
    selectRoute = "mnu",
    navRoute = "mnv",
    columns = 1,
  } = options || {};

  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 8) {
    throw new Error("pageSize must be 1..8");
  }
  if (!Number.isInteger(columns) || columns < 1 || columns > 3) {
    throw new Error("columns must be 1..3");
  }

  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  if (!Number.isInteger(page) || page < 0 || page >= pageCount) {
    throw new Error(`page out of range (0..${pageCount - 1})`);
  }

  const slice = items.slice(page * pageSize, page * pageSize + pageSize);
  /** @type {object[][]} */
  const keyboard = [];
  /** @type {object[]} */
  let row = [];

  for (const item of slice) {
    const data = encodeCallbackData(
      selectRoute,
      encodeItemPayload(menuId, page, item.id),
    );
    const check = validateCallbackData(data);
    if (!check.ok) {
      throw new Error(`item ${item.id}: ${check.reason}`);
    }
    row.push({ text: String(item.label), callback_data: data });
    if (row.length >= columns) {
      keyboard.push(row);
      row = [];
    }
  }
  if (row.length) {
    keyboard.push(row);
  }

  if (pageCount > 1) {
    /** @type {object[]} */
    const nav = [];
    if (page > 0) {
      const prev = encodeCallbackData(
        navRoute,
        encodePagePayload(menuId, page - 1),
      );
      nav.push({ text: "‹ Prev", callback_data: prev });
    }
    nav.push({
      text: `${page + 1}/${pageCount}`,
      callback_data: encodeCallbackData(
        navRoute,
        encodePagePayload(menuId, page),
      ),
    });
    if (page < pageCount - 1) {
      const next = encodeCallbackData(
        navRoute,
        encodePagePayload(menuId, page + 1),
      );
      nav.push({ text: "Next ›", callback_data: next });
    }
    for (const btn of nav) {
      if (utf8ByteLength(btn.callback_data) > 64) {
        throw new Error("navigation callback_data exceeds 64 bytes");
      }
    }
    keyboard.push(nav);
  }

  return {
    reply_markup: { inline_keyboard: keyboard },
    page,
    pageCount,
    items: slice,
  };
}
