/**
 * Locale-aware message catalog with escaping-boundary-preserving interpolation.
 *
 * Resolves Telegram user language_code tags with BCP-47 base-language fallback,
 * supports plural forms, and guarantees single-pass variable interpolation that
 * escapes untrusted values according to the target mode ('html', 'markdown_v2',
 * or 'text') without double-interpolation.
 *
 * @see https://core.telegram.org/bots/api#html-style
 * @see https://core.telegram.org/bots/api#markdownv2-style
 * @see https://core.telegram.org/bots/api#user
 */

import { escapeHtml } from "./html-format.js";

const TRUSTED_HTML_BRAND = Symbol("gramblocks.trustedHtml");
const PLACEHOLDER_RE = /\{([A-Za-z0-9_.-]+)\}/g;

/**
 * Brand an already-escaped HTML fragment (e.g. built with html-format helpers)
 * so interpolateTemplate inserts it without double-escaping in 'html' mode.
 * Never pass untrusted user input directly to trustedHtml().
 *
 * @param {string} html
 * @returns {{ readonly [TRUSTED_HTML_BRAND]: true, readonly html: string }}
 */
export function trustedHtml(html) {
  if (typeof html !== "string") {
    throw new Error("trustedHtml expects a string");
  }
  return Object.freeze({ [TRUSTED_HTML_BRAND]: true, html });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTrustedHtml(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      /** @type {Record<symbol, unknown>} */ (value)[TRUSTED_HTML_BRAND] === true &&
      typeof /** @type {{ html?: unknown }} */ (value).html === "string",
  );
}

/**
 * Escape plain text for Telegram Bot API parse_mode: "MarkdownV2".
 * Escapes all reserved characters outside pre/code entities.
 *
 * @see https://core.telegram.org/bots/api#markdownv2-style
 * @param {unknown} value
 * @returns {string}
 */
