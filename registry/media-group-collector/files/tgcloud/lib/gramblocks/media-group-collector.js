/**
 * Topic-aware media-group collector for Telegram Serverless bots.
 *
 * Telegram delivers each item in an album (media_group_id) as a separate Message
 * update. In serverless handlers without durable in-memory timers, items must be
 * buffered safely in SQLite and flushed explicitly once ready.
 *
 * Admission is one INSERT…SELECT statement. A pre-read of the item or pending-group
 * count is not authoritative: SQLite applies the capacity and flushed-group
 * predicates to the same snapshot as the write, so parallel collectors cannot
 * pass a stale limit and a flush cannot be followed by a late collecting row.
 *
 * Captions stored from updates are plain text. buildInputMediaAlbum attaches
 * caption_entities when the update had them. It sets parse_mode only for
 * options.trustedCaption, an explicit trusted string supplied by the caller.
 *
 * @see https://core.telegram.org/bots/api#message
 * @see https://core.telegram.org/bots/api#sendmediagroup
 */

const MAX_TELEGRAM_ALBUM_ITEMS = 10;
const DEFAULT_MAX_PENDING_GROUPS_PER_CHAT = 25;
const DEFAULT_MAX_CAPTION_LENGTH = 1024;
const MAX_META_JSON_BYTES = 4096;
const PARSE_MODES = new Set(["HTML", "MarkdownV2"]);

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} CollectedMediaItem
 * @property {number} id
 * @property {number} chatId
 * @property {number | null} messageThreadId
 * @property {number} threadKey
 * @property {string} mediaGroupId
 * @property {number} messageId
 * @property {number | null} userId
 * @property {'photo' | 'video' | 'audio' | 'document'} mediaKind
 * @property {string} fileId
 * @property {string | null} fileUniqueId
 * @property {string | null} caption
 * @property {object[] | null} captionEntities
 * @property {object} meta
 * @property {'collecting' | 'flushed'} status
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * Normalize optional message_thread_id into a non-null integer key (0 for main/general).
 * @param {number | null | undefined} messageThreadId
 * @returns {number}
 */
export function normalizeThreadKey(messageThreadId) {
  if (messageThreadId == null) return 0;
  if (!Number.isInteger(messageThreadId) || messageThreadId < 0) {
    throw new Error("messageThreadId must be a non-negative integer or null");
  }
  return messageThreadId;
}

/**
 * Pick the largest PhotoSize entry from Message.photo.
 * @param {Array<{ file_id?: string, file_unique_id?: string, width?: number, height?: number, file_size?: number }>} photos
 */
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
 * Extract normalized album item fields from a Telegram Message payload.
 * @param {object} message
 * @param {{ maxCaptionLength?: number }} [options]
 * @returns {{ ok: true, item: object } | { ok: false, reason: string }}
 */
