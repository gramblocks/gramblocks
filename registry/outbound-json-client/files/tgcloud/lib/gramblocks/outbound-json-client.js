/**
 * Provider-neutral outbound HTTPS JSON adapter for Telegram Serverless.
 *
 * Enforces owner-configured HTTPS base URL, explicit host/method/path-prefix
 * allowlists, request/response byte limits, and bounded timeouts without
 * assuming global fetch, global URL, or hardcoded vendor endpoints.
 *
 * @see https://core.telegram.org/bots/serverless
 * @see https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
 */

const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const HARD_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const HARD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;

const SUPPORTED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
]);

/**
 * @typedef {(url: string, init: { method: string, headers: Record<string, string>, body?: string, signal?: unknown, redirect: "error" }) => Promise<{
 *   status: number,
 *   ok?: boolean,
 *   headers?: Record<string, string> | { get?: (name: string) => string | null },
 *   text?: () => Promise<string>,
 *   json?: () => Promise<unknown>,
 *   body?: { getReader?: () => { read: () => Promise<{ done: boolean, value?: Uint8Array }>, cancel?: () => Promise<void> } }
 * }>} FetchInjected
 */

/**
 * Validate and parse a trusted HTTPS base URL without relying on global URL.
 * Rejects non-HTTPS schemes, embedded credentials, query/hash, localhost,
 * internal suffixes, and IP literals.
 *
 * @param {string} baseUrl
 * @returns {{ origin: string, hostname: string, port: string | null, basePath: string }}
 */
export function parseTrustedHttpsBase(baseUrl) {
  if (typeof baseUrl !== "string") {
    throw new Error("baseUrl must be a string");
  }
  const trimmed = baseUrl.trim();
  if (!trimmed || trimmed.includes("@") || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    throw new Error("baseUrl must be a clean https:// origin with optional path");
  }
  const match = /^https:\/\/([^/:]+)(?::(\d{1,5}))?(\/[A-Za-z0-9._~/-]*)?$/i.exec(trimmed);
  if (!match || !trimmed.toLowerCase().startsWith("https://")) {
    throw new Error("baseUrl must use https:// with a valid hostname");
  }

  const hostname = match[1].toLowerCase();
  const port = match[2] === undefined ? null : String(Number(match[2]));
  const rawPath = match[3] ?? "";

  assertPublicHostname(hostname);

  if (port !== null) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("baseUrl port must be 1..65535");
    }
  }

  const basePath = rawPath === "/" ? "" : rawPath.replace(/\/+$/, "");
  if (basePath.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error("baseUrl path must not contain dot segments");
  }

  const origin = port && port !== "443" ? `https://${hostname}:${port}` : `https://${hostname}`;
  return { origin, hostname, port: port === "443" ? null : port, basePath };
}

/**
 * Validate a relative request path and prevent host override or traversal.
 * @param {string} path
 * @returns {string}
 */
export function normalizeRequestPath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new Error("path must be a relative path starting with '/'");
  }
  if (path.startsWith("//") || path.includes("\\") || path.includes("?") || path.includes("#") || /[\x00-\x1f\x7f]/.test(path)) {
    throw new Error("path contains disallowed characters or query/fragment delimiters");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(path)) {
    throw new Error("path must not contain a URL scheme");
  }
  const segments = path.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error("path must not contain '.' or '..' traversal segments");
    }
    if (/%2e/i.test(seg) || /%2f/i.test(seg) || /%5c/i.test(seg)) {
      throw new Error("path must not contain encoded traversal or slash sequences");
    }
  }
  return path;
}

/**
 * Create a bounded, provider-neutral outbound JSON client.
 *
 * @param {object} config
 * @param {string} config.baseUrl Owner-configured HTTPS base URL
 * @param {string[]} config.allowedHosts Non-empty explicit host allowlist (must include baseUrl hostname)
 * @param {string[]} config.allowedPathPrefixes Non-empty list of allowed path prefixes (e.g. ['/v1/'])
 * @param {FetchInjected} config.fetchInjected Explicitly injected fetch-compatible transport
 * @param {string[]} [config.allowedMethods=['GET', 'POST']]
 * @param {Record<string, string>} [config.headers]
 * @param {() => Promise<Record<string, string>> | Record<string, string>} [config.getHeaders]
 * @param {number} [config.maxRequestBytes=262144]
 * @param {number} [config.maxResponseBytes=1048576]
 * @param {number} [config.timeoutMs=10000]
 */
