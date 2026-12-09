/**
 * Multi-step Telegram form with per-chat isolation, cancel, and TTL.
 *
 * Sessions live in optimistic-session, keyed by conversationScope(formId, chatId)
 * and the Telegram user id. Choice and cancel buttons are callback-router
 * payloads. The version in each button binds it to the state that rendered it.
 * Invalid text or an unknown choice does not write a new step. Cancel and an
 * expired TTL delete the row.
 */

import { clearSession, createSession, loadSession, saveSession } from "./optimistic-session.js";
import { encodeCallbackData, decodeCallbackData } from "./callback-router.js";

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

export const DEFAULT_STEP_ROUTE = "cf";
export const DEFAULT_CANCEL_ROUTE = "cfc";

const TOKEN_RE = /^[A-Za-z0-9_-]{1,16}$/;
const ROUTE_RE = /^[A-Za-z0-9_-]{1,24}$/;
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_STEPS = 8;
const MAX_CHOICES = 8;

/**
 * @typedef {object} ChoiceOption
 * @property {string} id
 * @property {string} label
 */

/**
 * @typedef {object} FormStep
 * @property {string} id
 * @property {'text' | 'choice'} type
 * @property {string} prompt
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {RegExp | null} [pattern]
 * @property {readonly ChoiceOption[]} [choices]
 * @property {Set<string>} [choiceIds]
 */

/**
 * @typedef {object} ConversationForm
 * @property {string} formId
 * @property {number} ttlMs
 * @property {readonly FormStep[]} steps
 * @property {Map<string, FormStep>} stepById
 * @property {string} stepRoute
 * @property {string} cancelRoute
 */

/**
 * @param {object} spec
 * @param {string} spec.formId
 * @param {number} spec.ttlMs
 * @param {object[]} spec.steps
 * @param {string} [spec.stepRoute]
 * @param {string} [spec.cancelRoute]
 * @returns {ConversationForm}
 */
export function defineConversationForm(spec) {
  if (!spec || typeof spec !== "object") {
    throw new Error("form spec is required");
  }
  const formId = requireToken(spec.formId, "formId");
  if (!Number.isSafeInteger(spec.ttlMs) || spec.ttlMs < 1 || spec.ttlMs > MAX_TTL_MS) {
    throw new Error("ttlMs must be an integer from 1 to 30 days in milliseconds");
  }
  if (!Array.isArray(spec.steps) || spec.steps.length < 1 || spec.steps.length > MAX_STEPS) {
    throw new Error(`steps must contain 1..${MAX_STEPS} steps`);
  }
  const stepRoute = requireRoute(spec.stepRoute, DEFAULT_STEP_ROUTE, "stepRoute");
  const cancelRoute = requireRoute(spec.cancelRoute, DEFAULT_CANCEL_ROUTE, "cancelRoute");
  if (stepRoute === cancelRoute) {
    throw new Error("stepRoute and cancelRoute must differ");
  }

  /** @type {FormStep[]} */
  const steps = [];
  /** @type {Map<string, FormStep>} */
  const stepById = new Map();
  for (const raw of spec.steps) {
    if (!raw || (raw.type !== "text" && raw.type !== "choice")) {
      throw new Error("step type must be text or choice");
    }
    const step = raw.type === "choice" ? defineChoiceStep(raw) : defineTextStep(raw);
    if (stepById.has(step.id)) {
      throw new Error(`duplicate step ${step.id}`);
    }
    stepById.set(step.id, step);
    steps.push(step);
  }

  const sampleVersion = "a".repeat(32);
  for (const step of steps) {
    if (step.type !== "choice") continue;
    for (const choice of step.choices) {
      encodeCallbackData(stepRoute, `${sampleVersion}|${choice.id}`);
    }
  }
  encodeCallbackData(cancelRoute, sampleVersion);

  return Object.freeze({
    formId,
    ttlMs: spec.ttlMs,
    steps: Object.freeze(steps),
    stepById,
    stepRoute,
    cancelRoute,
  });
}

/**
 * Session scope for one form in one chat. The user id is the other key,
 * so the same person in two chats does not share a step.
 *
 * @param {string} formId
 * @param {number} chatId
 * @returns {string}
 */
export function conversationScope(formId, chatId) {
  requireToken(formId, "formId");
  assertChatUser(chatId, 1);
  return `cf:${formId}:${chatId}`;
}

