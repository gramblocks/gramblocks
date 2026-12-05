/**
 * Server-side start_param parsing for endpoints (ctx.initData.start_param).
 * Same rules as the browser module; kept separate so tgcloud has no web imports.
 */

export const START_PARAM_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

/**
 * @param {unknown} raw
 * @returns {{ ok: true, raw: string, kind: string, payload: string } | { ok: false, reason: string }}
 */
export function parseStartParam(raw) {
  if (raw == null || raw === "") {
    return { ok: false, reason: "empty" };
  }
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_string" };
  }
  if (!START_PARAM_PATTERN.test(raw)) {
    return { ok: false, reason: "invalid_charset_or_length" };
  }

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
      return { ok: true, raw, kind, payload: raw.slice(prefix.length) };
    }
  }
  const parts = raw.split("__");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { ok: true, raw, kind: parts[0], payload: parts[1] };
  }
  return { ok: true, raw, kind: "raw", payload: raw };
}

/**
 * @param {object} ctx Endpoint context
 * @returns {ReturnType<typeof parseStartParam>}
 */
export function parseStartParamFromCtx(ctx) {
  return parseStartParam(ctx?.initData?.start_param);
}