export function extractMediaGroupItem(message, options = {}) {
  const maxCaptionLength = clampInt(
    options.maxCaptionLength ?? DEFAULT_MAX_CAPTION_LENGTH,
    1,
    4096,
  );

  if (!message || typeof message !== "object") {
    return { ok: false, reason: "missing_message" };
  }
  if (typeof message.media_group_id !== "string" || !message.media_group_id) {
    return { ok: false, reason: "missing_media_group_id" };
  }
  if (message.media_group_id.length > 128) {
    return { ok: false, reason: "invalid_media_group_id" };
  }
  const chatId = message.chat?.id;
  if (!Number.isInteger(chatId)) {
    return { ok: false, reason: "missing_chat_id" };
  }
  if (!Number.isInteger(message.message_id) || message.message_id <= 0) {
    return { ok: false, reason: "missing_message_id" };
  }

  let threadKey = 0;
  if (message.message_thread_id != null) {
    if (!Number.isInteger(message.message_thread_id) || message.message_thread_id < 0) {
      return { ok: false, reason: "invalid_thread_id" };
    }
    threadKey = message.message_thread_id;
  }

  let mediaKind = null;
  let mediaObj = null;
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    mediaKind = "photo";
    mediaObj = pickLargestPhoto(message.photo);
  } else if (message.video && typeof message.video.file_id === "string") {
    mediaKind = "video";
    mediaObj = message.video;
  } else if (message.audio && typeof message.audio.file_id === "string") {
    mediaKind = "audio";
    mediaObj = message.audio;
  } else if (message.document && typeof message.document.file_id === "string") {
    mediaKind = "document";
    mediaObj = message.document;
  }

  if (!mediaKind || !mediaObj || typeof mediaObj.file_id !== "string" || !mediaObj.file_id) {
    return { ok: false, reason: "unsupported_media_type" };
  }

  const rawCaption = typeof message.caption === "string" ? message.caption : null;
  const caption = rawCaption != null ? rawCaption.slice(0, maxCaptionLength) : null;
  const captionEntities = usableCaptionEntities(caption, message.caption_entities);

  const meta = {
    width: typeof mediaObj.width === "number" ? mediaObj.width : undefined,
    height: typeof mediaObj.height === "number" ? mediaObj.height : undefined,
    duration: typeof mediaObj.duration === "number" ? mediaObj.duration : undefined,
    fileSize: typeof mediaObj.file_size === "number" ? mediaObj.file_size : undefined,
    mimeType: typeof mediaObj.mime_type === "string" ? mediaObj.mime_type : undefined,
    fileName: typeof mediaObj.file_name === "string" ? mediaObj.file_name.slice(0, 128) : undefined,
  };

  return {
    ok: true,
    item: {
      chatId,
      threadKey,
      messageThreadId: threadKey > 0 ? threadKey : null,
      mediaGroupId: message.media_group_id,
      messageId: message.message_id,
      userId: Number.isInteger(message.from?.id) ? message.from.id : null,
      mediaKind,
      fileId: mediaObj.file_id,
      fileUniqueId:
        typeof mediaObj.file_unique_id === "string" ? mediaObj.file_unique_id : null,
      caption,
      captionEntities,
      meta,
    },
  };
}

/**
 * Buffer one media-group message with bounded writes and duplicate-update idempotency.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.message
 * @param {number} [options.maxItemsPerGroup=10] Bounded 1..10 (Bot API album limit)
 * @param {number} [options.maxPendingGroupsPerChat=25] Bounded 1..100
 * @param {number} [options.maxCaptionLength=1024]
 * @param {number} [options.now]
 * @returns {Promise<{ collected: boolean, deduplicated?: boolean, reason?: string, itemCount?: number, threadKey?: number, mediaGroupId?: string }>}
 *
 * A new message is admitted only when this statement's own snapshot shows the
 * group is still entirely `collecting`, the group has fewer than maxItemsPerGroup
 * rows, and a brand-new group still fits under maxPendingGroupsPerChat.
 * Re-delivery of the same message id is `deduplicated` and does not change the row.
 * Failure reasons are `already_flushed`, `group_item_limit`, or
 * `chat_pending_group_limit` (then `not_admitted` if the snapshot moved again
 * before it could be classified).
 */