export function createOutboundJsonClient(config) {
  if (!config || typeof config !== "object") {
    throw new Error("config is required");
  }
  if (typeof config.fetchInjected !== "function") {
    throw new Error("fetchInjected transport is required (global fetch is never assumed)");
  }

  const base = parseTrustedHttpsBase(config.baseUrl);

  if (!Array.isArray(config.allowedHosts) || config.allowedHosts.length === 0) {
    throw new Error("allowedHosts must be a non-empty array");
  }
  const allowedHosts = new Set(
    config.allowedHosts.map((h) => {
      if (typeof h !== "string" || !h.trim()) throw new Error("invalid host in allowedHosts");
      const lower = h.trim().toLowerCase();
      assertPublicHostname(lower);
      return lower;
    }),
  );
  if (!allowedHosts.has(base.hostname)) {
    throw new Error(`baseUrl hostname ${base.hostname} must be explicitly included in allowedHosts`);
  }

  if (!Array.isArray(config.allowedPathPrefixes) || config.allowedPathPrefixes.length === 0) {
    throw new Error("allowedPathPrefixes must be a non-empty array");
  }
  const allowedPrefixes = config.allowedPathPrefixes.map((p) => normalizeRequestPath(p));

  const rawMethods = config.allowedMethods ?? ["GET", "POST"];
  if (!Array.isArray(rawMethods) || rawMethods.length === 0) {
    throw new Error("allowedMethods must be a non-empty array");
  }
  const allowedMethods = new Set(
    rawMethods.map((m) => {
      const upper = String(m).toUpperCase();
      if (!SUPPORTED_METHODS.has(upper)) {
        throw new Error(`unsupported HTTP method in allowedMethods: ${upper}`);
      }
      return upper;
    }),
  );

  const maxRequestBytes = clampInt(
    config.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    1,
    HARD_MAX_REQUEST_BYTES,
  );
  const maxResponseBytes = clampInt(
    config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    64,
    HARD_MAX_RESPONSE_BYTES,
  );
  const defaultTimeoutMs = clampInt(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 50, MAX_TIMEOUT_MS);

  const staticHeaders = sanitizeHeaders(config.headers);
  const getHeaders = typeof config.getHeaders === "function" ? config.getHeaders : null;
  const fetchInjected = config.fetchInjected;

  return {
    baseUrl: `${base.origin}${base.basePath}`,
    allowedHosts: [...allowedHosts],
    allowedPathPrefixes: [...allowedPrefixes],
    allowedMethods: [...allowedMethods],

    /**
     * Execute one bounded JSON request against an allowlisted path.
     *
     * @param {object} req
     * @param {string} req.method
     * @param {string} req.path Relative path (must match allowedPathPrefixes)
     * @param {Record<string, string | number | boolean | null | undefined>} [req.query]
     * @param {unknown} [req.body] JSON-serializable body
     * @param {Record<string, string>} [req.headers] Per-request non-forbidden headers
     * @param {number} [req.timeoutMs]
     * @returns {Promise<{
     *   ok: boolean,
     *   status: number | null,
     *   retryable: boolean,
     *   retryAfterSec: number | null,
     *   data?: unknown,
     *   byteLength?: number,
     *   reason?: string
     * }>}
     */
    async request(req) {
      const { method, path, query, body, headers: reqHeaders, timeoutMs } = req || {};
      const upperMethod = String(method || "").toUpperCase();
      if (!allowedMethods.has(upperMethod)) {
        return {
          ok: false,
          status: null,
          retryable: false,
          retryAfterSec: null,
          reason: `disallowed_method:${upperMethod || "empty"}`,
        };
      }

      let normalizedPath;
      try {
        normalizedPath = normalizeRequestPath(path);
      } catch (err) {
        return {
          ok: false,
          status: null,
          retryable: false,
          retryAfterSec: null,
          reason: err instanceof Error ? err.message : "invalid_path",
        };
      }

      if (!allowedPrefixes.some((prefix) => matchesPathPrefix(normalizedPath, prefix))) {
        return {
          ok: false,
          status: null,
          retryable: false,
          retryAfterSec: null,
          reason: "disallowed_path",
        };
      }

      if (!allowedHosts.has(base.hostname)) {
        return {
          ok: false,
          status: null,
          retryable: false,
          retryAfterSec: null,
          reason: "disallowed_host",
        };
      }

      let serializedBody;
      if (body !== undefined) {
        if (upperMethod === "GET") {
          return {
            ok: false,
            status: null,
            retryable: false,
            retryAfterSec: null,
            reason: "get_request_cannot_have_body",
          };
        }
        try {
          serializedBody = JSON.stringify(body);
        } catch {
          return {
            ok: false,
            status: null,
            retryable: false,
            retryAfterSec: null,
            reason: "unserializable_body",
          };
        }
        if (typeof serializedBody !== "string") {
          return {
            ok: false,
            status: null,
            retryable: false,
            retryAfterSec: null,
            reason: "unserializable_body",
          };
        }
        if (utf8ByteLength(serializedBody) > maxRequestBytes) {
          return {
            ok: false,
            status: null,
            retryable: false,
            retryAfterSec: null,
            reason: "request_body_too_large",
          };
        }
      }

      const queryString = buildQueryString(query);
      const targetUrl = `${base.origin}${base.basePath}${normalizedPath}${queryString}`;
      const effectiveTimeoutMs =
        timeoutMs !== undefined ? clampInt(timeoutMs, 50, MAX_TIMEOUT_MS) : defaultTimeoutMs;
      const expires = Date.now() + effectiveTimeoutMs;

      let dynamicHeaders;
      try {
        dynamicHeaders = getHeaders
          ? sanitizeHeaders(await raceWithTimeout(Promise.resolve(getHeaders()), effectiveTimeoutMs, () => {}))
          : {};
      } catch {
        return { ok: false, status: null, retryable: false, retryAfterSec: null, reason: "header_provider_error" };
      }
      const extraHeaders = sanitizeHeaders(reqHeaders);
      const mergedHeaders = {
        accept: "application/json",
        ...staticHeaders,
        ...dynamicHeaders,
        ...extraHeaders,
        ...(serializedBody !== undefined ? { "content-type": "application/json" } : {}),
      };

      const controller =
        typeof globalThis.AbortController === "function"
          ? new globalThis.AbortController()
          : null;

      let response;
      try {
        response = await raceWithTimeout(
          fetchInjected(targetUrl, {
            method: upperMethod,
            headers: mergedHeaders,
            redirect: "error",
            ...(serializedBody !== undefined ? { body: serializedBody } : {}),
            ...(controller ? { signal: controller.signal } : {}),
          }),
          Math.max(1, expires - Date.now()),
          () => controller?.abort?.(),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isTimeout = message === "request_timeout" || /abort|timeout/i.test(message);
        return {
          ok: false,
          status: null,
          retryable: true,
          retryAfterSec: null,
          reason: isTimeout ? "request_timeout" : "transport_error",
        };
      }

      if (!response || typeof response.status !== "number") {
        return {
          ok: false,
          status: null,
          retryable: true,
          retryAfterSec: null,
          reason: "invalid_response",
        };
      }

      if (response.redirected === true || (response.url && response.url !== targetUrl)) {
        return { ok: false, status: response.status, retryable: false, retryAfterSec: null, reason: "unexpected_response_url" };
      }

      const contentLengthHeader = readHeader(response.headers, "content-length");
      if (contentLengthHeader != null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxResponseBytes) {
          return {
            ok: false,
            status: response.status,
            retryable: false,
            retryAfterSec: null,
            reason: "response_too_large",
          };
        }
      }

      let rawText;
      try {
        rawText = await raceWithTimeout(
          readBoundedText(response, maxResponseBytes),
          Math.max(1, expires - Date.now()),
          () => controller?.abort?.(),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : "response_read_failed";
        return {
          ok: false,
          status: response.status,
          retryable: reason !== "response_too_large",
          retryAfterSec: null,
          reason,
        };
      }

      const byteLength = utf8ByteLength(rawText);
      let parsedData = null;
      if (rawText.trim().length > 0) {
        try {
          parsedData = JSON.parse(rawText);
        } catch {
          return {
            ok: false,
            status: response.status,
            retryable: response.status >= 500,
            retryAfterSec: null,
            byteLength,
            reason: "invalid_json_response",
          };
        }
      }

      if (response.status >= 200 && response.status < 300) {
        return {
          ok: true,
          status: response.status,
          retryable: false,
          retryAfterSec: null,
          data: parsedData,
          byteLength,
        };
      }

      const retryAfterSec = parseRetryAfter(readHeader(response.headers, "retry-after"));
      const retryable = response.status === 429 || response.status >= 500;
      return {
        ok: false,
        status: response.status,
        retryable,
        retryAfterSec,
        data: parsedData,
        byteLength,
        reason: `http_${response.status}`,
      };
    },
  };
}

/**
 * @param {string} path
 * @param {string} prefix
 */
function matchesPathPrefix(path, prefix) {
  if (prefix === "/") return true;
  if (path === prefix) return true;
  if (prefix.endsWith("/")) return path.startsWith(prefix);
  return path.startsWith(`${prefix}/`);
}

/**
 * Reject localhost, internal domains, and IPv4/IPv6 literals to mitigate SSRF.
 * @param {string} hostname
 */
function assertPublicHostname(hostname) {
  if (!hostname || hostname.length > 253) {
    throw new Error("invalid hostname");
  }
  if (hostname.includes("[") || hostname.includes("]")) {
    throw new Error("IPv6 literals are not allowed");
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".arpa")
  ) {
    throw new Error("local or internal hostnames are not allowed");
  }
  if (!hostname.includes(".")) {
    throw new Error("hostname must be a fully-qualified public domain");
  }
  const labels = hostname.split(".");
  // URL parsers treat numeric final labels as possible IPv4 literals,
  // including non-decimal and abbreviated spellings.
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1))) {
    throw new Error("IPv4/numeric host literals are not allowed");
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error(`invalid hostname label: ${label}`);
    }
  }
}

