/**
 * Telegram file intake validation and file_id / file_unique_id reuse cache.
 *
 * Validates inbound attachments (voice, audio, video, document, photo, etc.)
 * against Bot API getFile limits (20 MiB) and application policy before any
 * download or AI processing, and stores file_unique_id -> file_id mappings for
 * deduplication and zero-upload re-sending.
 *
 * getFile failures are BotApiError: the numeric code is `error.code` (the Bot
 * API error_code). `error_code` on the thrown value is only a fallback.
 * file_path is metadata. It is not a download URL and it is not a local path.
 * Bytes stay on the SDK boundary: api.getFileContent(file_id) or
 * api.getFileStream(file_id), both capped at 20 MiB. This module still calls
 * getFile as `apiInjected("getFile", { file_id })` and does not fetch the file.
 *
 * @see https://core.telegram.org/bots/api#getfile
 * @see https://core.telegram.org/bots/api#file
 * @see https://core.telegram.org/bots/serverless#the-sdk
 */

/** Standard Telegram Bot API getFile download limit (20 MiB). */
export const TELEGRAM_GETFILE_MAX_BYTES = 20 * 1024 * 1024;

const SUPPORTED_KINDS = Object.freeze([
  "voice",
  "audio",
  "video",
  "video_note",
  "document",
  "photo",
  "animation",
  "sticker",
]);

const KIND_TO_SEND_METHOD = Object.freeze({
  voice: { method: "sendVoice", field: "voice" },
  audio: { method: "sendAudio", field: "audio" },
  video: { method: "sendVideo", field: "video" },
  video_note: { method: "sendVideoNote", field: "video_note" },
  document: { method: "sendDocument", field: "document" },
  photo: { method: "sendPhoto", field: "photo" },
  animation: { method: "sendAnimation", field: "animation" },
  sticker: { method: "sendSticker", field: "sticker" },
});

const MAX_META_JSON_BYTES = 8192;

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} NormalizedMedia
 * @property {'voice' | 'audio' | 'video' | 'video_note' | 'document' | 'photo' | 'animation' | 'sticker'} kind
 * @property {string} fileId
 * @property {string} fileUniqueId
 * @property {number | null} fileSize
 * @property {string | null} mimeType
 * @property {string | null} fileName
 * @property {number | null} durationSec
 * @property {number | null} width
 * @property {number | null} height
 * @property {number | null} chatId
 * @property {number | null} messageId
 * @property {number | null} userId
 * @property {number | null} messageThreadId
 */

/**
 * Strip path traversal, control bytes, and unsafe characters from a file name.
 * @param {unknown} rawName
 * @param {number} [maxLen=128]
 * @returns {string | null}
 */
export function sanitizeFileName(rawName, maxLen = 128) {
  if (typeof rawName !== "string") return null;
  const cleaned = rawName.replace(/[\x00-\x1f\x7f]/g, "");
  const base = cleaned.split(/[/\\]/).pop() || "";
  const trimmed = base.replace(/^\.+/, "").trim().slice(0, maxLen);
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  return trimmed.replace(/[^A-Za-z0-9._ -]/g, "_");
}

/**
 * Extract a normalized attachment descriptor from a Telegram Message.
 * Picks the largest PhotoSize for message.photo.
 *
 * @param {object} message
 * @param {{ allowedKinds?: string[] }} [options]
 * @returns {{ ok: true, media: NormalizedMedia } | { ok: false, reason: string }}
 */
