/**
 * Durable queue for Telegram chat_join_request updates.
 *
 * Duplicate requests for the same chat and user share one unresolved row
 * (`pending`, `deciding`, or `outcome_unknown`). Intake uses an idempotency
 * lease keyed by chat, user, and the Telegram request date, plus a UNIQUE
 * `open_key`, so concurrent deliveries cannot insert a second pending row.
 *
 * A moderator decision takes lease scope `join_request_decision` and then a
 * conditional claim. Only that winner calls approveChatJoinRequest or
 * declineChatJoinRequest. The other decision does not. checkAdminAccess
 * requires `can_invite_users` on the stored chat before any claim or Bot API
 * decision; a non-admin is refused with the row left untouched.
 *
 * If approve or decline throws, or does not return true, the row is
 * `outcome_unknown` and the lease is committed with that status. A later
 * decideJoinRequest does not call the Bot API again: the call may already
 * have been applied. reconcileJoinOutcome records an operator-verified result
 * and never calls approve or decline.
 */

import { checkAdminAccess, readBotApiError } from "./admin-acl.js";
import { encodeCallbackData } from "./callback-router.js";
import {
  abortIdempotencyLease,
  beginIdempotencyLease,
  commitIdempotencyLease,
} from "./idempotency-lease.js";

export const JOIN_REQUEST_ROUTE = "jrq";
export const JOIN_REQUEST_INTAKE_SCOPE = "join_request_intake";
export const JOIN_REQUEST_DECISION_SCOPE = "join_request_decision";

const DEFAULT_LEASE_MS = 30_000;
const MAX_BIO = 140;
const MAX_INVITE = 512;
const MAX_ERROR = 300;

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * @typedef {object} JoinRequest
 * @property {string} id
 * @property {number} chatId
 * @property {number} userId
 * @property {number | null} userChatId
 * @property {number} requestDate
 * @property {string | null} bio
 * @property {string | null} inviteLink
 * @property {'pending' | 'deciding' | 'approved' | 'declined' | 'outcome_unknown'} status
 * @property {'approve' | 'decline' | null} decision
 * @property {number | null} decidedBy
 * @property {number | null} decidedAt
 * @property {string | null} openKey
 * @property {string | null} outcomeError
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * @param {number} chatId
 * @param {number} userId
 * @returns {string}
 */
export function joinRequestOpenKey(chatId, userId) {
  return `${chatId}:${userId}`;
}

/**
 * @param {string} requestId
 * @param {'approve' | 'decline'} decision
 * @returns {string}
 */
export function encodeJoinDecision(requestId, decision) {
  if (decision !== "approve" && decision !== "decline") {
    throw new Error("decision must be approve or decline");
  }
  if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,54}$/.test(requestId)) {
    throw new Error("requestId must be 1..54 bytes of [A-Za-z0-9_-]");
  }
  const flag = decision === "approve" ? "a" : "d";
  return encodeCallbackData(JOIN_REQUEST_ROUTE, `${flag}|${requestId}`);
}

/**
 * @param {string} payload
 * @returns {{ decision: 'approve' | 'decline', requestId: string } | null}
 */
export function decodeJoinDecision(payload) {
  if (typeof payload !== "string") return null;
  const match = /^(a|d)\|([A-Za-z0-9_-]{1,54})$/.exec(payload);
  if (!match) return null;
  return {
    decision: match[1] === "a" ? "approve" : "decline",
    requestId: match[2],
  };
}

/**
 * Inline keyboard for a staff message. callback_data stays within 64 UTF-8 bytes.
 * @param {string} requestId
 * @returns {{ inline_keyboard: Array<Array<{ text: string, callback_data: string }>> }}
 */
export function joinRequestKeyboard(requestId) {
  return {
    inline_keyboard: [
      [
        { text: "Approve", callback_data: encodeJoinDecision(requestId, "approve") },
        { text: "Decline", callback_data: encodeJoinDecision(requestId, "decline") },
      ],
    ],
  };
}

