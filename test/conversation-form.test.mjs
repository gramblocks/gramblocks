/**
 * Behavioral checks for conversation-form:
 * a stale step callback is rejected, two chats for one user stay isolated,
 * cancel and TTL clear the step, and bad input does not advance.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, before, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string} block
 * @param {string} file
 * @param {string} lib
 */
function copyBlock(block, file, lib) {
  copyFileSync(
    join(ROOT, "registry", block, "files", "tgcloud", "lib", "gramblocks", file),
    join(lib, file),
  );
}

function assembleInstallLayout() {
  const lib = join(mkdtempSync(join(tmpdir(), "gb-conversation-form-")), "lib");
  mkdirSync(lib, { recursive: true });
  copyBlock("optimistic-session", "optimistic-session.js", lib);
  copyBlock("callback-router", "callback-router.js", lib);
  copyBlock("conversation-form", "conversation-form.js", lib);
  return lib;
}

/** @type {Record<string, Function>} */
let formApi;
/** @type {Record<string, Function>} */
let sessions;
/** @type {Record<string, Function>} */
let routerApi;
/** @type {{ handle: Function }} */
let router;
/** @type {{ method: string, params: object }[]} */
const calls = [];

const env = {
  /** @type {ReturnType<typeof createSdkStyleDb> | null} */
  db: null,
  now: 1_700_000_000_000,
};

function createRouter() {
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (method === "answerCallbackQuery") return true;
    throw new Error(`Unexpected API call: ${method}`);
  };
  return routerApi.createCallbackRouter({ apiInjected });
}

/** @type {ReturnType<typeof formApi.defineConversationForm>} */
let form;

const userId = 7;
const chatA = 4242;
const chatB = -100123;

before(async () => {
  const lib = assembleInstallLayout();
  const load = (name) => import(pathToFileURL(join(lib, name)).href);
  sessions = await load("optimistic-session.js");
  routerApi = await load("callback-router.js");
  formApi = await load("conversation-form.js");
  form = formApi.defineConversationForm({
    formId: "order",
    ttlMs: 60_000,
    steps: [
      {
        id: "item",
        type: "choice",
        prompt: "What would you like?",
        choices: [
          { id: "tea", label: "Tea" },
          { id: "cake", label: "Cake" },
        ],
      },
      {
        id: "size",
        type: "choice",
        prompt: "What size?",
        choices: [
          { id: "s", label: "Small" },
          { id: "l", label: "Large" },
        ],
      },
      {
        id: "note",
        type: "text",
        prompt: "Add a note",
        minLength: 1,
        maxLength: 40,
        pattern: "^[A-Za-z0-9 ]+$",
      },
    ],
  });
  router = createRouter();
  formApi.registerConversationRoutes(router, {
    get db() {
      return env.db;
    },
    form,
    now: () => env.now,
  });
});

beforeEach(async () => {
  env.db = createSdkStyleDb();
  await installBlockSchemas(env.db, "optimistic-session");
  env.now = 1_700_000_000_000;
  calls.length = 0;
});

/**
 * @param {number} chatId
 * @param {number} [actor]
 */
function call(chatId, actor = userId) {
  return { db: env.db, form, chatId, userId: actor, now: () => env.now };
}

/**
 * @param {number} chatId
 * @param {string} data
 * @param {number} [actor]
 */
async function press(chatId, data, actor = userId) {
  const handled = await router.handle({
    id: `cq-${chatId}-${actor}-${calls.length}`,
    from: { id: actor, is_bot: false, first_name: "Ada" },
    data,
    message: {
      message_id: 1,
      date: 1,
      chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
    },
  });
  assert.equal(handled.handled, true, JSON.stringify(handled));
  return handled.result;
}

async function row(chatId, actor = userId) {
  return sessions.loadSession({
    db: env.db,
    scope: formApi.conversationScope(form.formId, chatId),
    userId: actor,
  });
}