export async function collectMediaGroupItem(options) {
  const {
    db,
    message,
    maxItemsPerGroup = MAX_TELEGRAM_ALBUM_ITEMS,
    maxPendingGroupsPerChat = DEFAULT_MAX_PENDING_GROUPS_PER_CHAT,
    maxCaptionLength = DEFAULT_MAX_CAPTION_LENGTH,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  const itemLimit = clampInt(maxItemsPerGroup, 1, MAX_TELEGRAM_ALBUM_ITEMS);
  const groupLimit = clampInt(maxPendingGroupsPerChat, 1, 100);

  const extracted = extractMediaGroupItem(message, { maxCaptionLength });
  if (!extracted.ok) {
    return { collected: false, reason: extracted.reason };
  }
  const item = extracted.item;

  const metaJson = JSON.stringify(item.meta);
  if (new TextEncoder().encode(metaJson).byteLength > MAX_META_JSON_BYTES) {
    return { collected: false, reason: "meta_too_large" };
  }

  const params = {
    ":chat_id": item.chatId,
    ":thread_key": item.threadKey,
    ":mg_id": item.mediaGroupId,
    ":msg_id": item.messageId,
    ":user_id": item.userId,
    ":media_kind": item.mediaKind,
    ":file_id": item.fileId,
    ":file_unique_id": item.fileUniqueId,
    ":caption": item.caption,
    ":caption_entities_json": item.captionEntities
      ? JSON.stringify(item.captionEntities)
      : null,
    ":meta_json": metaJson,
    ":now": now,
    ":item_limit": itemLimit,
    ":group_limit": groupLimit,
  };

  // Predicates and the write share one statement. SQLite's write lock makes
  // this the admission decision for competing isolates.
  const inserted = await db.run(
    `INSERT INTO gb_media_group_items (
       chat_id, thread_key, media_group_id, message_id, user_id, media_kind,
       file_id, file_unique_id, caption, caption_entities_json, meta_json,
       status, created_at, updated_at
     )
     SELECT
       :chat_id, :thread_key, :mg_id, :msg_id, :user_id, :media_kind,
       :file_id, :file_unique_id, :caption, :caption_entities_json, :meta_json,
       'collecting', :now, :now
     WHERE (
       SELECT COUNT(*) FROM gb_media_group_items
       WHERE chat_id = :chat_id AND thread_key = :thread_key
         AND media_group_id = :mg_id AND status = 'flushed'
     ) = 0
     AND (
       SELECT COUNT(*) FROM gb_media_group_items
       WHERE chat_id = :chat_id AND thread_key = :thread_key
         AND media_group_id = :mg_id
     ) < :item_limit
     AND (
       (
         SELECT COUNT(*) FROM gb_media_group_items
         WHERE chat_id = :chat_id AND thread_key = :thread_key
           AND media_group_id = :mg_id AND status = 'collecting'
       ) > 0
       OR (
         SELECT COUNT(DISTINCT media_group_id) FROM gb_media_group_items
         WHERE chat_id = :chat_id AND thread_key = :thread_key AND status = 'collecting'
       ) < :group_limit
     )
     ON CONFLICT(chat_id, thread_key, media_group_id, message_id) DO NOTHING
     RETURNING id`,
    params,
  );

  const admitted = inserted.rowsAffected > 0 && Array.isArray(inserted.rows) && inserted.rows.length > 0;
  const groupParams = {
    ":chat_id": item.chatId,
    ":thread_key": item.threadKey,
    ":mg_id": item.mediaGroupId,
    ":msg_id": item.messageId,
  };
  if (!admitted) {
    const diag = await db.get(
      `SELECT
         (SELECT id FROM gb_media_group_items
           WHERE chat_id = :chat_id AND thread_key = :thread_key
             AND media_group_id = :mg_id AND message_id = :msg_id) AS existing_id,
         (SELECT COUNT(*) FROM gb_media_group_items
           WHERE chat_id = :chat_id AND thread_key = :thread_key
             AND media_group_id = :mg_id AND status = 'flushed') AS flushed_count,
         (SELECT COUNT(*) FROM gb_media_group_items
           WHERE chat_id = :chat_id AND thread_key = :thread_key
             AND media_group_id = :mg_id) AS total_count,
         (SELECT COUNT(DISTINCT media_group_id) FROM gb_media_group_items
           WHERE chat_id = :chat_id AND thread_key = :thread_key
             AND status = 'collecting') AS pending_groups`,
      groupParams,
    );
    if (diag?.existing_id != null) {
      const countRow = await db.get(
        `SELECT COUNT(*) AS c FROM gb_media_group_items
         WHERE chat_id = :chat_id AND thread_key = :thread_key AND media_group_id = :mg_id`,
        {
          ":chat_id": item.chatId,
          ":thread_key": item.threadKey,
          ":mg_id": item.mediaGroupId,
        },
      );
      return {
        collected: true,
        deduplicated: true,
        itemCount: Number(countRow?.c ?? 1),
        threadKey: item.threadKey,
        mediaGroupId: item.mediaGroupId,
      };
    }
    if (Number(diag?.flushed_count ?? 0) > 0) {
      return { collected: false, reason: "already_flushed" };
    }
    if (Number(diag?.total_count ?? 0) >= itemLimit) {
      return { collected: false, reason: "group_item_limit" };
    }
    if (Number(diag?.pending_groups ?? 0) >= groupLimit) {
      return { collected: false, reason: "chat_pending_group_limit" };
    }
    return { collected: false, reason: "not_admitted" };
  }

  const countRow = await db.get(
    `SELECT COUNT(*) AS c FROM gb_media_group_items
     WHERE chat_id = :chat_id AND thread_key = :thread_key AND media_group_id = :mg_id`,
    {
      ":chat_id": item.chatId,
      ":thread_key": item.threadKey,
      ":mg_id": item.mediaGroupId,
    },
  );

  return {
    collected: true,
    deduplicated: false,
    itemCount: Number(countRow?.c ?? 1),
    threadKey: item.threadKey,
    mediaGroupId: item.mediaGroupId,
  };
}

/**
 * List buffered media groups whose quiet window has elapsed and are ready to flush.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.minQuietMs=1500]
 * @param {number} [options.limit=20]
 * @param {number} [options.now]
 */
export async function listFlushableMediaGroups(options) {
  const { db, minQuietMs = 1500, limit = 20, now = Date.now() } = options || {};
  assertDb(db);
  if (typeof db.all !== "function") throw new Error("db.all is required");
  const safeLimit = clampInt(limit, 1, 100);
  const cutoff = now - Math.max(0, Number(minQuietMs) || 0);

  const rows = await db.all(
    `SELECT chat_id, thread_key, media_group_id, COUNT(*) AS item_count, MAX(updated_at) AS last_updated_at
     FROM gb_media_group_items
     WHERE status = 'collecting'
     GROUP BY chat_id, thread_key, media_group_id
     HAVING MAX(updated_at) <= :cutoff
     ORDER BY last_updated_at ASC
     LIMIT :limit`,
    { ":cutoff": cutoff, ":limit": safeLimit },
  );

  return rows.map((r) => ({
    chatId: Number(r.chat_id),
    threadKey: Number(r.thread_key),
    messageThreadId: Number(r.thread_key) > 0 ? Number(r.thread_key) : null,
    mediaGroupId: String(r.media_group_id),
    itemCount: Number(r.item_count),
    lastUpdatedAt: Number(r.last_updated_at),
  }));
}

/**
 * Atomically transition and return all items in a topic-scoped media group.
 * Concurrent flushers observe at most one winner; losers receive flushed: false.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.chatId
 * @param {number | null} [options.messageThreadId=null]
 * @param {string} options.mediaGroupId
 * @param {number} [options.minQuietMs=0]
 * @param {boolean} [options.force=false]
 * @param {number} [options.now]
 * @returns {Promise<{ flushed: boolean, reason?: string, retryAfterMs?: number, chatId?: number, messageThreadId?: number | null, threadKey?: number, mediaGroupId?: string, items: CollectedMediaItem[] }>}
 */
export async function flushMediaGroup(options) {
  const {
    db,
    chatId,
    messageThreadId = null,
    mediaGroupId,
    minQuietMs = 0,
    force = false,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  if (!Number.isInteger(chatId)) throw new Error("chatId must be an integer");
  if (typeof mediaGroupId !== "string" || !mediaGroupId) {
    throw new Error("mediaGroupId is required");
  }
  const threadKey = normalizeThreadKey(messageThreadId);

  if (!force && minQuietMs > 0) {
    const stats = await db.get(
      `SELECT COUNT(*) AS c, MAX(updated_at) AS last_updated
       FROM gb_media_group_items
       WHERE chat_id = :chat_id AND thread_key = :thread_key
         AND media_group_id = :mg_id AND status = 'collecting'`,
      {
        ":chat_id": chatId,
        ":thread_key": threadKey,
        ":mg_id": mediaGroupId,
      },
    );
    if (!stats || Number(stats.c) === 0) {
      return { flushed: false, reason: "empty_or_already_flushed", items: [] };
    }
    const elapsed = now - Number(stats.last_updated);
    if (elapsed < minQuietMs) {
      return {
        flushed: false,
        reason: "quiet_window_not_elapsed",
        retryAfterMs: minQuietMs - elapsed,
        items: [],
      };
    }
  }

  const updated = await db.run(
    `UPDATE gb_media_group_items
     SET status = 'flushed', updated_at = :now
     WHERE chat_id = :chat_id AND thread_key = :thread_key
       AND media_group_id = :mg_id AND status = 'collecting'
     RETURNING id, chat_id, thread_key, media_group_id, message_id, user_id,
               media_kind, file_id, file_unique_id, caption, caption_entities_json,
               meta_json, status, created_at, updated_at`,
    {
      ":now": now,
      ":chat_id": chatId,
      ":thread_key": threadKey,
      ":mg_id": mediaGroupId,
    },
  );

  if (updated.rowsAffected === 0 || updated.rows.length === 0) {
    return { flushed: false, reason: "empty_or_already_flushed", items: [] };
  }

  const items = updated.rows
    .map(hydrateRow)
    .sort((a, b) => a.messageId - b.messageId);

  return {
    flushed: true,
    chatId,
    messageThreadId: threadKey > 0 ? threadKey : null,
    threadKey,
    mediaGroupId,
    items,
  };
}

/**
 * Convert flushed items into Telegram sendMediaGroup InputMedia objects.
 * Enforces Telegram's mixing rules (audio/document cannot mix with photo/video).
 *
 * Caption semantics:
 * - A caption taken from a collected update is plain text. `parseMode` does not
 *   apply to it. When that update included caption entities, they are copied
 *   onto the first album item as `caption_entities` (offsets are UTF-16 and
 *   must fall inside the caption). Telegram then formats the plain caption
 *   without parsing it.
 * - `options.trustedCaption`, when a non-empty string, replaces that caption.
 *   It is the only caption that may be parsed. `options.parseMode` must be
 *   `'HTML'` or `'MarkdownV2'` to set `parse_mode`; otherwise the trusted
 *   string is sent as plain text. User caption entities are omitted, because
 *   Telegram rejects `parse_mode` together with `caption_entities`.
 * - Passing `parseMode` without a string `trustedCaption` does not set
 *   `parse_mode`.
 *
 * @param {CollectedMediaItem[]} items
 * @param {{ parseMode?: 'HTML' | 'MarkdownV2', trustedCaption?: string }} [options]
 * @returns {{ ok: true, media: object[] } | { ok: false, reason: string }}
 */
export function buildInputMediaAlbum(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, reason: "empty_items" };
  }
  if (items.length > MAX_TELEGRAM_ALBUM_ITEMS) {
    return { ok: false, reason: "exceeds_album_limit" };
  }

  const kinds = new Set(items.map((i) => i.mediaKind));
  const hasPhotoVideo = kinds.has("photo") || kinds.has("video");
  if ((kinds.has("audio") && kinds.size > 1) || (kinds.has("document") && kinds.size > 1)) {
    return { ok: false, reason: "mixed_incompatible_media" };
  }
  if (hasPhotoVideo && (kinds.has("audio") || kinds.has("document"))) {
    return { ok: false, reason: "mixed_incompatible_media" };
  }

  const trusted =
    typeof options.trustedCaption === "string" && options.trustedCaption.length > 0
      ? options.trustedCaption
      : null;
  if (trusted && trusted.length > DEFAULT_MAX_CAPTION_LENGTH) {
    return { ok: false, reason: "caption_too_long" };
  }
  if (trusted && options.parseMode != null && !PARSE_MODES.has(options.parseMode)) {
    return { ok: false, reason: "invalid_parse_mode" };
  }

  const captionItem = items.find((i) => typeof i.caption === "string" && i.caption.length > 0);
  const userEntities = trusted
    ? null
    : usableCaptionEntities(captionItem?.caption ?? null, captionItem?.captionEntities);
  const media = items.map((item, idx) => {
    const entry = {
      type: item.mediaKind,
      media: item.fileId,
    };
    if (idx === 0 && trusted) {
      entry.caption = trusted;
      if (options.parseMode) entry.parse_mode = options.parseMode;
    } else if (idx === 0 && captionItem?.caption) {
      entry.caption = captionItem.caption;
      if (userEntities) entry.caption_entities = userEntities;
    }
    return entry;
  });

  return { ok: true, media };
}