/**
 * @param {object} options
 * @param {{ register: (registration: object) => void }} options.router
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} [options.staffChatId] When set, the callback message chat must match.
 * @param {number} [options.leaseMs]
 */
export function registerJoinRequestRoute(router, options) {
  const { db, apiInjected, staffChatId, leaseMs } = options || {};
  if (!router || typeof router.register !== "function") {
    throw new Error("registerJoinRequestRoute requires a callback router");
  }
  router.register({
    name: JOIN_REQUEST_ROUTE,
    handler: (ctx) =>
      handleJoinRequestCallback({
        db,
        apiInjected,
        staffChatId,
        leaseMs,
        query: ctx.query,
        payload: ctx.payload,
        answer: ctx.answer,
      }),
  });
}

/**
 * Persist one unresolved join request. Replays and concurrent duplicates return it.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.request Telegram ChatJoinRequest
 * @param {string} options.owner Fresh lease owner for this invocation
 * @param {number} [options.now]
 * @param {number} [options.leaseMs]
 * @returns {Promise<{ ok: true, created: boolean, replayed: boolean, request: JoinRequest } | { ok: false, reason: string, replayed?: boolean }>}
 */
export async function recordJoinRequest(options) {
  const { db, request, owner, now = Date.now(), leaseMs = DEFAULT_LEASE_MS } = options || {};
  const dbError = assertDb(db);
  if (dbError) return dbError;
  const clock = assertClock(now, leaseMs);
  if (clock) return clock;
  const ownerError = assertOwner(owner);
  if (ownerError) return ownerError;

  const parsed = parseChatJoinRequest(request);
  if (!parsed.ok) return parsed;

  const openKey = joinRequestOpenKey(parsed.chatId, parsed.userId);
  const intakeKey = `${parsed.chatId}:${parsed.userId}:${parsed.requestDate}`;
  let lease;
  try {
    lease = await beginIdempotencyLease({
      db,
      scope: JOIN_REQUEST_INTAKE_SCOPE,
      key: intakeKey,
      owner,
      leaseMs,
      now,
    });
  } catch (error) {
    return leaseFailure(error);
  }

  if (lease.outcome === "committed") {
    const requestId = lease.result && typeof lease.result.requestId === "string" ? lease.result.requestId : "";
    const existing = requestId ? await getJoinRequest({ db, requestId }) : null;
    if (!existing) return { ok: false, reason: "not_found", replayed: true };
    return { ok: true, created: false, replayed: true, request: existing };
  }
  if (lease.outcome === "in_flight") {
    const existing = await getByOpenKey(db, openKey);
    if (existing) return { ok: true, created: false, replayed: true, request: existing };
    return { ok: false, reason: "intake_in_flight" };
  }

  let inserted;
  try {
    inserted = await insertPending(db, parsed, openKey, now);
  } catch (error) {
    await abortIntakeLease(db, intakeKey, owner, now);
    const message = error instanceof Error ? error.message : "insert_failed";
    return { ok: false, reason: message.slice(0, 160) || "insert_failed" };
  }
  const stored = inserted.request;
  try {
    await commitIdempotencyLease({
      db,
      scope: JOIN_REQUEST_INTAKE_SCOPE,
      key: intakeKey,
      owner,
      result: { requestId: stored.id },
      now,
    });
  } catch {
    // The row is already the one pending record. A lost receipt must not insert another.
  }
  return { ok: true, created: inserted.created, replayed: false, request: stored };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.requestId
 * @returns {Promise<JoinRequest | null>}
 */
export async function getJoinRequest(options) {
  const { db, requestId } = options || {};
  if (!db || typeof db.get !== "function") return null;
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  const row = await db.get(`SELECT * FROM gb_join_requests WHERE id = :id`, { ":id": requestId });
  return row ? mapRequest(row) : null;
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {number} [options.chatId]
 * @param {number} [options.limit]
 * @returns {Promise<JoinRequest[]>}
 */
export async function listPendingJoinRequests(options) {
  const { db, chatId, limit = 50 } = options || {};
  if (!db || typeof db.all !== "function") return [];
  const capped = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;
  if (chatId == null) {
    const rows = await db.all(
      `SELECT * FROM gb_join_requests WHERE status = 'pending' ORDER BY created_at, id LIMIT :limit`,
      { ":limit": capped },
    );
    return rows.map(mapRequest);
  }
  const rows = await db.all(
    `SELECT * FROM gb_join_requests
     WHERE status = 'pending' AND chat_id = :chat_id
     ORDER BY created_at, id LIMIT :limit`,
    { ":chat_id": chatId, ":limit": capped },
  );
  return rows.map(mapRequest);
}

/**
 * One moderator decision. A non-admin is refused before the lease and before
 * approve/decline. The lease winner is the only caller of the Bot API.
 * Any API failure commits `outcome_unknown` and is not retried.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {string} options.requestId
 * @param {number} options.actorId Moderator user id from the Telegram update
 * @param {'approve' | 'decline'} options.decision
 * @param {string} options.owner Fresh lease owner for this invocation
 * @param {number} [options.now]
 * @param {number} [options.leaseMs]
 */
export async function decideJoinRequest(options) {
  const {
    db,
    apiInjected,
    requestId,
    actorId,
    decision,
    owner,
    now = Date.now(),
    leaseMs = DEFAULT_LEASE_MS,
  } = options || {};
  const dbError = assertDb(db);
  if (dbError) return dbError;
  const clock = assertClock(now, leaseMs);
  if (clock) return clock;
  const ownerError = assertOwner(owner);
  if (ownerError) return ownerError;
  if (decision !== "approve" && decision !== "decline") {
    return { ok: false, reason: "invalid_decision" };
  }
  if (typeof requestId !== "string" || requestId.length === 0) {
    return { ok: false, reason: "invalid_request" };
  }

  const row = await getJoinRequest({ db, requestId });
  if (!row) return { ok: false, reason: "not_found" };

  const access = await checkAdminAccess({
    apiInjected,
    chatId: row.chatId,
    userId: actorId,
    required: ["can_invite_users"],
  });
  if (!access.allowed) {
    return {
      ok: false,
      reason: access.reason || "forbidden",
      refused: true,
      ...(access.error_code === undefined ? {} : { error_code: access.error_code }),
      ...(access.description === undefined ? {} : { description: access.description }),
      request: row,
    };
  }

  if (row.status === "approved" || row.status === "declined") {
    return { ok: true, won: false, alreadyDecided: true, replayed: true, request: row };
  }
  if (row.status === "outcome_unknown") {
    return { ok: false, reason: "outcome_unknown", ambiguous: true, won: false, request: row };
  }
  if (row.status !== "pending" && row.status !== "deciding") {
    return { ok: false, reason: "invalid_state", request: row };
  }

  let lease;
  try {
    lease = await beginIdempotencyLease({
      db,
      scope: JOIN_REQUEST_DECISION_SCOPE,
      key: requestId,
      owner,
      leaseMs,
      now,
    });
  } catch (error) {
    return leaseFailure(error);
  }

  if (lease.outcome === "committed") {
    return replayCommittedDecision(db, row, lease.result, now);
  }
  if (lease.outcome === "in_flight") {
    return { ok: false, reason: "decision_in_flight", won: false, request: row };
  }

  if (row.status === "deciding") {
    const unknown = await markOutcomeUnknown(db, requestId, "reclaimed_undecided_attempt", now);
    await commitDecisionReceipt(db, requestId, owner, unknown || row, now);
    const current = unknown || (await getJoinRequest({ db, requestId }));
    return {
      ok: false,
      reason: "outcome_unknown",
      ambiguous: true,
      won: false,
      request: current,
    };
  }

  const claimed = await claimPending(db, requestId, decision, actorId, now);
  if (!claimed) {
    await abortDecisionLease(db, requestId, owner, now);
    const current = await getJoinRequest({ db, requestId });
    return decisionLost(current);
  }

  const method = decision === "approve" ? "approveChatJoinRequest" : "declineChatJoinRequest";
  let apiResult;
  try {
    apiResult = await apiInjected(method, { chat_id: claimed.chatId, user_id: claimed.userId });
  } catch (error) {
    return holdApiFailure(db, requestId, owner, error, now);
  }
  if (apiResult !== true) {
    return holdApiFailure(db, requestId, owner, new Error(`${method} did not return true`), now);
  }

  const status = decision === "approve" ? "approved" : "declined";
  const finalized = await finalizeDecision(db, requestId, actorId, status, now);
  if (!finalized) {
    const current = await getJoinRequest({ db, requestId });
    if (current && (current.status === "approved" || current.status === "declined")) {
      await commitDecisionReceipt(db, requestId, owner, current, now);
      return { ok: true, won: false, alreadyDecided: true, request: current };
    }
    const unknown = current?.status === "deciding"
      ? await markOutcomeUnknown(db, requestId, "finalize_lost", now)
      : current;
    if (unknown?.status === "outcome_unknown" || unknown?.status === "deciding") {
      await commitDecisionReceipt(db, requestId, owner, { ...claimed, status: "outcome_unknown" }, now);
    }
    return {
      ok: false,
      reason: "outcome_unknown",
      ambiguous: true,
      won: false,
      request: unknown || current,
    };
  }

  await commitDecisionReceipt(db, requestId, owner, finalized, now);
  return { ok: true, won: true, alreadyDecided: false, request: finalized };
}

/**
 * Record a verified approve, decline, or not-applied result. Never calls
 * approveChatJoinRequest or declineChatJoinRequest. `deciding` may still be
 * in flight, so confirmStuckClaim is required for that status.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {string} options.requestId
 * @param {number} options.actorId
 * @param {'approved' | 'declined' | 'not_applied'} options.resolution
 * @param {boolean} [options.confirmStuckClaim]
 * @param {number} [options.now]
 */
export async function reconcileJoinOutcome(options) {
  const {
    db,
    apiInjected,
    requestId,
    actorId,
    resolution,
    confirmStuckClaim = false,
    now = Date.now(),
  } = options || {};
  const dbError = assertDb(db);
  if (dbError) return dbError;
  if (!Number.isSafeInteger(now)) return { ok: false, reason: "invalid_now" };
  if (resolution !== "approved" && resolution !== "declined" && resolution !== "not_applied") {
    return { ok: false, reason: "invalid_resolution" };
  }
  const row = await getJoinRequest({ db, requestId });
  if (!row) return { ok: false, reason: "not_found" };

  const access = await checkAdminAccess({
    apiInjected,
    chatId: row.chatId,
    userId: actorId,
    required: ["can_invite_users"],
  });
  if (!access.allowed) {
    return { ok: false, reason: access.reason || "forbidden", refused: true, request: row };
  }
  if (row.status === "deciding" && confirmStuckClaim !== true) {
    return { ok: false, reason: "decision_in_flight", request: row };
  }
  if (row.status !== "deciding" && row.status !== "outcome_unknown") {
    return { ok: false, reason: "invalid_state", request: row };
  }

  if (resolution === "not_applied") {
    const openKey = joinRequestOpenKey(row.chatId, row.userId);
    const updated = await db.run(
      `UPDATE gb_join_requests
       SET status = 'pending',
           decision = NULL,
           decided_by = NULL,
           decided_at = NULL,
           outcome_error = NULL,
           open_key = :open_key,
           updated_at = :now
       WHERE id = :id AND status IN ('deciding', 'outcome_unknown')
       RETURNING *`,
      { ":open_key": openKey, ":now": now, ":id": row.id },
    );
    if (updated.rows.length !== 1) {
      const current = await getJoinRequest({ db, requestId: row.id });
      return { ok: false, reason: "invalid_state", request: current };
    }
    await db.run(
      `DELETE FROM gb_idempotency WHERE scope = :scope AND idem_key = :key`,
      { ":scope": JOIN_REQUEST_DECISION_SCOPE, ":key": row.id },
    );
    return { ok: true, request: mapRequest(updated.rows[0]), calledApi: false };
  }

  const decision = resolution === "approved" ? "approve" : "decline";
  const updated = await db.run(
    `UPDATE gb_join_requests
     SET status = :status,
         decision = :decision,
         decided_by = :actor,
         decided_at = :now,
         outcome_error = NULL,
         open_key = NULL,
         updated_at = :now
     WHERE id = :id AND status IN ('deciding', 'outcome_unknown')
     RETURNING *`,
    {
      ":status": resolution,
      ":decision": decision,
      ":actor": actorId,
      ":now": now,
      ":id": row.id,
    },
  );
  if (updated.rows.length !== 1) {
    const current = await getJoinRequest({ db, requestId: row.id });
    return { ok: false, reason: "invalid_state", request: current };
  }
  return { ok: true, request: mapRequest(updated.rows[0]), calledApi: false };
}

/**
 * Callback route handler for `jrq`. Answers the callback and delegates to decideJoinRequest.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {object} options.query
 * @param {string} options.payload
 * @param {(text?: string, showAlert?: boolean) => Promise<void>} [options.answer]
 * @param {number} [options.staffChatId]
 * @param {string} [options.owner]
 * @param {number} [options.now]
 * @param {number} [options.leaseMs]
 */
export async function handleJoinRequestCallback(options) {
  const { db, apiInjected, query, payload, answer, staffChatId, owner, now, leaseMs } = options || {};
  const reply = async (text, showAlert = false) => {
    if (typeof answer === "function") await answer(text, showAlert);
  };

  if (!query?.from || query.from.is_bot === true) {
    await reply("This action could not be completed.", true);
    return { ok: false, reason: query?.from?.is_bot ? "skip_bot" : "missing_actor" };
  }
  const decoded = decodeJoinDecision(payload);
  if (!decoded) {
    await reply("This button is unavailable.", true);
    return { ok: false, reason: "invalid_payload" };
  }
  if (staffChatId != null) {
    const callbackChatId = query.message?.chat?.id;
    if (callbackChatId !== Number(staffChatId)) {
      await reply("This button belongs to another chat.", true);
      return { ok: false, reason: "staff_chat_mismatch" };
    }
  }

  const result = await decideJoinRequest({
    db,
    apiInjected,
    requestId: decoded.requestId,
    actorId: query.from.id,
    decision: decoded.decision,
    owner: typeof owner === "string" && owner.length > 0 ? owner : freshOwner(),
    now,
    leaseMs,
  });

  if (result.reason === "outcome_unknown") {
    await reply("Outcome unknown. This decision was not retried.", true);
  } else if (result.refused) {
    await reply("You can't decide this request.", true);
  } else if (result.reason === "decision_in_flight") {
    await reply("A decision is already in progress.");
  } else if (result.ok && result.request?.status === "approved") {
    await reply(result.won ? "Approved" : "Already decided");
  } else if (result.ok && result.request?.status === "declined") {
    await reply(result.won ? "Declined" : "Already decided");
  } else if (!result.ok) {
    await reply("This action could not be completed.", true);
  } else {
    await reply();
  }
  return result;
}

/**
 * @param {SdkDb} db
 * @returns {{ ok: false, reason: string } | null}
 */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function" || typeof db.all !== "function") {
    return { ok: false, reason: "missing_db" };
  }
  return null;
}