describe("conversation-form", () => {
  it("ships a bot manifest that depends on optimistic-session and callback-router", () => {
    const manifest = JSON.parse(
      readFileSync(join(ROOT, "registry", "conversation-form", "block.json"), "utf8"),
    );
    assert.equal(manifest.id, "conversation-form");
    assert.equal(manifest.category, "bot");
    assert.deepEqual(manifest.dependencies, ["optimistic-session", "callback-router"]);
    assert.deepEqual(manifest.verification, ["local"]);
    assert.equal(manifest.verification.includes("live"), false);
  });

  it("rejects a stale step callback", async () => {
    const started = await formApi.startConversation(call(chatA));
    assert.equal(started.outcome, "started");
    assert.equal(started.stepId, "item");

    const keyboard = formApi.buildStepKeyboard(form, "item");
    const tea = keyboard.inline_keyboard[0][0].callback_data;
    assert.equal(tea, formApi.encodeStepCallback(form, "item", "tea"));
    assert.equal(routerApi.validateCallbackData(tea).ok, true);

    const advanced = await press(chatA, tea);
    assert.equal(advanced.outcome, "advanced");
    assert.equal(advanced.stepId, "size");
    assert.equal(advanced.answers.item, "tea");

    const beforeStale = await formApi.readConversation(call(chatA));
    const stale = await press(chatA, formApi.encodeStepCallback(form, "item", "cake"));
    assert.equal(stale.outcome, "rejected");
    assert.equal(stale.reason, "stale_step");
    assert.equal(stale.stepId, "size");
    assert.equal(stale.answers.item, "tea");

    const alert = calls.at(-1);
    assert.equal(alert.method, "answerCallbackQuery");
    assert.equal(alert.params.show_alert, true);
    assert.match(alert.params.text, /no longer active/);

    const afterStale = await formApi.readConversation(call(chatA));
    assert.equal(afterStale.outcome, "active");
    assert.equal(afterStale.stepId, "size");
    assert.equal(afterStale.version, beforeStale.version);
    assert.deepEqual(afterStale.answers, { item: "tea" });

    const current = await press(chatA, formApi.encodeStepCallback(form, "size", "s"));
    assert.equal(current.outcome, "advanced");
    assert.equal(current.stepId, "note");
    assert.deepEqual(current.answers, { item: "tea", size: "s" });
  });

  it("keeps two chats for one user isolated", async () => {
    assert.notEqual(
      formApi.conversationScope(form.formId, chatA),
      formApi.conversationScope(form.formId, chatB),
    );

    const first = await formApi.startConversation(call(chatA));
    const second = await formApi.startConversation(call(chatB));
    assert.equal(first.stepId, "item");
    assert.equal(second.stepId, "item");

    await press(chatA, formApi.encodeStepCallback(form, "item", "tea"));
    const privateChat = await formApi.readConversation(call(chatA));
    const groupChat = await formApi.readConversation(call(chatB));
    assert.equal(privateChat.stepId, "size");
    assert.deepEqual(privateChat.answers, { item: "tea" });
    assert.equal(groupChat.stepId, "item");
    assert.deepEqual(groupChat.answers, {});

    await press(chatB, formApi.encodeStepCallback(form, "item", "cake"));
    const privateAfter = await formApi.readConversation(call(chatA));
    const groupAfter = await formApi.readConversation(call(chatB));
    assert.deepEqual(privateAfter.answers, { item: "tea" });
    assert.equal(privateAfter.stepId, "size");
    assert.deepEqual(groupAfter.answers, { item: "cake" });
    assert.equal(groupAfter.stepId, "size");

    const intruder = await press(chatA, formApi.encodeStepCallback(form, "size", "l"), 8);
    assert.equal(intruder.outcome, "absent");
    const owner = await formApi.readConversation(call(chatA));
    assert.equal(owner.stepId, "size");
    assert.deepEqual(owner.answers, { item: "tea" });
    assert.equal(await row(chatA, 8), null);

    const storedA = await row(chatA);
    const storedB = await row(chatB);
    assert.equal(storedA.state.chatId, chatA);
    assert.equal(storedB.state.chatId, chatB);
    assert.notEqual(storedA.scope, storedB.scope);
  });

  it("clears the step on cancel and on TTL", async () => {
    await formApi.startConversation(call(chatA));
    await formApi.startConversation(call(chatB));
    await press(chatA, formApi.encodeStepCallback(form, "item", "tea"));

    const keyboard = formApi.buildStepKeyboard(form, "size");
    const cancelData = keyboard.inline_keyboard.at(-1)[0].callback_data;
    assert.equal(cancelData, formApi.encodeCancelCallback(form));

    const wrongForm = await press(chatA, routerApi.encodeCallbackData(form.cancelRoute, "other"));
    assert.equal(wrongForm.outcome, "rejected");
    assert.equal(wrongForm.reason, "form_mismatch");
    assert.equal((await formApi.readConversation(call(chatA))).stepId, "size");

    const cancelled = await press(chatA, cancelData);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.cleared, true);
    assert.equal((await formApi.readConversation(call(chatA))).outcome, "absent");
    assert.equal(await row(chatA), null);
    const otherChat = await formApi.readConversation(call(chatB));
    assert.equal(otherChat.outcome, "active");
    assert.equal(otherChat.stepId, "item");

    const laterChat = 9001;
    env.now = 10_000;
    const older = await formApi.startConversation(call(chatA));
    assert.equal(older.expiresAt, 70_000);
    env.now = 40_000;
    const newer = await formApi.startConversation(call(laterChat));
    assert.equal(newer.expiresAt, 100_000);

    env.now = 69_999;
    assert.equal((await formApi.readConversation(call(chatA))).outcome, "active");
    env.now = 70_000;
    const expired = await formApi.readConversation(call(chatA));
    assert.equal(expired.outcome, "expired");
    assert.equal(expired.cleared, true);
    assert.equal(await row(chatA), null);
    const stillOpen = await formApi.readConversation(call(laterChat));
    assert.equal(stillOpen.outcome, "active");
    assert.equal(stillOpen.stepId, "item");

    const replay = await press(chatA, formApi.encodeStepCallback(form, "item", "tea"));
    assert.equal(replay.outcome, "absent");
    assert.equal(await row(chatA), null);
    assert.equal((await formApi.readConversation(call(laterChat))).stepId, "item");
  });

  it("does not advance on bad input", async () => {
    await formApi.startConversation(call(chatA));
    const opened = await formApi.readConversation(call(chatA));

    const unknownChoice = await press(
      chatA,
      routerApi.encodeCallbackData(form.stepRoute, `${form.formId}|item|nope`),
    );
    assert.equal(unknownChoice.outcome, "invalid");
    assert.equal(unknownChoice.reason, "bad_input");
    assert.equal(unknownChoice.stepId, "item");

    const textOnChoice = await formApi.submitConversationText({ ...call(chatA), text: "tea" });
    assert.equal(textOnChoice.outcome, "invalid");
    assert.equal(textOnChoice.reason, "bad_input");
    assert.equal(textOnChoice.stepId, "item");

    const malformed = await press(chatA, routerApi.encodeCallbackData(form.stepRoute, "nope"));
    assert.equal(malformed.outcome, "invalid");
    assert.equal(malformed.reason, "bad_input");

    const stillItem = await formApi.readConversation(call(chatA));
    assert.equal(stillItem.stepId, "item");
    assert.equal(stillItem.version, opened.version);
    assert.deepEqual(stillItem.answers, {});

    await press(chatA, formApi.encodeStepCallback(form, "item", "tea"));
    await press(chatA, formApi.encodeStepCallback(form, "size", "s"));
    const note = await formApi.readConversation(call(chatA));
    assert.equal(note.stepId, "note");

    for (const text of ["", "   ", "hello!", "a".repeat(41)]) {
      const refused = await formApi.submitConversationText({ ...call(chatA), text });
      assert.equal(refused.outcome, "invalid");
      assert.equal(refused.reason, "bad_input");
      assert.equal(refused.stepId, "note");
      assert.equal(refused.answers.note, undefined);
    }
    const notAString = await formApi.submitConversationText({ ...call(chatA), text: 12 });
    assert.equal(notAString.outcome, "invalid");

    const unchanged = await formApi.readConversation(call(chatA));
    assert.equal(unchanged.stepId, "note");
    assert.equal(unchanged.version, note.version);
    assert.deepEqual(unchanged.answers, { item: "tea", size: "s" });

    const accepted = await formApi.submitConversationText({ ...call(chatA), text: "  hello  " });
    assert.equal(accepted.outcome, "completed");
    assert.equal(accepted.cleared, true);
    assert.equal(accepted.answers.note, "hello");
    assert.equal(await row(chatA), null);

    const afterDone = await press(chatA, formApi.encodeStepCallback(form, "item", "cake"));
    assert.equal(afterDone.outcome, "absent");
    assert.equal(await row(chatA), null);
  });

  it("drops a compare-and-swap loser without overwriting the stored step", async () => {
    await formApi.startConversation(call(chatA));
    let firstUpdate = true;
    /** @type {() => void} */
    let releaseFirst;
    const firstWaiting = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    /** @type {() => void} */
    let releaseWrite;
    const firstMayWrite = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    const originalRun = env.db.run.bind(env.db);
    env.db.run = async (query, params) => {
      if (typeof query === "string" && query.includes("UPDATE gb_sessions") && firstUpdate) {
        firstUpdate = false;
        releaseFirst();
        await firstMayWrite;
      }
      return originalRun(query, params);
    };

    const teaQuery = {
      id: "tea",
      from: { id: userId },
      data: formApi.encodeStepCallback(form, "item", "tea"),
      message: { message_id: 1, chat: { id: chatA, type: "private" }, date: 1 },
    };
    const cakeQuery = {
      ...teaQuery,
      id: "cake",
      data: formApi.encodeStepCallback(form, "item", "cake"),
    };
    const teaPromise = formApi.applyConversationCallback({ ...call(chatA), query: teaQuery });
    try {
      await firstWaiting;
      const cake = await formApi.applyConversationCallback({ ...call(chatA), query: cakeQuery });
      releaseWrite();
      const tea = await teaPromise;
      assert.equal(cake.outcome, "advanced");
      assert.equal(cake.answers.item, "cake");
      assert.equal(tea.outcome, "conflict");
      assert.equal(tea.answers.item, undefined);
      const stored = await formApi.readConversation(call(chatA));
      assert.equal(stored.stepId, "size");
      assert.deepEqual(stored.answers, { item: "cake" });
    } finally {
      releaseWrite();
      await teaPromise;
    }
  });
});
