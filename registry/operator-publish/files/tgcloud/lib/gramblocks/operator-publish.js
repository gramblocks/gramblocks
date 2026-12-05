/**
 * Standalone operator-triggered channel/topic publish and live-post edit.
 *
 * Distinct from an approval queue (no pending/review workflow): lets verified
 * chat admins publish or update keyed posts directly, preventing duplicate
 * broadcasts on webhook/button retries and editing existing posts in place when
 * content changes.
 *
 * A 4xx Bot API refusal (SDK `BotApiError.code` or raw `error_code`) releases
 * the claim. Any other send result is ambiguous: the row stays `publishing`
 * or moves to `outcome_unknown` and is not sent again until
 * `reconcilePublishedPost`. That reconciliation never calls send, edit, or delete.
 *
 * @see https://core.telegram.org/bots/api#sendmessage
 * @see https://core.telegram.org/bots/api#editmessagetext
 */

import { checkAdminAccess } from "./admin-acl.js";
import { escapeHtml, htmlMessage } from "./html-format.js";

/**
 * @typedef {import("./admin-acl.js").AdminPermission} AdminPermission
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure-JS SHA-256 hex digest (no node:crypto dependency).
 * @param {string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * @param {number} n
 * @param {number} bits
 */
function rotr(n, bits) {
  return ((n >>> bits) | (n << (32 - bits))) >>> 0;
}

/**
 * Publish a new keyed post or edit the existing message in place if content changed.
 * Fails closed unless allowPublish === true, actorValidated === true, and live
 * admin-acl check succeeds on targetChatId.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.targetChatId
 * @param {number | null} [options.messageThreadId=null]
 * @param {string} options.publishKey
 * @param {string} options.text
 * @param {'plain' | 'html'} [options.format='plain']
 * @param {number} options.actorId
 * @param {boolean} [options.actorValidated=false]
 * @param {boolean} [options.allowPublish=false]
 * @param {AdminPermission[]} [options.requiredPostPermissions=['can_post_messages']]
 * @param {AdminPermission[]} [options.requiredEditPermissions=['can_edit_messages']]
 * @param {boolean} [options.disableNotification=false]
 * @param {boolean} [options.protectContent=false]
 * @param {object} [options.replyMarkup]
 * @param {number} [options.now]
 */