/**
 * @param {number} now
 * @param {number} leaseMs
 * @returns {{ ok: false, reason: string } | null}
 */
function assertClock(now, leaseMs) {
  if (!Number.isSafeInteger(now)) return { ok: false, reason: "invalid_now" };
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) return { ok: false, reason: "invalid_lease" };
  return null;
}

/**
 * @param {string} owner
 * @returns {{ ok: false, reason: string } | null}
 */
function assertOwner(owner) {
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 128) {
    return { ok: false, reason: "invalid_owner" };
  }
  return null;
}

/**
 * @param {unknown} error
 */
function leaseFailure(error) {
  const message = error instanceof Error ? error.message : "lease_failed";
  return { ok: false, reason: message.slice(0, 160) || "lease_failed" };
}

/**
 * @param {object} request
 * @returns {{ ok: true, chatId: number, userId: number, userChatId: number | null, requestDate: number, bio: string | null, inviteLink: string | null } | { ok: false, reason: string }}
 */
function parseChatJoinRequest(request) {
  if (!request || typeof request !== "object") return { ok: false, reason: "invalid_request" };
  const chatId = request.chat && request.chat.id;
  const user = request.from;
  if (!Number.isSafeInteger(chatId) || chatId === 0) return { ok: false, reason: "invalid_request" };
  if (!user || user.is_bot === true || !Number.isSafeInteger(user.id) || user.id <= 0) {
    return { ok: false, reason: user?.is_bot ? "skip_bot" : "invalid_request" };
  }
  if (!Number.isSafeInteger(request.date) || request.date <= 0) return { ok: false, reason: "invalid_request" };
  let userChatId = null;
  if (request.user_chat_id != null) {
    if (!Number.isSafeInteger(request.user_chat_id)) return { ok: false, reason: "invalid_request" };
    userChatId = request.user_chat_id;
  }
  let bio = null;
  if (typeof request.bio === "string") {
    const trimmed = request.bio.trim();
    bio = trimmed.length === 0 ? null : trimmed.slice(0, MAX_BIO);
  }
  let inviteLink = null;
  const rawLink = request.invite_link && request.invite_link.invite_link;
  if (typeof rawLink === "string" && rawLink.trim().length > 0) {
    inviteLink = rawLink.trim().slice(0, MAX_INVITE);
  }
  return {
    ok: true,
    chatId,
    userId: user.id,
    userChatId,
    requestDate: request.date,
    bio,
    inviteLink,
  };
}