export function extractMediaAttachment(message, options = {}) {
  if (!message || typeof message !== "object") {
    return { ok: false, reason: "missing_message" };
  }

  const kindsToCheck = Array.isArray(options.allowedKinds)
    ? options.allowedKinds.filter((k) => SUPPORTED_KINDS.includes(k))
    : SUPPORTED_KINDS;

  let chosenKind = null;
  let obj = null;

  for (const kind of kindsToCheck) {
    if (kind === "photo") {
      if (Array.isArray(message.photo) && message.photo.length > 0) {
        chosenKind = "photo";
        obj = pickLargestPhoto(message.photo);
        break;
      }
    } else if (message[kind] && typeof message[kind] === "object") {
      chosenKind = kind;
      obj = message[kind];
      break;
    }
  }

  if (!chosenKind || !obj) {
    return { ok: false, reason: "no_supported_media" };
  }
  if (typeof obj.file_id !== "string" || !obj.file_id) {
    return { ok: false, reason: "missing_file_id" };
  }
  if (typeof obj.file_unique_id !== "string" || !obj.file_unique_id) {
    return { ok: false, reason: "missing_file_unique_id" };
  }

  const fileName = sanitizeFileName(obj.file_name);
  const mimeType =
    typeof obj.mime_type === "string" && obj.mime_type.trim()
      ? obj.mime_type.trim().toLowerCase()
      : null;

  /** @type {NormalizedMedia} */
  const media = {
    kind: /** @type {NormalizedMedia['kind']} */ (chosenKind),
    fileId: obj.file_id,
    fileUniqueId: obj.file_unique_id,
    fileSize: Number.isFinite(obj.file_size) ? Number(obj.file_size) : null,
    mimeType,
    fileName,
    durationSec: Number.isFinite(obj.duration) ? Number(obj.duration) : null,
    width: Number.isFinite(obj.width) ? Number(obj.width) : null,
    height: Number.isFinite(obj.height) ? Number(obj.height) : null,
    chatId: Number.isInteger(message.chat?.id) ? message.chat.id : null,
    messageId: Number.isInteger(message.message_id) ? message.message_id : null,
    userId: Number.isInteger(message.from?.id) ? message.from.id : null,
    messageThreadId: Number.isInteger(message.message_thread_id)
      ? message.message_thread_id
      : null,
  };

  return { ok: true, media };
}

/**
 * Validate normalized media against Bot API and app policy constraints.
 *
 * @param {NormalizedMedia} media
 * @param {object} [policy]
 * @param {string[]} [policy.allowedKinds]
 * @param {string[]} [policy.allowedMimeTypes] Exact MIME or prefix like 'audio/*' / 'audio/'
 * @param {string[]} [policy.allowedExtensions] E.g. ['.ogg', '.mp3', '.pdf']
 * @param {number} [policy.minBytes=1]
 * @param {number} [policy.maxBytes=20971520]
 * @param {boolean} [policy.requireFileSize=false]
 * @param {number} [policy.maxDurationSec]
 * @returns {{ valid: true, media: NormalizedMedia } | { valid: false, code: string, reason: string }}
 */