/**
 * Prune flushed or abandoned media-group rows older than maxAgeMs.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} options.maxAgeMs
 * @param {'flushed' | 'all'} [options.scope='flushed']
 * @param {number} [options.now]
 */
export async function pruneMediaGroups(options) {
  const { db, maxAgeMs, scope = "flushed", now = Date.now() } = options || {};
  assertDb(db);
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error("maxAgeMs must be >= 0");
  }
  const cutoff = now - maxAgeMs;
  const result =
    scope === "all"
      ? await db.run(`DELETE FROM gb_media_group_items WHERE updated_at <= :cutoff`, {
          ":cutoff": cutoff,
        })
      : await db.run(
          `DELETE FROM gb_media_group_items WHERE status = 'flushed' AND updated_at <= :cutoff`,
          { ":cutoff": cutoff },
        );
  return { deleted: result.rowsAffected };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {CollectedMediaItem}
 */
function hydrateRow(row) {
  const threadKey = Number(row.thread_key);
  return {
    id: Number(row.id),
    chatId: Number(row.chat_id),
    messageThreadId: threadKey > 0 ? threadKey : null,
    threadKey,
    mediaGroupId: String(row.media_group_id),
    messageId: Number(row.message_id),
    userId: row.user_id == null ? null : Number(row.user_id),
    mediaKind: /** @type {CollectedMediaItem['mediaKind']} */ (String(row.media_kind)),
    fileId: String(row.file_id),
    fileUniqueId: row.file_unique_id == null ? null : String(row.file_unique_id),
    caption: row.caption == null ? null : String(row.caption),
    captionEntities: row.caption_entities_json
      ? JSON.parse(String(row.caption_entities_json))
      : null,
    meta: JSON.parse(String(row.meta_json)),
    status: /** @type {CollectedMediaItem['status']} */ (String(row.status)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Keep caption entities that address the plain caption in UTF-16 code units.
 * Parsed markup is not inferred from the caption text.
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
    if (typeof source.language === "string" && source.language.length > 0 && source.language.length <= 16) {
      clean.language = source.language;
    }
    if (
      typeof source.custom_emoji_id === "string" &&
      source.custom_emoji_id.length > 0 &&
      source.custom_emoji_id.length <= 128
    ) {
      clean.custom_emoji_id = source.custom_emoji_id;
    }
    const user = source.user;
    if (user && typeof user === "object" && Number.isInteger(/** @type {{ id?: number }} */ (user).id)) {
      clean.user = { id: /** @type {{ id: number }} */ (user).id };
    }
    kept.push(clean);
    if (kept.length === 100) break;
  }
  return kept.length > 0 ? kept : null;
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

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}