/**
 * @param {Record<string, string | number | boolean | null | undefined> | undefined} query
 */
function buildQueryString(query) {
  if (!query || typeof query !== "object") return "";
  const parts = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/**
 * @param {unknown} rawHeaders
 * @returns {Record<string, string>}
 */
function sanitizeHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return {};
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v == null) continue;
    const lower = String(k).trim().toLowerCase();
    if (!lower || !/^[a-z0-9-]+$/.test(lower)) {
      throw new Error(`invalid header name: ${k}`);
    }
    if (FORBIDDEN_HEADER_NAMES.has(lower)) {
      throw new Error(`forbidden header override: ${lower}`);
    }
    const val = String(v);
    if (/[\r\n\0]/.test(val)) {
      throw new Error(`invalid header value for ${lower}`);
    }
    out[lower] = val;
  }
  return out;
}

/**
 * @param {Record<string, string> | { get?: (k: string) => string | null } | undefined} headers
 * @param {string} name
 */
function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v);
  }
  return null;
}

/**
 * @param {string | null} val
 */
function parseRetryAfter(val) {
  if (!val) return null;
  const num = Number(val.trim());
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num);
  return null;
}

/**
 * @param {object} response
 * @param {number} maxBytes
 */
async function readBoundedText(response, maxBytes) {
  const reader = response.body && typeof response.body.getReader === "function"
    ? response.body.getReader()
    : null;

  if (reader) {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const bytes = chunk.value;
        if (bytes) {
          totalBytes += bytes.byteLength;
          if (totalBytes > maxBytes) {
            throw new Error("response_too_large");
          }
          text += decoder.decode(bytes, { stream: true });
        }
      }
      text += decoder.decode();
      return text;
    } finally {
      Promise.resolve(reader.cancel?.()).catch(() => {});
    }
  }

  if (typeof response.body?.[Symbol.asyncIterator] === "function") {
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    for await (const chunk of response.body) {
      bytes += typeof chunk === "string" ? utf8ByteLength(chunk) : chunk.byteLength;
      if (bytes > maxBytes) throw new Error("response_too_large");
      text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (utf8ByteLength(text) > maxBytes) {
      throw new Error("response_too_large");
    }
    return text;
  }

  if (typeof response.json === "function") {
    const text = JSON.stringify(await response.json());
    if (utf8ByteLength(text) > maxBytes) {
      throw new Error("response_too_large");
    }
    return text;
  }

  return "";
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {() => void} onTimeout
 * @returns {Promise<T>}
 */
function raceWithTimeout(promise, timeoutMs, onTimeout) {
  if (typeof setTimeout !== "function") {
    return promise;
  }
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        // Ignore abort hook errors.
      }
      reject(new Error("request_timeout"));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** @param {string} s */
function utf8ByteLength(s) {
  return new TextEncoder().encode(s).byteLength;
}

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clampInt(value, min, max) {
  if (!Number.isInteger(value)) {
    throw new Error(`Expected integer in ${min}..${max}`);
  }
  return Math.max(min, Math.min(max, value));
}