export function validateMediaIntake(media, policy = {}) {
  if (!media || typeof media !== "object" || !media.fileId || !media.fileUniqueId) {
    return { valid: false, code: "invalid_media", reason: "media descriptor is incomplete" };
  }

  const {
    allowedKinds,
    allowedMimeTypes,
    allowedExtensions,
    minBytes = 1,
    maxBytes = TELEGRAM_GETFILE_MAX_BYTES,
    requireFileSize = false,
    maxDurationSec,
  } = policy;

  if (Array.isArray(allowedKinds) && !allowedKinds.includes(media.kind)) {
    return {
      valid: false,
      code: "disallowed_kind",
      reason: `media kind ${media.kind} is not allowed`,
    };
  }

  if (media.fileSize == null) {
    if (requireFileSize) {
      return { valid: false, code: "missing_file_size", reason: "file_size is required" };
    }
  } else {
    if (media.fileSize < minBytes) {
      return {
        valid: false,
        code: "file_too_small",
        reason: `file_size ${media.fileSize} is below minimum ${minBytes}`,
      };
    }
    if (media.fileSize > maxBytes) {
      return {
        valid: false,
        code: "file_too_large",
        reason: `file_size ${media.fileSize} exceeds maximum ${maxBytes}`,
      };
    }
  }

  if (
    maxDurationSec != null &&
    media.durationSec != null &&
    media.durationSec > maxDurationSec
  ) {
    return {
      valid: false,
      code: "duration_exceeded",
      reason: `duration ${media.durationSec}s exceeds maximum ${maxDurationSec}s`,
    };
  }

  if (Array.isArray(allowedMimeTypes) && allowedMimeTypes.length > 0) {
    if (!media.mimeType || !matchesMimeAllowlist(media.mimeType, allowedMimeTypes)) {
      return {
        valid: false,
        code: "disallowed_mime",
        reason: `mime_type ${media.mimeType ?? "none"} is not allowed`,
      };
    }
  }

  if (Array.isArray(allowedExtensions) && allowedExtensions.length > 0) {
    const ext = extractExtension(media.fileName);
    const normalizedAllowed = allowedExtensions.map((e) =>
      e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`,
    );
    if (!ext || !normalizedAllowed.includes(ext)) {
      return {
        valid: false,
        code: "disallowed_extension",
        reason: `file extension ${ext ?? "none"} is not allowed`,
      };
    }
  }

  return { valid: true, media };
}

/**
 * Call Bot API getFile and validate the returned file_path and file_size.
 *
 * The only Bot API method this calls is getFile: `apiInjected("getFile", { file_id })`.
 * It does not call getFileContent, getFileStream, or fetch, and it does not
 * build `https://api.telegram.org/file/bot<token>/<file_path>`.
 *
 * A downloadable file_path is a relative Telegram path of at most 512 characters:
 * segments of `[A-Za-z0-9_-]` separated by `/`, no empty segment, no `.` or `..`,
 * no scheme, query, or backslash. file_size, when present, must be <= maxBytes
 * (default 20 MiB, the getFile ceiling). A missing file_path is `invalid_file_path`
 * because the file is outside that download boundary.
 *
 * On failure, `code` and `error_code` are both `BotApiError.code` when that
 * property is a finite number, otherwise a finite `error_code` on the thrown
 * value. `reason` is `description`, then `message`.
 *
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {string} options.fileId
 * @param {number} [options.maxBytes=20971520]
 */
export async function resolveTelegramFile(options) {
  const { apiInjected, fileId, maxBytes = TELEGRAM_GETFILE_MAX_BYTES } = options || {};
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  if (typeof fileId !== "string" || !fileId) {
    return { ok: false, reason: "missing_file_id" };
  }

  let file;
  try {
    file = /** @type {{ file_id?: string, file_unique_id?: string, file_size?: number, file_path?: string }} */ (
      await apiInjected("getFile", { file_id: fileId })
    );
  } catch (error) {
    const err = /** @type {{ code?: number, error_code?: number, description?: string, message?: string, method?: string }} */ (
      error && typeof error === "object" ? error : {}
    );
    const code = Number.isFinite(err.code)
      ? Number(err.code)
      : Number.isFinite(err.error_code)
        ? Number(err.error_code)
        : null;
    return {
      ok: false,
      reason: err.description || err.message || "get_file_failed",
      code,
      error_code: code,
      ...(typeof err.method === "string" && err.method ? { method: err.method } : {}),
    };
  }

  if (!file || typeof file.file_path !== "string" || !isSafeRelativeFilePath(file.file_path)) {
    return { ok: false, reason: "invalid_file_path" };
  }

  const size = Number.isFinite(file.file_size) ? Number(file.file_size) : null;
  if (size != null && size > maxBytes) {
    return { ok: false, reason: "file_too_large" };
  }

  return {
    ok: true,
    fileId: typeof file.file_id === "string" ? file.file_id : fileId,
    fileUniqueId: typeof file.file_unique_id === "string" ? file.file_unique_id : null,
    filePath: file.file_path,
    fileSize: size,
  };
}

/**
 * Persist or refresh a media asset keyed by file_unique_id so subsequent uploads
 * of the same content reuse cached metadata and the latest file_id.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {NormalizedMedia} options.media
 * @param {number | null} [options.ownerUserId=null]
 * @param {Record<string, unknown>} [options.meta={}]
 * @param {boolean} [options.mergeMeta=true]
 * @param {number} [options.now]
 */
export async function recordMediaAsset(options) {
  const {
    db,
    media,
    ownerUserId = null,
    meta = {},
    mergeMeta = true,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  if (!media?.fileUniqueId || !media?.fileId || !media?.kind) {
    throw new Error("media with fileUniqueId, fileId, and kind is required");
  }

  let nextMeta = isPlainObject(meta) ? { ...meta } : {};
  if (mergeMeta) {
    const existing = await db.get(
      `SELECT meta_json FROM gb_media_assets WHERE file_unique_id = :uid`,
      { ":uid": media.fileUniqueId },
    );
    if (existing?.meta_json) {
      const prevMeta = JSON.parse(String(existing.meta_json));
      nextMeta = { ...prevMeta, ...nextMeta };
    }
  }

  const metaJson = JSON.stringify(nextMeta);
  if (new TextEncoder().encode(metaJson).byteLength > MAX_META_JSON_BYTES) {
    throw new Error(`meta exceeds ${MAX_META_JSON_BYTES} bytes`);
  }

  const res = await db.run(
    `INSERT INTO gb_media_assets (
       file_unique_id, file_id, kind, mime_type, file_name, file_size,
       duration_sec, width, height, owner_user_id, meta_json, reuse_count,
       created_at, updated_at
     ) VALUES (
       :uid, :fid, :kind, :mime, :fname, :fsize,
       :dur, :w, :h, :owner, :meta, 1, :now, :now
     )
     ON CONFLICT(file_unique_id) DO UPDATE SET
       file_id = excluded.file_id,
       mime_type = COALESCE(excluded.mime_type, gb_media_assets.mime_type),
       file_name = COALESCE(excluded.file_name, gb_media_assets.file_name),
       file_size = COALESCE(excluded.file_size, gb_media_assets.file_size),
       owner_user_id = COALESCE(gb_media_assets.owner_user_id, excluded.owner_user_id),
       meta_json = excluded.meta_json,
       reuse_count = gb_media_assets.reuse_count + 1,
       updated_at = excluded.updated_at
     RETURNING file_unique_id, file_id, kind, reuse_count, owner_user_id, meta_json`,
    {
      ":uid": media.fileUniqueId,
      ":fid": media.fileId,
      ":kind": media.kind,
      ":mime": media.mimeType ?? null,
      ":fname": media.fileName ?? null,
      ":fsize": media.fileSize ?? null,
      ":dur": media.durationSec ?? null,
      ":w": media.width ?? null,
      ":h": media.height ?? null,
      ":owner": ownerUserId ?? media.userId ?? null,
      ":meta": metaJson,
      ":now": now,
    },
  );

  const row = res.rows[0];
  const reuseCount = Number(row.reuse_count);
  return {
    fileUniqueId: String(row.file_unique_id),
    fileId: String(row.file_id),
    kind: String(row.kind),
    reuseCount,
    reused: reuseCount > 1,
    ownerUserId: row.owner_user_id == null ? null : Number(row.owner_user_id),
    meta: JSON.parse(String(row.meta_json)),
  };
}

/**
 * Look up a previously seen media asset by file_unique_id.
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.fileUniqueId
 */
export async function findReusableMedia(options) {
  const { db, fileUniqueId } = options || {};
  assertDb(db);
  if (typeof fileUniqueId !== "string" || !fileUniqueId) return null;

  const row = await db.get(
    `SELECT file_unique_id, file_id, kind, mime_type, file_name, file_size,
            duration_sec, width, height, owner_user_id, meta_json, reuse_count,
            created_at, updated_at
     FROM gb_media_assets
     WHERE file_unique_id = :uid`,
    { ":uid": fileUniqueId },
  );
  if (!row) return null;

  return {
    fileUniqueId: String(row.file_unique_id),
    fileId: String(row.file_id),
    kind: /** @type {NormalizedMedia['kind']} */ (String(row.kind)),
    mimeType: row.mime_type == null ? null : String(row.mime_type),
    fileName: row.file_name == null ? null : String(row.file_name),
    fileSize: row.file_size == null ? null : Number(row.file_size),
    durationSec: row.duration_sec == null ? null : Number(row.duration_sec),
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    ownerUserId: row.owner_user_id == null ? null : Number(row.owner_user_id),
    meta: JSON.parse(String(row.meta_json)),
    reuseCount: Number(row.reuse_count),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Build a Bot API send* call descriptor using a cached file_id (no upload).
 *
 * Caption semantics:
 * - `caption` is sent as plain text. `parseMode` does not apply to it.
 * - `parseMode` (`'HTML'` or `'MarkdownV2'`) is set only when `trustedCaption`
 *   is exactly `true`. That flag is the caller stating this caption string is
 *   trusted markup, not untrusted user text.
 * - `captionEntities`, when a usable entity list, is attached instead of
 *   parse_mode. Entities are ignored when `trustedCaption` is true, because
 *   Telegram rejects `parse_mode` together with `caption_entities`.
 * - `parseMode` without `trustedCaption: true` does not set `parse_mode`.
 *
 * @param {{ kind: string, fileId: string }} asset
 * @param {object} options
 * @param {number | string} options.chatId
 * @param {string} [options.caption]
 * @param {'HTML' | 'MarkdownV2'} [options.parseMode]
 * @param {boolean} [options.trustedCaption]
 * @param {object[]} [options.captionEntities]
 * @param {number} [options.messageThreadId]
 * @param {boolean} [options.protectContent]
 * @param {boolean} [options.disableNotification]
 */
export function buildReuseSendPayload(asset, options) {
  const spec = asset && KIND_TO_SEND_METHOD[asset.kind];
  if (!spec || typeof asset.fileId !== "string" || !asset.fileId) {
    throw new Error("asset with valid kind and fileId is required");
  }
  const {
    chatId,
    caption,
    parseMode,
    trustedCaption = false,
    captionEntities,
    messageThreadId,
    protectContent,
    disableNotification,
  } = options || {};
  if (chatId == null || chatId === "") {
    throw new Error("chatId is required");
  }
  if (trustedCaption === true && parseMode != null && parseMode !== "HTML" && parseMode !== "MarkdownV2") {
    throw new Error("parseMode must be HTML or MarkdownV2");
  }

  /** @type {Record<string, unknown>} */
  const params = {
    chat_id: chatId,
    [spec.field]: asset.fileId,
  };
  if (typeof caption === "string" && asset.kind !== "sticker" && asset.kind !== "video_note") {
    params.caption = caption;
    if (trustedCaption === true && (parseMode === "HTML" || parseMode === "MarkdownV2")) {
      params.parse_mode = parseMode;
    } else {
      const entities = usableCaptionEntities(caption, captionEntities);
      if (entities) params.caption_entities = entities;
    }
  }
  if (Number.isInteger(messageThreadId)) params.message_thread_id = messageThreadId;
  if (typeof protectContent === "boolean") params.protect_content = protectContent;
  if (typeof disableNotification === "boolean") params.disable_notification = disableNotification;

  return { method: spec.method, params };
}

/** @param {Array<{ file_id?: string, file_size?: number, width?: number, height?: number }>} photos */
function pickLargestPhoto(photos) {
  let best = null;
  let bestScore = -1;
  for (const p of photos) {
    if (!p || typeof p.file_id !== "string" || !p.file_id) continue;
    const score =
      typeof p.file_size === "number"
        ? p.file_size
        : (Number(p.width) || 0) * (Number(p.height) || 0);
    if (score >= bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

/**
 * @param {string} mimeType
 * @param {string[]} allowlist
 */
function matchesMimeAllowlist(mimeType, allowlist) {
  const lower = mimeType.toLowerCase();
  for (const entry of allowlist) {
    const pattern = String(entry).trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (lower.startsWith(prefix)) return true;
    } else if (pattern.endsWith("/")) {
      if (lower.startsWith(pattern)) return true;
    } else if (lower === pattern) {
      return true;
    }
  }
  return false;
}

/** @param {string | null} fileName */
function extractExtension(fileName) {
  if (!fileName) return null;
  const idx = fileName.lastIndexOf(".");
  if (idx <= 0 || idx === fileName.length - 1) return null;
  return fileName.slice(idx).toLowerCase();
}

/**
 * Relative getFile path. The SDK downloads by file_id, so this only accepts the
 * path shape Telegram returns: no URL, no absolute path, no traversal.
 * @param {string} filePath
 */
function isSafeRelativeFilePath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.length > 512) return false;
  return /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(filePath);
}

/**
 * @param {string | null | undefined} caption
 * @param {unknown} raw
 * @returns {object[] | null}
 */
function usableCaptionEntities(caption, raw) {
  if (typeof caption !== "string" || caption.length === 0 || !Array.isArray(raw)) return null;
  /** @type {object[]} */
  const kept = [];
  for (const entity of raw) {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) continue;
    const source = /** @type {Record<string, unknown>} */ (entity);
    const type = source.type;
    const offset = source.offset;
    const length = source.length;
    if (typeof type !== "string" || !/^[a-z0-9_]{1,32}$/i.test(type)) continue;
    if (!Number.isInteger(offset) || offset < 0) continue;
    if (!Number.isInteger(length) || length < 1) continue;
    if (offset + length > caption.length) continue;
    /** @type {Record<string, unknown>} */
    const clean = { type, offset, length };
    if (typeof source.url === "string" && source.url.length > 0 && source.url.length <= 2048) {
      clean.url = source.url;
    }
    kept.push(clean);
    if (kept.length === 100) break;
  }
  return kept.length > 0 ? kept : null;
}

/** @param {unknown} v */
function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}
