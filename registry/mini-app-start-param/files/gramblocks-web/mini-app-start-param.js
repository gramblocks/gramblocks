/**
 * startapp / startattach attribution parsing for Mini Apps.
 *
 * Values come from initDataUnsafe.start_param or the tgWebAppStartParam query
 * parameter. They are untrusted UI/analytics hints — never authorization.
 */

/** Telegram start_param alphabet for Bot API deep links / startapp payloads. */
export const START_PARAM_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {unknown} raw
 * @returns {{ ok: true, raw: string } | { ok: false, reason: string }}
 */
export function validateStartParam(raw) {
  if (raw == null || raw === "") {
    return { ok: false, reason: "empty" };
  }
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_string" };
  }
  if (!START_PARAM_PATTERN.test(raw)) {
    return { ok: false, reason: "invalid_charset_or_length" };
  }
  return { ok: true, raw };
}

/**
 * Read tgWebAppStartParam from a query string (`?a=1&tgWebAppStartParam=ref_x`).
 *
 * @param {string} [search]
 * @returns {string | null}
 */
export function startParamFromSearch(search) {
  if (typeof search !== "string" || search.length === 0) {
    return null;
  }
  const query = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(query);
  const value = params.get("tgWebAppStartParam");
  return value && value.length > 0 ? value : null;
}

/**
 * Structured attribution for common `key_value` / `key__value` launch payloads.
 *
 * @typedef {object} StartAttribution
 * @property {string | null} raw
 * @property {boolean} valid
 * @property {string} [reason]
 * @property {string} [kind] e.g. ref | campaign | invite | raw
 * @property {string} [payload] Remainder after a recognized prefix
 * @property {'initData' | 'query' | 'explicit' | null} source
 */

/**
 * @param {string} raw
 * @returns {Omit<StartAttribution, 'source' | 'raw' | 'valid'>}
 */
export function interpretStartParam(raw) {
  const prefixes = [
    ["ref_", "ref"],
    ["ref-", "ref"],
    ["c_", "campaign"],
    ["camp_", "campaign"],
    ["inv_", "invite"],
    ["invite_", "invite"],
  ];
  for (const [prefix, kind] of prefixes) {
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return { kind, payload: raw.slice(prefix.length) };
    }
  }
  const parts = raw.split("__");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { kind: parts[0], payload: parts[1] };
  }
  return { kind: "raw", payload: raw };
}

/**
 * @param {object} [options]
 * @param {object} [options.initDataUnsafe] Telegram.WebApp.initDataUnsafe
 * @param {string} [options.search] location.search
 * @param {string} [options.explicit] Override raw value (tests / SSR)
 * @returns {StartAttribution}
 */
export function resolveStartAttribution(options = {}) {
  /** @type {{ value: string | null, source: StartAttribution['source'] }} */
  let found = { value: null, source: null };

  if (typeof options.explicit === "string") {
    found = { value: options.explicit, source: "explicit" };
  } else if (
    options.initDataUnsafe &&
    typeof options.initDataUnsafe.start_param === "string" &&
    options.initDataUnsafe.start_param.length > 0
  ) {
    found = {
      value: options.initDataUnsafe.start_param,
      source: "initData",
    };
  } else {
    const fromQuery = startParamFromSearch(options.search);
    if (fromQuery) {
      found = { value: fromQuery, source: "query" };
    }
  }

  if (!found.value) {
    return { raw: null, valid: false, reason: "missing", source: null };
  }

  const check = validateStartParam(found.value);
  if (!check.ok) {
    return {
      raw: found.value,
      valid: false,
      reason: check.reason,
      source: found.source,
    };
  }

  return {
    raw: check.raw,
    valid: true,
    source: found.source,
    ...interpretStartParam(check.raw),
  };
}