export function escapeMarkdownV2(value) {
  const text = value == null ? "" : String(value);
  return text.replace(/[\\_*[\]()~`>#+\-=|{}.!]/g, "\\$&");
}

/**
 * Normalize a language tag like "pt_BR" or "en-US" to lowercase BCP-47 "pt-br".
 * Returns null for empty or invalid tags.
 *
 * @param {unknown} tag
 * @returns {string | null}
 */
export function normalizeLocaleTag(tag) {
  if (typeof tag !== "string") return null;
  const cleaned = tag.trim().replace(/_/g, "-").toLowerCase();
  if (!cleaned || cleaned.length > 35) return null;
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Build an ordered fallback list from a requested locale tag down to defaultLocale.
 * Example: "pt-BR" -> ["pt-br", "pt", "en"].
 *
 * @param {unknown} languageCode
 * @param {{ defaultLocale?: string, supportedLocales?: string[] }} [options]
 * @returns {string[]}
 */
export function resolveLocaleChain(languageCode, options = {}) {
  const defaultLocale = normalizeLocaleTag(options.defaultLocale ?? "en") || "en";
  const supported = Array.isArray(options.supportedLocales)
    ? new Set(options.supportedLocales.map(normalizeLocaleTag).filter(Boolean))
    : null;

  /** @type {string[]} */
  const candidates = [];
  const push = (tag) => {
    if (!tag) return;
    if (supported && !supported.has(tag)) return;
    if (!candidates.includes(tag)) candidates.push(tag);
  };

  const normalized = normalizeLocaleTag(languageCode);
  if (normalized) {
    const parts = normalized.split("-");
    for (let i = parts.length; i >= 1; i--) {
      push(parts.slice(0, i).join("-"));
    }
  }
  push(defaultLocale);

  if (candidates.length === 0 && supported && supported.size > 0) {
    const first = supported.values().next().value;
    if (first) candidates.push(first);
  }
  return candidates;
}

/**
 * Resolve best locale from a Telegram Update, Message, CallbackQuery, or User.
 *
 * @param {object | null | undefined} updateOrUser
 * @param {{ overrideLocale?: string, defaultLocale?: string, supportedLocales?: string[] }} [options]
 * @returns {string}
 */
export function resolveUserLocale(updateOrUser, options = {}) {
  const { overrideLocale, defaultLocale = "en", supportedLocales } = options;
  const userTag =
    overrideLocale ??
    updateOrUser?.from?.language_code ??
    updateOrUser?.message?.from?.language_code ??
    updateOrUser?.callback_query?.from?.language_code ??
    updateOrUser?.language_code ??
    null;

  const chain = resolveLocaleChain(userTag, { defaultLocale, supportedLocales });
  return chain[0] || normalizeLocaleTag(defaultLocale) || "en";
}

/**
 * Single-pass template interpolation that preserves escaping boundaries.
 *
 * @param {string} template
 * @param {Record<string, unknown>} [vars={}]
 * @param {{ mode?: 'html' | 'markdown_v2' | 'text', strictVars?: boolean }} [options]
 * @returns {string}
 */
export function interpolateTemplate(template, vars = {}, options = {}) {
  if (typeof template !== "string") {
    throw new Error("template must be a string");
  }
  const { mode = "html", strictVars = true } = options;
  if (mode !== "html" && mode !== "markdown_v2" && mode !== "text") {
    throw new Error(`unsupported interpolation mode: ${mode}`);
  }
  const safeVars = vars && typeof vars === "object" ? vars : {};

  return template.replace(PLACEHOLDER_RE, (_full, key) => {
    if (!Object.prototype.hasOwnProperty.call(safeVars, key) || safeVars[key] === undefined) {
      if (strictVars) {
        throw new Error(`Missing template variable: ${key}`);
      }
      return "";
    }

    const value = safeVars[key];
    if (isTrustedHtml(value)) {
      if (mode !== "html") {
        throw new Error(`trustedHtml value for '${key}' is only allowed in html mode`);
      }
      return /** @type {{ html: string }} */ (value).html;
    }

    if (mode === "html") {
      return escapeHtml(value);
    }
    if (mode === "markdown_v2") {
      return escapeMarkdownV2(value);
    }
    return value == null ? "" : String(value);
  });
}

/**
 * Create a localized message catalog with escaping-safe rendering.
 *
 * @param {object} config
 * @param {Record<string, Record<string, string | { one: string, other: string, zero?: string } | { mode?: 'html' | 'markdown_v2' | 'text', template?: string, one?: string, other?: string, zero?: string }>>} config.messages
 * @param {string} [config.defaultLocale='en']
 * @param {'html' | 'markdown_v2' | 'text'} [config.defaultMode='html']
 * @param {boolean} [config.strictVars=true]
 */
export function createMessageCatalog(config) {
  if (!config || !config.messages || typeof config.messages !== "object") {
    throw new Error("config.messages is required");
  }
  const defaultLocale = normalizeLocaleTag(config.defaultLocale ?? "en") || "en";
  const defaultMode = config.defaultMode ?? "html";
  const strictVars = config.strictVars ?? true;

  /** @type {Map<string, Record<string, unknown>>} */
  const catalog = new Map();
  for (const [rawLocale, entries] of Object.entries(config.messages)) {
    const loc = normalizeLocaleTag(rawLocale);
    if (!loc) throw new Error(`Invalid locale key: ${rawLocale}`);
    if (!entries || typeof entries !== "object") {
      throw new Error(`Messages for locale ${loc} must be an object`);
    }
    catalog.set(loc, entries);
  }
  if (!catalog.has(defaultLocale)) {
    throw new Error(`defaultLocale '${defaultLocale}' must exist in config.messages`);
  }

  const supportedLocales = [...catalog.keys()];

  /**
   * @param {string} key
   * @param {string} [locale]
   */
  function lookupEntry(key, locale) {
    const chain = resolveLocaleChain(locale, {
      defaultLocale,
      supportedLocales,
    });
    for (const candidate of chain) {
      const bundle = catalog.get(candidate);
      if (bundle && Object.prototype.hasOwnProperty.call(bundle, key)) {
        return { locale: candidate, entry: bundle[key] };
      }
    }
    return null;
  }

  /**
   * @param {string} key
   * @param {Record<string, unknown>} [vars]
   * @param {{ locale?: string, mode?: 'html' | 'markdown_v2' | 'text', strictVars?: boolean }} [opts]
   */
  function render(key, vars = {}, opts = {}) {
    if (typeof key !== "string" || !key) {
      throw new Error("message key is required");
    }
    const found = lookupEntry(key, opts.locale);
    if (!found) {
      throw new Error(`Unknown message key: ${key}`);
    }

    let entry = found.entry;
    let entryMode = opts.mode ?? defaultMode;

    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = /** @type {Record<string, unknown>} */ (entry);
      if (typeof obj.mode === "string") {
        entryMode = opts.mode ?? /** @type {'html' | 'markdown_v2' | 'text'} */ (obj.mode);
      }
      if (typeof obj.template === "string") {
        entry = obj.template;
      } else {
        entry = selectPluralForm(obj, vars?.count, found.locale);
      }
    }

    if (typeof entry !== "string") {
      throw new Error(`Invalid template entry for key ${key} in locale ${found.locale}`);
    }

    const text = interpolateTemplate(entry, vars, {
      mode: entryMode,
      strictVars: opts.strictVars ?? strictVars,
    });

    const parseMode =
      entryMode === "html"
        ? "HTML"
        : entryMode === "markdown_v2"
          ? "MarkdownV2"
          : undefined;

    return {
      text,
      locale: found.locale,
      mode: entryMode,
      parse_mode: parseMode,
    };
  }

  return {
    defaultLocale,
    supportedLocales,

    /** @param {string} key @param {string} [locale] */
    hasKey(key, locale) {
      return lookupEntry(key, locale) !== null;
    },

    render,

    /**
     * Render and return only the formatted text string.
     * @param {string} key
     * @param {Record<string, unknown>} [vars]
     * @param {{ locale?: string, mode?: 'html' | 'markdown_v2' | 'text', strictVars?: boolean }} [opts]
     */
    t(key, vars = {}, opts = {}) {
      return render(key, vars, opts).text;
    },

    /**
     * Render a Bot API sendMessage payload with matching parse_mode.
     * @param {number | string} chatId
     * @param {string} key
     * @param {Record<string, unknown>} [vars]
     * @param {{ locale?: string, mode?: 'html' | 'markdown_v2' | 'text', strictVars?: boolean, extra?: object }} [opts]
     */
    toSendMessage(chatId, key, vars = {}, opts = {}) {
      if (chatId == null || chatId === "") {
        throw new Error("chatId is required");
      }
      const rendered = render(key, vars, opts);
      return {
        chat_id: chatId,
        text: rendered.text,
        ...(rendered.parse_mode ? { parse_mode: rendered.parse_mode } : {}),
        ...(opts.extra || {}),
      };
    },
  };
}

/**
 * @param {Record<string, unknown>} forms
 * @param {unknown} count
 * @param {string} locale
 */
function selectPluralForm(forms, count, locale) {
  const num = Number(count);
  if (!Number.isFinite(num)) {
    throw new Error("Pluralized message requires numeric vars.count");
  }
  if (num === 0 && typeof forms.zero === "string") {
    return forms.zero;
  }
  let category = num === 1 ? "one" : "other";
  if (typeof Intl !== "undefined" && typeof Intl.PluralRules === "function") {
    try {
      category = new Intl.PluralRules(locale).select(num);
    } catch {
      category = num === 1 ? "one" : "other";
    }
  }
  if (typeof forms[category] === "string") {
    return /** @type {string} */ (forms[category]);
  }
  if (typeof forms.other === "string") {
    return forms.other;
  }
  throw new Error(`Missing 'other' plural form for locale ${locale}`);
}