/**
 * @param {object} row
 * @returns {JoinRequest}
 */
function mapRequest(row) {
  return {
    id: String(row.id),
    chatId: Number(row.chat_id),
    userId: Number(row.user_id),
    userChatId: row.user_chat_id == null ? null : Number(row.user_chat_id),
    requestDate: Number(row.request_date),
    bio: row.bio == null ? null : String(row.bio),
    inviteLink: row.invite_link == null ? null : String(row.invite_link),
    status: /** @type {JoinRequest['status']} */ (String(row.status)),
    decision: row.decision == null ? null : /** @type {'approve' | 'decline'} */ (String(row.decision)),
    decidedBy: row.decided_by == null ? null : Number(row.decided_by),
    decidedAt: row.decided_at == null ? null : Number(row.decided_at),
    openKey: row.open_key == null ? null : String(row.open_key),
    outcomeError: row.outcome_error == null ? null : String(row.outcome_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * @param {SdkDb} db
 * @param {string} openKey
 */
async function getByOpenKey(db, openKey) {
  const row = await db.get(`SELECT * FROM gb_join_requests WHERE open_key = :open_key`, {
    ":open_key": openKey,
  });
  return row ? mapRequest(row) : null;
}

/**
 * @param {SdkDb} db
 * @param {{ chatId: number, userId: number, userChatId: number | null, requestDate: number, bio: string | null, inviteLink: string | null }} parsed
 * @param {string} openKey
 * @param {number} now
 */
async function insertPending(db, parsed, openKey, now) {
  const attempts = 4;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const id = newRequestId();
    try {
      const inserted = await db.run(
        `INSERT INTO gb_join_requests (
           id, chat_id, user_id, user_chat_id, request_date, bio, invite_link,
           status, decision, decided_by, decided_at, open_key, outcome_error,
           created_at, updated_at
         ) VALUES (
           :id, :chat_id, :user_id, :user_chat_id, :request_date, :bio, :invite_link,
           'pending', NULL, NULL, NULL, :open_key, NULL,
           :now, :now
         )
         ON CONFLICT(open_key) DO NOTHING
         RETURNING *`,
        {
          ":id": id,
          ":chat_id": parsed.chatId,
          ":user_id": parsed.userId,
          ":user_chat_id": parsed.userChatId,
          ":request_date": parsed.requestDate,
          ":bio": parsed.bio,
          ":invite_link": parsed.inviteLink,
          ":open_key": openKey,
          ":now": now,
        },
      );
      if (inserted.rows.length === 1) {
        return { request: mapRequest(inserted.rows[0]), created: true };
      }
      const existing = await getByOpenKey(db, openKey);
      if (!existing) throw new Error("join request missing after open_key conflict");
      return { request: existing, created: false };
    } catch (error) {
      lastError = error;
      if (!isRowIdConflict(error)) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("join request id conflict");
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {'approve' | 'decline'} decision
 * @param {number} actorId
 * @param {number} now
 * @returns {Promise<JoinRequest | null>}
 */
async function claimPending(db, requestId, decision, actorId, now) {
  const updated = await db.run(
    `UPDATE gb_join_requests
     SET status = 'deciding',
         decision = :decision,
         decided_by = :actor,
         decided_at = :now,
         updated_at = :now
     WHERE id = :id AND status = 'pending'
     RETURNING *`,
    { ":decision": decision, ":actor": actorId, ":now": now, ":id": requestId },
  );
  return updated.rows.length === 1 ? mapRequest(updated.rows[0]) : null;
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {number} actorId
 * @param {'approved' | 'declined'} status
 * @param {number} now
 * @returns {Promise<JoinRequest | null>}
 */
async function finalizeDecision(db, requestId, actorId, status, now) {
  const updated = await db.run(
    `UPDATE gb_join_requests
     SET status = :status,
         open_key = NULL,
         outcome_error = NULL,
         updated_at = :now
     WHERE id = :id AND status = 'deciding' AND decided_by = :actor
     RETURNING *`,
    { ":status": status, ":now": now, ":actor": actorId, ":id": requestId },
  );
  return updated.rows.length === 1 ? mapRequest(updated.rows[0]) : null;
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {string} errorText
 * @param {number} now
 * @returns {Promise<JoinRequest | null>}
 */
async function markOutcomeUnknown(db, requestId, errorText, now) {
  const updated = await db.run(
    `UPDATE gb_join_requests
     SET status = 'outcome_unknown',
         outcome_error = :error,
         open_key = COALESCE(open_key, chat_id || ':' || user_id),
         updated_at = :now
     WHERE id = :id AND status IN ('pending', 'deciding')
     RETURNING *`,
    { ":error": String(errorText || "api_failed").slice(0, MAX_ERROR), ":now": now, ":id": requestId },
  );
  if (updated.rows.length === 1) return mapRequest(updated.rows[0]);
  return getJoinRequest({ db, requestId });
}

/**
 * @param {SdkDb} db
 * @param {JoinRequest} row
 * @param {unknown} receipt
 * @param {number} now
 */
async function replayCommittedDecision(db, row, receipt, now) {
  const status = receipt && typeof receipt.status === "string" ? receipt.status : "";
  if (status === "outcome_unknown") {
    const repaired = row.status === "pending" || row.status === "deciding"
      ? await markOutcomeUnknown(db, row.id, row.outcomeError || "outcome_unknown", now)
      : row;
    return {
      ok: false,
      reason: "outcome_unknown",
      ambiguous: true,
      won: false,
      replayed: true,
      request: repaired || row,
    };
  }
  if (status === "approved" || status === "declined") {
    let current = row;
    if (row.status === "pending" || row.status === "deciding") {
      const restored = await db.run(
        `UPDATE gb_join_requests
         SET status = :status, open_key = NULL, updated_at = :now
         WHERE id = :id AND status IN ('pending', 'deciding')
         RETURNING *`,
        { ":status": status, ":now": now, ":id": row.id },
      );
      if (restored.rows.length === 1) current = mapRequest(restored.rows[0]);
    }
    return { ok: true, won: false, alreadyDecided: true, replayed: true, request: current };
  }
  return { ok: false, reason: "outcome_unknown", ambiguous: true, won: false, replayed: true, request: row };
}

/**
 * @param {JoinRequest | null} current
 */
function decisionLost(current) {
  if (!current) return { ok: false, reason: "not_found", won: false };
  if (current.status === "approved" || current.status === "declined") {
    return { ok: true, won: false, alreadyDecided: true, request: current };
  }
  if (current.status === "outcome_unknown") {
    return { ok: false, reason: "outcome_unknown", ambiguous: true, won: false, request: current };
  }
  return { ok: false, reason: "decision_in_flight", won: false, request: current };
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {string} owner
 * @param {unknown} error
 * @param {number} now
 */
async function holdApiFailure(db, requestId, owner, error, now) {
  const parsed = readBotApiError(error, "api_failed");
  const unknown = await markOutcomeUnknown(db, requestId, parsed.description, now);
  const receipt = unknown || { id: requestId, status: "outcome_unknown", decision: null, decidedBy: null };
  await commitDecisionReceipt(db, requestId, owner, receipt, now);
  return {
    ok: false,
    reason: "outcome_unknown",
    ambiguous: true,
    won: false,
    ...(parsed.error_code === undefined ? {} : { error_code: parsed.error_code }),
    description: parsed.description,
    request: unknown,
  };
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {string} owner
 * @param {{ status?: string, decision?: string | null, decidedBy?: number | null }} request
 * @param {number} now
 */
async function commitDecisionReceipt(db, requestId, owner, request, now) {
  try {
    await commitIdempotencyLease({
      db,
      scope: JOIN_REQUEST_DECISION_SCOPE,
      key: requestId,
      owner,
      now,
      result: {
        status: request.status,
        decision: request.decision ?? null,
        decidedBy: request.decidedBy ?? null,
        requestId,
      },
    });
  } catch {
    // The row is already outcome_unknown or final. A failed receipt must not retry the Bot API.
  }
}

/**
 * @param {SdkDb} db
 * @param {string} requestId
 * @param {string} owner
 * @param {number} now
 */
async function abortDecisionLease(db, requestId, owner, now) {
  try {
    await abortIdempotencyLease({
      db,
      scope: JOIN_REQUEST_DECISION_SCOPE,
      key: requestId,
      owner,
      now,
    });
  } catch {
    // The conditional row claim already lost. Leaving the lease to expire is safe.
  }
}

/**
 * @param {SdkDb} db
 * @param {string} intakeKey
 * @param {string} owner
 * @param {number} now
 */
async function abortIntakeLease(db, intakeKey, owner, now) {
  try {
    await abortIdempotencyLease({
      db,
      scope: JOIN_REQUEST_INTAKE_SCOPE,
      key: intakeKey,
      owner,
      now,
    });
  } catch {
    // The unique open_key still prevents a second pending row after the lease expires.
  }
}

/** @type {number} */
let idBurst = 0;

function newRequestId() {
  idBurst = (idBurst + 1) % 1296;
  const time = Date.now().toString(36);
  const entropy = Math.floor(Math.random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0");
  const burst = idBurst.toString(36).padStart(2, "0");
  return `j${time}${entropy}${burst}`;
}

function freshOwner() {
  const entropy = Math.floor(Math.random() * 36 ** 10).toString(36);
  return `jrq${Date.now().toString(36)}${entropy}`.slice(0, 128);
}

/**
 * @param {unknown} error
 */
function isRowIdConflict(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /unique constraint failed: gb_join_requests\.id\b/i.test(message);
}