export async function publishOrUpdatePost(options) {
  const {
    db,
    apiInjected,
    targetChatId,
    messageThreadId = null,
    publishKey,
    text,
    format = "plain",
    actorId,
    actorValidated = false,
    allowPublish = false,
    requiredPostPermissions = ["can_post_messages"],
    requiredEditPermissions = ["can_edit_messages"],
    disableNotification = false,
    protectContent = false,
    replyMarkup,
    now = Date.now(),
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }
  if (!allowPublish) {
    return { ok: false, reason: "publish_not_enabled" };
  }
  if (!actorValidated) {
    return { ok: false, reason: "actor_not_validated" };
  }
  if (!Number.isInteger(targetChatId)) {
    return { ok: false, reason: "invalid_target_chat" };
  }
  if (typeof publishKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(publishKey)) {
    return { ok: false, reason: "invalid_publish_key" };
  }
  if (typeof text !== "string" || text.trim().length === 0 || text.length > 4096) {
    return { ok: false, reason: "invalid_text" };
  }
  if (format !== "plain" && format !== "html") {
    return { ok: false, reason: "invalid_format" };
  }
  const threadKey = messageThreadId == null ? 0 : messageThreadId;
  if (!Number.isInteger(threadKey) || threadKey < 0) {
    return { ok: false, reason: "invalid_thread_id" };
  }

  const htmlBody = format === "plain" ? escapeHtml(text) : text;
  const contentHash = sha256Hex(
    JSON.stringify({
      htmlBody,
      replyMarkup: replyMarkup ?? null,
    }),
  );

  const existing = await db.get(
    `SELECT id, message_id, content_hash, status
     FROM gb_published_posts
     WHERE target_chat_id = :chat_id AND thread_key = :thread_key AND publish_key = :key`,
    { ":chat_id": targetChatId, ":thread_key": threadKey, ":key": publishKey },
  );

  if (existing && (existing.status === "publishing" || existing.status === "outcome_unknown")) {
    return {
      ok: false,
      reason: existing.status === "outcome_unknown" ? "outcome_unknown" : "publish_in_progress",
      ambiguous: existing.status === "outcome_unknown",
    };
  }

  if (existing && existing.status === "active") {
    const access = await checkAdminAccess({
      apiInjected,
      chatId: targetChatId,
      userId: actorId,
      required: requiredEditPermissions,
    });
    if (!access.allowed) {
      return { ok: false, reason: access.reason || "forbidden" };
    }

    if (String(existing.content_hash) === contentHash) {
      return {
        ok: true,
        action: "deduplicated",
        deduplicated: true,
        messageId: Number(existing.message_id),
        publishKey,
        contentHash,
      };
    }

    const editParams = {
      ...htmlMessage(targetChatId, htmlBody, replyMarkup ? { reply_markup: replyMarkup } : {}),
      message_id: Number(existing.message_id),
    };

    try {
      await apiInjected("editMessageText", editParams);
    } catch (error) {
      const current = await readPostById(db, Number(existing.id));
      if (current && current.status === "retracted") {
        return { ok: false, reason: "retracted", preserved: true, publishKey };
      }
      const failure = classifyPublishFailure(error);
      if (/message is not modified/i.test(failure.description)) {
        const noted = await db.run(
          `UPDATE gb_published_posts
           SET content_hash = :hash, publisher_user_id = :actor, updated_at = :now
           WHERE id = :id AND status = 'active'`,
          { ":hash": contentHash, ":actor": actorId, ":now": now, ":id": Number(existing.id) },
        );
        if (noted.rowsAffected === 0) {
          return preservedFinalState(await readPostById(db, Number(existing.id)), publishKey);
        }
        return {
          ok: true,
          action: "deduplicated",
          deduplicated: true,
          messageId: Number(existing.message_id),
          publishKey,
          contentHash,
        };
      }
      return failureResult(failure.description || "edit_failed", failure);
    }

    const editedRow = await db.run(
      `UPDATE gb_published_posts
       SET content_hash = :hash, publisher_user_id = :actor, updated_at = :now
       WHERE id = :id AND status = 'active'`,
      { ":hash": contentHash, ":actor": actorId, ":now": now, ":id": Number(existing.id) },
    );
    if (editedRow.rowsAffected === 0) {
      return preservedFinalState(await readPostById(db, Number(existing.id)), publishKey);
    }

    return {
      ok: true,
      action: "edited",
      deduplicated: false,
      messageId: Number(existing.message_id),
      publishKey,
      contentHash,
    };
  }

  const access = await checkAdminAccess({
    apiInjected,
    chatId: targetChatId,
    userId: actorId,
    required: requiredPostPermissions,
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden" };
  }

  // Acquire single-winner publish claim before calling sendMessage so concurrent retries cannot double-post.
  const prevStatus = existing ? String(existing.status) : null;
  const claim = await db.run(
    `INSERT INTO gb_published_posts (
       target_chat_id, thread_key, publish_key, message_id, content_hash,
       publisher_user_id, status, published_at, updated_at
     ) VALUES (
       :chat_id, :thread_key, :key, 0, :hash, :actor, 'publishing', :now, :now
     )
     ON CONFLICT(target_chat_id, thread_key, publish_key) DO UPDATE SET
       status = 'publishing',
       content_hash = excluded.content_hash,
       publisher_user_id = excluded.publisher_user_id,
       updated_at = excluded.updated_at
     WHERE gb_published_posts.status = 'retracted'
     RETURNING id`,
    {
      ":chat_id": targetChatId,
      ":thread_key": threadKey,
      ":key": publishKey,
      ":hash": contentHash,
      ":actor": actorId,
      ":now": now,
    },
  );

  if (claim.rowsAffected === 0 || !claim.rows[0]) {
    return { ok: false, reason: "publish_in_progress" };
  }
  const claimId = Number(claim.rows[0].id);

  /** @type {Record<string, unknown>} */
  const sendParams = {
    ...htmlMessage(targetChatId, htmlBody, {
      ...(threadKey > 0 ? { message_thread_id: threadKey } : {}),
      ...(disableNotification ? { disable_notification: true } : {}),
      ...(protectContent ? { protect_content: true } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  };

  let sent;
  try {
    sent = /** @type {{ message_id?: number }} */ (await apiInjected("sendMessage", sendParams));
  } catch (error) {
    const failure = classifyPublishFailure(error);
    if (failure.knownRefusal) {
      await rollbackClaim(db, claimId, prevStatus, existing, now);
      return failureResult(failure.description || "send_failed", failure);
    }
    await markOutcomeUnknown(db, claimId, now);
    return {
      ok: false,
      reason: "outcome_unknown",
      ambiguous: true,
      ...(failure.code != null ? { error_code: failure.code } : {}),
    };
  }

  if (!sent || !Number.isInteger(sent.message_id)) {
    await markOutcomeUnknown(db, claimId, now);
    return { ok: false, reason: "outcome_unknown", ambiguous: true };
  }

  let finalized;
  try {
    finalized = await db.run(
      `UPDATE gb_published_posts
       SET message_id = :msg_id, status = 'active', published_at = :now, updated_at = :now
       WHERE id = :id AND status = 'publishing'`,
      { ":msg_id": sent.message_id, ":now": now, ":id": claimId },
    );
  } catch {
    // The send already happened. Leave the claim for reconcilePublishedPost.
    return {
      ok: false,
      reason: "outcome_unknown",
      ambiguous: true,
      messageId: sent.message_id,
    };
  }
  if (finalized.rowsAffected === 0) {
    return preservedFinalState(await readPostById(db, claimId), publishKey);
  }

  return {
    ok: true,
    action: "published",
    deduplicated: false,
    messageId: sent.message_id,
    publishKey,
    contentHash,
  };
}

/**
 * Retract (delete) an active published post. Opt-in via allowDelete + actorValidated + admin-acl.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.targetChatId
 * @param {number | null} [options.messageThreadId=null]
 * @param {string} options.publishKey
 * @param {number} options.actorId
 * @param {boolean} [options.actorValidated=false]
 * @param {boolean} [options.allowDelete=false]
 * @param {AdminPermission[]} [options.requiredDeletePermissions=['can_delete_messages']]
 * @param {number} [options.now]
 */
export async function retractPublishedPost(options) {
  const {
    db,
    apiInjected,
    targetChatId,
    messageThreadId = null,
    publishKey,
    actorId,
    actorValidated = false,
    allowDelete = false,
    requiredDeletePermissions = ["can_delete_messages"],
    now = Date.now(),
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") return { ok: false, reason: "missing_api" };
  if (!allowDelete) return { ok: false, reason: "delete_not_enabled" };
  if (!actorValidated) return { ok: false, reason: "actor_not_validated" };

  const threadKey = messageThreadId == null ? 0 : messageThreadId;
  const existing = await db.get(
    `SELECT id, message_id, status FROM gb_published_posts
     WHERE target_chat_id = :chat_id AND thread_key = :thread_key AND publish_key = :key`,
    { ":chat_id": targetChatId, ":thread_key": threadKey, ":key": publishKey },
  );
  if (!existing || existing.status !== "active") {
    return { ok: false, reason: "not_found" };
  }

  const access = await checkAdminAccess({
    apiInjected,
    chatId: targetChatId,
    userId: actorId,
    required: requiredDeletePermissions,
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden" };
  }

  try {
    await apiInjected("deleteMessage", {
      chat_id: targetChatId,
      message_id: Number(existing.message_id),
    });
  } catch (error) {
    const err = /** @type {{ description?: string, message?: string, error_code?: number }} */ (
      error || {}
    );
    return {
      ok: false,
      reason: err.description || err.message || "delete_failed",
      error_code: err.error_code,
    };
  }

  const retracted = await db.run(
    `UPDATE gb_published_posts
     SET status = 'retracted', updated_at = :now
     WHERE id = :id AND status = 'active'`,
    { ":now": now, ":id": Number(existing.id) },
  );
  if (retracted.rowsAffected === 0) {
    const current = await readPostById(db, Number(existing.id));
    if (current && current.status === "retracted") {
      return { ok: true, retracted: true, preserved: true, messageId: Number(existing.message_id) };
    }
    return { ok: false, reason: "not_found", preserved: true };
  }

  return { ok: true, retracted: true, messageId: Number(existing.message_id) };
}

/**
 * Record a verified outcome for a stuck publish claim.
 *
 * Never calls sendMessage, editMessageText, or deleteMessage. `getChatMember`
 * runs only for the same admin-acl gate as publish. `publishing` may still be
 * in flight, so `confirmStuckClaim` is required. `outcome_unknown` means the
 * attempt already finished without a definite 4xx refusal.
 *
 * Residual: this does not ask Telegram whether the message exists. A wrong
 * `not_delivered` lets a later publish send a new copy. Reconcile a `publishing`
 * row only after that attempt has stopped. A republish claim overwrites
 * `content_hash` before the send; restoring `retracted` keeps the previous
 * `message_id` but not the previous hash. An edit that reached Telegram before
 * a concurrent retract can leave the deleted message briefly updated; the row
 * stays retracted.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.targetChatId
 * @param {number | null} [options.messageThreadId=null]
 * @param {string} options.publishKey
 * @param {number} options.actorId
 * @param {boolean} [options.actorValidated=false]
 * @param {boolean} [options.allowReconcile=false]
 * @param {boolean} [options.confirmStuckClaim=false]
 * @param {'delivered' | 'not_delivered'} options.resolution
 * @param {number} [options.messageId] Required when resolution is delivered.
 * @param {AdminPermission[]} [options.requiredPermissions=['can_post_messages']]
 * @param {number} [options.now]
 */
export async function reconcilePublishedPost(options) {
  const {
    db,
    apiInjected,
    targetChatId,
    messageThreadId = null,
    publishKey,
    actorId,
    actorValidated = false,
    allowReconcile = false,
    confirmStuckClaim = false,
    resolution,
    messageId,
    requiredPermissions = ["can_post_messages"],
    now = Date.now(),
  } = options || {};

  assertDb(db);
  if (typeof apiInjected !== "function") return { ok: false, reason: "missing_api" };
  if (!allowReconcile) return { ok: false, reason: "reconcile_not_enabled" };
  if (!actorValidated) return { ok: false, reason: "actor_not_validated" };
  if (!Number.isInteger(targetChatId)) return { ok: false, reason: "invalid_target_chat" };
  if (typeof publishKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(publishKey)) {
    return { ok: false, reason: "invalid_publish_key" };
  }
  const threadKey = messageThreadId == null ? 0 : messageThreadId;
  if (!Number.isInteger(threadKey) || threadKey < 0) {
    return { ok: false, reason: "invalid_thread_id" };
  }
  if (resolution !== "delivered" && resolution !== "not_delivered") {
    return { ok: false, reason: "invalid_resolution" };
  }
  if (resolution === "delivered" && (!Number.isSafeInteger(messageId) || messageId <= 0)) {
    return { ok: false, reason: "invalid_message_id" };
  }

  const access = await checkAdminAccess({
    apiInjected,
    chatId: targetChatId,
    userId: actorId,
    required: requiredPermissions,
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden" };
  }

  const existing = await db.get(
    `SELECT id, message_id, status FROM gb_published_posts
     WHERE target_chat_id = :chat_id AND thread_key = :thread_key AND publish_key = :key`,
    { ":chat_id": targetChatId, ":thread_key": threadKey, ":key": publishKey },
  );
  if (!existing) return { ok: false, reason: "not_found" };
  if (existing.status === "retracted") {
    return { ok: false, reason: "retracted", preserved: true, publishKey };
  }
  if (existing.status === "active") {
    return {
      ok: false,
      reason: "already_active",
      preserved: true,
      publishKey,
      messageId: Number(existing.message_id),
    };
  }
  if (existing.status !== "publishing" && existing.status !== "outcome_unknown") {
    return { ok: false, reason: "not_reconcilable", preserved: true, publishKey };
  }
  if (existing.status === "publishing" && confirmStuckClaim !== true) {
    return { ok: false, reason: "publish_in_progress", publishKey };
  }

  const claimId = Number(existing.id);
  if (resolution === "delivered") {
    const updated = await db.run(
      `UPDATE gb_published_posts
       SET message_id = :msg_id, status = 'active', published_at = :now, updated_at = :now
       WHERE id = :id AND status IN ('publishing', 'outcome_unknown')`,
      { ":msg_id": messageId, ":now": now, ":id": claimId },
    );
    if (updated.rowsAffected === 0) {
      return preservedFinalState(await readPostById(db, claimId), publishKey);
    }
    return {
      ok: true,
      reconciled: true,
      sent: false,
      resolution: "delivered",
      action: "confirmed",
      messageId,
      publishKey,
    };
  }

  const priorMessageId = Number(existing.message_id);
  if (priorMessageId > 0) {
    const restored = await db.run(
      `UPDATE gb_published_posts
       SET status = 'retracted', updated_at = :now
       WHERE id = :id AND status IN ('publishing', 'outcome_unknown')`,
      { ":now": now, ":id": claimId },
    );
    if (restored.rowsAffected === 0) {
      return preservedFinalState(await readPostById(db, claimId), publishKey);
    }
    return {
      ok: true,
      reconciled: true,
      sent: false,
      resolution: "not_delivered",
      action: "restored_retracted",
      messageId: priorMessageId,
      publishKey,
    };
  }

  const removed = await db.run(
    `DELETE FROM gb_published_posts
     WHERE id = :id AND status IN ('publishing', 'outcome_unknown')`,
    { ":id": claimId },
  );
  if (removed.rowsAffected === 0) {
    return preservedFinalState(await readPostById(db, claimId), publishKey);
  }
  return {
    ok: true,
    reconciled: true,
    sent: false,
    resolution: "not_delivered",
    action: "released",
    publishKey,
  };
}

/**
 * @param {SdkDb} db
 * @param {number} claimId
 * @param {string | null} prevStatus
 * @param {Record<string, unknown> | null} existing
 * @param {number} now
 */
async function rollbackClaim(db, claimId, prevStatus, existing, now) {
  if (prevStatus === "retracted" && existing) {
    await db.run(
      `UPDATE gb_published_posts
       SET status = 'retracted', content_hash = :hash, updated_at = :now
       WHERE id = :id AND status = 'publishing'`,
      { ":hash": String(existing.content_hash), ":now": now, ":id": claimId },
    );
  } else {
    await db.run(
      `DELETE FROM gb_published_posts WHERE id = :id AND status = 'publishing'`,
      { ":id": claimId },
    );
  }
}

/**
 * @param {unknown} error
 * @returns {{ code: number | null, description: string, knownRefusal: boolean }}
 */
function classifyPublishFailure(error) {
  const err = error && typeof error === "object" ? /** @type {{ code?: unknown, error_code?: unknown, description?: unknown, message?: unknown }} */ (error) : {};
  const code = integerCode(err.code) ?? integerCode(err.error_code);
  const description = String(err.description || err.message || "");
  return {
    code,
    description,
    knownRefusal: code != null && code >= 400 && code < 500,
  };
}

/** @param {unknown} value */
function integerCode(value) {
  return Number.isInteger(value) ? /** @type {number} */ (value) : null;
}

/**
 * @param {string} reason
 * @param {{ code: number | null }} failure
 */
function failureResult(reason, failure) {
  return {
    ok: false,
    reason,
    ...(failure.code != null ? { error_code: failure.code } : {}),
  };
}

/**
 * @param {SdkDb} db
 * @param {number} id
 */
function readPostById(db, id) {
  return db.get(
    `SELECT id, message_id, content_hash, status FROM gb_published_posts WHERE id = :id`,
    { ":id": id },
  );
}

/**
 * @param {object | null | undefined} row
 * @param {string} publishKey
 */
function preservedFinalState(row, publishKey) {
  if (row && row.status === "retracted") {
    return { ok: false, reason: "retracted", preserved: true, publishKey };
  }
  if (row && row.status === "active") {
    return {
      ok: true,
      action: "deduplicated",
      deduplicated: true,
      preserved: true,
      messageId: Number(row.message_id),
      publishKey,
    };
  }
  if (row && row.status === "outcome_unknown") {
    return { ok: false, reason: "outcome_unknown", ambiguous: true, preserved: true, publishKey };
  }
  if (row && row.status === "publishing") {
    return { ok: false, reason: "publish_in_progress", preserved: true, publishKey };
  }
  return { ok: false, reason: "not_found", preserved: true, publishKey };
}

/**
 * @param {SdkDb} db
 * @param {number} claimId
 * @param {number} now
 */
async function markOutcomeUnknown(db, claimId, now) {
  await db.run(
    `UPDATE gb_published_posts
     SET status = 'outcome_unknown', updated_at = :now
     WHERE id = :id AND status = 'publishing'`,
    { ":now": now, ":id": claimId },
  );
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}