/**
 * @param {ConversationForm} form
 * @param {string} stepId
 * @param {string} choiceId
 * @param {string | number} version Version of the displayed form state.
 * @returns {string}
 */
export function encodeStepCallback(form, stepId, choiceId, version) {
  assertForm(form);
  const step = form.stepById.get(stepId);
  if (!step || step.type !== "choice" || !step.choiceIds.has(choiceId)) {
    throw new Error("choice is not on this step");
  }
  return encodeCallbackData(form.stepRoute, `${buttonVersion(version)}|${choiceId}`);
}

/**
 * @param {ConversationForm} form
 * @param {string | number} version Version of the displayed form state.
 * @returns {string}
 */
export function encodeCancelCallback(form, version) {
  assertForm(form);
  return encodeCallbackData(form.cancelRoute, buttonVersion(version));
}

/**
 * Inline keyboard for the current step, including cancel.
 *
 * @param {ConversationForm} form
 * @param {string} stepId
 * @param {string | number} version Version of the displayed form state.
 * @returns {{ inline_keyboard: { text: string, callback_data: string }[][] }}
 */
export function buildStepKeyboard(form, stepId, version) {
  assertForm(form);
  const step = form.stepById.get(stepId);
  if (!step) throw new Error("unknown step");
  /** @type {{ text: string, callback_data: string }[][]} */
  const rows = [];
  if (step.type === "choice") {
    for (const choice of step.choices) {
      rows.push([{ text: choice.label, callback_data: encodeStepCallback(form, stepId, choice.id, version) }]);
    }
  }
  rows.push([{ text: "Cancel", callback_data: encodeCancelCallback(form, version) }]);
  return { inline_keyboard: rows };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {number | (() => number)} [options.now]
 */
export async function startConversation(options) {
  assertCall(options);
  const now = resolveNow(options.now);
  const loaded = await loadActive({ ...options, now });
  if (loaded.kind === "active") {
    return viewOf(options.form, loaded, "already_active");
  }
  if (loaded.kind === "conflict") return terminalView(loaded);
  const state = {
    formId: options.form.formId,
    chatId: options.chatId,
    stepId: options.form.steps[0].id,
    answers: {},
    expiresAt: now + options.form.ttlMs,
  };
  if (!Number.isSafeInteger(state.expiresAt)) {
    throw new Error("expiresAt is out of range");
  }
  const created = await createSession({
    db: options.db,
    scope: conversationScope(options.form.formId, options.chatId),
    userId: options.userId,
    state,
    now,
  });
  if (created.outcome !== "created") {
    const again = await readConversation({ ...options, now });
    if (again.outcome === "active") {
      return { ...again, outcome: "already_active" };
    }
    return { outcome: "conflict", stepId: null };
  }
  return {
    outcome: "started",
    stepId: state.stepId,
    prompt: options.form.steps[0].prompt,
    answers: {},
    version: created.version,
    expiresAt: state.expiresAt,
  };
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {number | (() => number)} [options.now]
 */
export async function readConversation(options) {
  assertCall(options);
  const loaded = await loadActive(options);
  const early = terminalView(loaded);
  if (early) return early;
  return viewOf(options.form, loaded, "active");
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {number | (() => number)} [options.now]
 */
export async function cancelConversation(options) {
  assertCall(options);
  const loaded = await loadActive(options);
  if (loaded.kind === "absent") {
    return { outcome: "absent", cleared: false, stepId: null };
  }
  if (loaded.kind !== "active") return terminalView(loaded);
  return clearLoaded(options.db, loaded);
}

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {string} options.text
 * @param {number | (() => number)} [options.now]
 */
export async function submitConversationText(options) {
  assertCall(options);
  const loaded = await loadActive(options);
  const early = terminalView(loaded);
  if (early) return early;
  const step = options.form.stepById.get(loaded.state.stepId);
  const value = step?.type === "text" ? normalizeText(step, options.text) : null;
  if (value == null) return invalidView(options.form, loaded);
  return commitAdvance(options.db, options.form, loaded, value, options.now);
}

/**
 * Apply one callback_query payload against the exact version displayed to its actor.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {object} options.query
 * @param {number | (() => number)} [options.now]
 */
export async function applyConversationCallback(options) {
  const form = options?.form;
  const query = options?.query;
  assertForm(form);
  if (!query || typeof query !== "object") {
    return { outcome: "rejected", reason: "bad_input", stepId: null };
  }
  const decoded = decodeCallbackData(query.data);
  if (!decoded) return { outcome: "rejected", reason: "bad_input", stepId: null };

  const chatId = query.message?.chat?.id;
  const userId = query.from?.id;
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    return { outcome: "rejected", reason: "missing_chat", stepId: null };
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { outcome: "rejected", reason: "missing_actor", stepId: null };
  }

  const call = { db: options.db, form, chatId, userId, now: options.now };
  const cancelling = decoded.route === form.cancelRoute;
  if (!cancelling && decoded.route !== form.stepRoute) {
    return { outcome: "rejected", reason: "unknown_route", stepId: null };
  }

  const loaded = await loadActive(call);
  const early = terminalView(loaded);
  if (early) return early;
  const [version, choice, extra] = decoded.payload.split("|");
  const validChoice = cancelling ? choice === undefined : extra === undefined && TOKEN_RE.test(choice ?? "");
  if (!validButtonVersion(version) || !validChoice) {
    return invalidView(form, loaded);
  }
  if (version !== String(loaded.version)) {
    return {
      outcome: "rejected",
      reason: "stale_step",
      stepId: loaded.state.stepId,
      prompt: form.stepById.get(loaded.state.stepId)?.prompt ?? null,
      answers: { ...loaded.state.answers },
      version: loaded.version,
    };
  }
  if (cancelling) return clearLoaded(options.db, loaded);

  const step = form.stepById.get(loaded.state.stepId);
  if (step.type !== "choice" || !step.choiceIds.has(choice)) {
    return invalidView(form, loaded);
  }
  return commitAdvance(options.db, form, loaded, choice, options.now);
}

async function clearLoaded(db, loaded) {
  const { cleared } = await clearSession({
    db, scope: loaded.scope, userId: loaded.userId, expectedVersion: loaded.version,
  });
  return { outcome: cleared ? "cancelled" : "conflict", cleared, stepId: null };
}

/**
 * Register the form's step and cancel routes on a callback router.
 * `db` and `now` are read when a callback arrives.
 *
 * @param {{ register: (registration: { name: string, handler: Function }) => void }} router
 * @param {{ db: SdkDb, form: ConversationForm, now?: number | (() => number) }} options
 */
export function registerConversationRoutes(router, options) {
  if (!router || typeof router.register !== "function") {
    throw new Error("router with register is required");
  }
  assertForm(options?.form);
  const form = options.form;

  /**
   * @param {object} query
   */
  const run = (query) =>
    applyConversationCallback({
      db: options.db,
      form,
      query,
      now: options.now,
    });

  const handler = async (ctx) => {
    const result = await run(ctx.query);
    if (result.outcome === "rejected" && result.reason === "stale_step") {
      await ctx.answer("That step is no longer active.", true);
    } else if (result.outcome === "invalid") {
      await ctx.answer("That answer is not accepted.", true);
    } else if (result.outcome === "expired" || (result.outcome === "absent" && result.stepId == null)) {
      await ctx.answer("This form is no longer active.", true);
    }
    return result;
  };

  router.register({ name: form.stepRoute, handler });
  router.register({ name: form.cancelRoute, handler });
}

/**
 * @param {object} raw
 * @returns {FormStep}
 */
function defineTextStep(raw) {
  const id = requireToken(raw?.id, "step id");
  const prompt = requirePrompt(raw?.prompt);
  const minLength = raw.minLength ?? 1;
  const maxLength = raw.maxLength ?? 256;
  if (!Number.isSafeInteger(minLength) || minLength < 0 || minLength > 4096) {
    throw new Error("minLength must be an integer 0..4096");
  }
  if (!Number.isSafeInteger(maxLength) || maxLength < 1 || maxLength > 4096 || maxLength < minLength) {
    throw new Error("maxLength must be an integer between minLength and 4096");
  }
  let pattern = null;
  if (raw.pattern != null) {
    if (typeof raw.pattern !== "string" || raw.pattern.length < 1 || raw.pattern.length > 200) {
      throw new Error("pattern must be a string of 1..200 characters");
    }
    try {
      pattern = new RegExp(raw.pattern);
    } catch {
      throw new Error("pattern is not a valid regular expression");
    }
  }
  return Object.freeze({ id, type: "text", prompt, minLength, maxLength, pattern });
}

/**
 * @param {object} raw
 * @returns {FormStep}
 */
function defineChoiceStep(raw) {
  const id = requireToken(raw?.id, "step id");
  const prompt = requirePrompt(raw?.prompt);
  if (!Array.isArray(raw.choices) || raw.choices.length < 1 || raw.choices.length > MAX_CHOICES) {
    throw new Error(`a choice step needs 1..${MAX_CHOICES} choices`);
  }
  /** @type {ChoiceOption[]} */
  const choices = [];
  const choiceIds = new Set();
  for (const choice of raw.choices) {
    const choiceId = requireToken(choice?.id, "choice id");
    if (choiceIds.has(choiceId)) throw new Error(`duplicate choice ${choiceId}`);
    choiceIds.add(choiceId);
    choices.push(Object.freeze({ id: choiceId, label: requireLabel(choice?.label) }));
  }
  return Object.freeze({
    id,
    type: "choice",
    prompt,
    choices: Object.freeze(choices),
    choiceIds,
  });
}

/**
 * @param {ConversationForm} form
 * @param {{ kind: 'active', state: StoredState, version: string | number }} loaded
 * @param {string} outcome
 */
function viewOf(form, loaded, outcome) {
  const step = form.stepById.get(loaded.state.stepId);
  return {
    outcome,
    stepId: loaded.state.stepId,
    prompt: step?.prompt ?? null,
    answers: { ...loaded.state.answers },
    version: loaded.version,
    expiresAt: loaded.state.expiresAt,
  };
}

/**
 * @param {ConversationForm} form
 * @param {{ state: StoredState, version: string | number }} loaded
 */
function invalidView(form, loaded) {
  const current = viewOf(form, loaded, "invalid");
  return { ...current, reason: "bad_input" };
}

/**
 * @param {{ kind: string }} loaded
 */
function terminalView(loaded) {
  if (loaded.kind === "active") return null;
  if (loaded.kind === "conflict") return { outcome: "conflict", cleared: false, stepId: null };
  if (loaded.kind === "expired") return { outcome: "expired", cleared: true, stepId: null };
  if (loaded.kind === "absent") return { outcome: "absent", stepId: null };
  return { outcome: "rejected", reason: "bad_input", cleared: true, stepId: null };
}

/**
 * @param {SdkDb} db
 * @param {ConversationForm} form
 * @param {{ scope: string, userId: number, version: string | number, state: StoredState }} loaded
 * @param {string} value
 * @param {number | (() => number)} [now]
 */
async function commitAdvance(db, form, loaded, value, now) {
  const index = form.steps.findIndex((step) => step.id === loaded.state.stepId);
  const answers = { ...loaded.state.answers, [loaded.state.stepId]: value };
  const next = form.steps[index + 1];
  if (!next) {
    const cleared = await clearSession({
      db,
      scope: loaded.scope,
      userId: loaded.userId,
      expectedVersion: loaded.version,
    });
    if (!cleared.cleared) {
      return {
        outcome: "conflict",
        stepId: loaded.state.stepId,
        answers: { ...loaded.state.answers },
        version: loaded.version,
      };
    }
    return { outcome: "completed", cleared: true, stepId: null, answers };
  }

  const saved = await saveSession({
    db,
    scope: loaded.scope,
    userId: loaded.userId,
    expectedVersion: loaded.version,
    state: {
      formId: form.formId,
      chatId: loaded.state.chatId,
      stepId: next.id,
      answers,
      expiresAt: loaded.state.expiresAt,
    },
    now: resolveNow(now),
  });
  if (saved.outcome !== "saved") {
    return {
      outcome: "conflict",
      stepId: loaded.state.stepId,
      answers: { ...loaded.state.answers },
      version: loaded.version,
    };
  }
  return {
    outcome: "advanced",
    stepId: next.id,
    prompt: next.prompt,
    answers,
    version: saved.version,
    expiresAt: loaded.state.expiresAt,
  };
}

/**
 * @typedef {object} StoredState
 * @property {string} formId
 * @property {number} chatId
 * @property {string} stepId
 * @property {Record<string, string>} answers
 * @property {number} expiresAt
 */

/**
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {ConversationForm} options.form
 * @param {number} options.chatId
 * @param {number} options.userId
 * @param {number | (() => number)} [options.now]
 */
async function loadActive(options) {
  const now = resolveNow(options.now);
  const scope = conversationScope(options.form.formId, options.chatId);
  const row = await loadSession({ db: options.db, scope, userId: options.userId });
  if (!row) return { kind: "absent" };
  const state = parseStored(row.state, options.form, options.chatId);
  if (!state || now >= state.expiresAt) {
    const { cleared } = await clearSession({ db: options.db, scope, userId: options.userId, expectedVersion: row.version });
    return { kind: cleared ? (state ? "expired" : "corrupt") : "conflict" };
  }
  return { kind: "active", state, version: row.version, scope, userId: options.userId };
}

/**
 * @param {unknown} raw
 * @param {ConversationForm} form
 * @param {number} chatId
 * @returns {StoredState | null}
 */
function parseStored(raw, form, chatId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = /** @type {Record<string, unknown>} */ (raw);
  if (state.formId !== form.formId || state.chatId !== chatId) return null;
  if (typeof state.stepId !== "string" || !form.stepById.has(state.stepId)) return null;
  if (!Number.isSafeInteger(state.expiresAt) || state.expiresAt < 0) return null;
  if (!state.answers || typeof state.answers !== "object" || Array.isArray(state.answers)) return null;
  /** @type {Record<string, string>} */
  const answers = {};
  for (const [key, value] of Object.entries(state.answers)) {
    if (!form.stepById.has(key) || typeof value !== "string") return null;
    answers[key] = value;
  }
  return {
    formId: form.formId,
    chatId,
    stepId: state.stepId,
    answers,
    expiresAt: state.expiresAt,
  };
}

/**
 * @param {FormStep} step
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeText(step, raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length < step.minLength || text.length > step.maxLength) return null;
  if (step.pattern && !step.pattern.test(text)) return null;
  return text;
}

function validButtonVersion(value) {
  return /^(?:[0-9a-f]{32}|[1-9][0-9]{0,15})$/.test(value);
}

function buttonVersion(value) {
  const version = String(value);
  if (!validButtonVersion(version)) throw new TypeError("form buttons require the displayed form version");
  return version;
}

/**
 * @param {number | (() => number) | undefined} now
 * @returns {number}
 */
function resolveNow(now) {
  const value = typeof now === "function" ? now() : now == null ? Date.now() : now;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("now must be a non-negative safe integer epoch ms");
  }
  return value;
}

/**
 * @param {object} options
 */
function assertCall(options) {
  if (!options || typeof options !== "object") throw new Error("options are required");
  assertForm(options.form);
  assertChatUser(options.chatId, options.userId);
}

/**
 * @param {ConversationForm} form
 */
function assertForm(form) {
  if (!form || typeof form.formId !== "string" || !Array.isArray(form.steps) || form.steps.length < 1) {
    throw new Error("form must be created with defineConversationForm");
  }
}

/**
 * @param {number} chatId
 * @param {number} userId
 */
function assertChatUser(chatId, userId) {
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    throw new Error("chatId must be a non-zero safe integer");
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("userId must be a positive safe integer");
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireToken(value, label) {
  if (typeof value !== "string" || !TOKEN_RE.test(value)) {
    throw new Error(`${label} must match ${TOKEN_RE}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} fallback
 * @param {string} label
 * @returns {string}
 */
function requireRoute(value, fallback, label) {
  const route = value == null ? fallback : value;
  if (typeof route !== "string" || !ROUTE_RE.test(route)) {
    throw new Error(`${label} must match ${ROUTE_RE}`);
  }
  return route;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requirePrompt(value) {
  if (typeof value !== "string" || value.trim() !== value || value.length < 1 || value.length > 500) {
    throw new Error("prompt must be a 1..500 character string");
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireLabel(value) {
  if (typeof value !== "string" || value.trim() !== value || value.length < 1 || value.length > 64) {
    throw new Error("choice label must be a 1..64 character string");
  }
  if (/[\u0000-\u001F]/.test(value)) {
    throw new Error("choice label must not contain control characters");
  }
  return value;
}
