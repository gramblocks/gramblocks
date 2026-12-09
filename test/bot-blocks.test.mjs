import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, before } from "node:test";
import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");

const BLOCK_IDS = [
  "callback-router",
  "html-format",
  "admin-acl",
  "inline-menu",
  "required-channel-join",
  "join-captcha",
  "mod-locks",
  "mod-blocklist",
  "mod-report",
  "support-desk",
];

/** @type {string} */
let assembledLib;
/** @type {Record<string, any>} */
const mod = {};

/**
 * Assemble registry lib files into one directory (mirrors install layout).
 */
function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-bot-blocks-"));
  const lib = join(dir, "tgcloud", "lib", "gramblocks");
  mkdirSync(lib, { recursive: true });

  for (const id of BLOCK_IDS) {
    const filesRoot = join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks");
    if (!existsSync(filesRoot)) continue;
    for (const name of readdirSync(filesRoot)) {
      if (!name.endsWith(".js")) continue;
      // Skip schema fragments that import sdk/db — not loadable under plain Node.
      if (name.endsWith("-schema.js")) continue;
      const target = join(lib, name);
      // Copy (not symlink) so relative imports resolve inside the install layout.
      if (!existsSync(target)) {
        copyFileSync(join(filesRoot, name), target);
      }
    }
  }
  return lib;
}

before(async () => {
  assembledLib = assembleInstallLayout();
  const load = async (name) =>
    import(pathToFileURL(join(assembledLib, name)).href);

  mod.callbackRouter = await load("callback-router.js");
  mod.htmlFormat = await load("html-format.js");
  mod.adminAcl = await load("admin-acl.js");
  mod.inlineMenu = await load("inline-menu.js");
  mod.requiredChannelJoin = await load("required-channel-join.js");
  mod.joinCaptcha = await load("join-captcha.js");
  mod.modLocks = await load("mod-locks.js");
  mod.modBlocklist = await load("mod-blocklist.js");
  mod.modReport = await load("mod-report.js");
  mod.supportDesk = await load("support-desk.js");
});

/**
 * @param {Record<string, Function>} impl
 */
function fakeApi(impl = {}) {
  /** @type {object[]} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") {
      return impl[method](params);
    }
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

// —— Manifest integrity ————————————————————————————————————————————————

test("manifests exist, export paths align, verification statuses are genuine", () => {
  for (const id of BLOCK_IDS) {
    const manifestPath = join(REGISTRY, id, "block.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.id, id);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.ok(["bot", "community"].includes(manifest.category));
    assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 1);
    assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
    assert.ok(Array.isArray(manifest.verification) && manifest.verification.length >= 1);
    for (const status of manifest.verification) {
      assert.ok(["local", "emulation", "live"].includes(status));
      assert.notEqual(status, "live", "no live verification claimed without live harness");
    }

    const filesDir = join(REGISTRY, id, "files");
    const jsFiles = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name);
        if (name.isDirectory()) walk(p);
        else if (name.name.endsWith(".js")) jsFiles.push(p);
      }
    };
    walk(filesDir);
    assert.ok(jsFiles.length >= 1, `${id} must ship at least one source file`);

    const logicFiles = jsFiles.filter((p) => !p.endsWith("-schema.js"));
    assert.ok(logicFiles.length >= 1, `${id} must ship loadable logic`);
  }
});

test("dependency graph only references shipped bot/community blocks", () => {
  const known = new Set(BLOCK_IDS);
  for (const id of BLOCK_IDS) {
    const manifest = JSON.parse(
      readFileSync(join(REGISTRY, id, "block.json"), "utf8"),
    );
    for (const dep of manifest.dependencies || []) {
      assert.ok(known.has(dep), `${id} depends on missing ${dep}`);
    }
  }
});

// —— callback-router ————————————————————————————————————————————————

test("callback_data UTF-8 length enforced at 1..64 bytes", () => {
  const { validateCallbackData, encodeCallbackData, utf8ByteLength } =
    mod.callbackRouter;

  assert.equal(validateCallbackData("").ok, false);
  assert.equal(validateCallbackData("x").ok, true);

  const emoji = "😀"; // 4 bytes
  assert.equal(utf8ByteLength(emoji), 4);

  // 64 bytes exactly should pass validation when constructed carefully.
  const payload = "a".repeat(64 - "gb:r:".length);
  const data = encodeCallbackData("r", payload);
  assert.equal(utf8ByteLength(data), 64);
  assert.equal(validateCallbackData(data).ok, true);

  assert.throws(() => encodeCallbackData("r", payload + "x"));
});

test("callback router binds actor and chat; mismatches are answered", async () => {
  const { createCallbackRouter } = mod.callbackRouter;
  const { apiInjected, calls } = fakeApi({
    answerCallbackQuery: async () => true,
  });

  const router = createCallbackRouter({ apiInjected });
  let ran = false;
  router.register({
    name: "pay",
    resolveBinding: ({ payload }) => payload === "sku1" ? { userId: 42, chatId: -1001 } : null,
    handler: async () => {
      ran = true;
    },
  });

  const { data } = createCallbackRouter({ apiInjected }).encode("pay", "sku1");
  assert.throws(() => router.encode("pay", "sku1", { userId: 42 }));
  const unavailable = await router.handle({ id: "missing", from: { id: 42 }, data: "gb:pay:missing" });
  assert.equal(unavailable.reason, "binding_not_found");

  const foreign = await router.handle({
    id: "cq1",
    from: { id: 99, is_bot: false, first_name: "Eve" },
    data,
    message: { message_id: 1, chat: { id: -1001, type: "supergroup" }, date: 1 },
  });
  assert.equal(foreign.reason, "actor_mismatch");
  assert.equal(ran, false);
  assert.equal(calls.at(-1).params.show_alert, true);

  const wrongChat = await router.handle({
    id: "cq2",
    from: { id: 42, is_bot: false, first_name: "Ada" },
    data,
    message: { message_id: 1, chat: { id: -1002, type: "supergroup" }, date: 1 },
  });
  assert.equal(wrongChat.reason, "chat_mismatch");

  const ok = await router.handle({
    id: "cq3",
    from: { id: 42, is_bot: false, first_name: "Ada" },
    data,
    message: { message_id: 1, chat: { id: -1001, type: "supergroup" }, date: 1 },
  });
  assert.equal(ok.handled, true);
  assert.equal(ran, true);
});

test("callback router refuses duplicate and invalid route registrations", async () => {
  const { createCallbackRouter, encodeCallbackData } = mod.callbackRouter;
  const first = { name: "help", handler: () => "first" };
  const duplicate = { name: "help", handler: () => "duplicate" };
  const apiInjected = async () => true;
  assert.throws(() => createCallbackRouter({ apiInjected, routes: { first, duplicate } }), /already registered/);
  const router = createCallbackRouter({ apiInjected, routes: new Map([["first", first]]) });
  assert.throws(() => router.register(duplicate), /already registered/);
  assert.throws(() => router.register({ name: "invalid:route", handler() {} }), /valid route name/);
  assert.deepEqual(await router.handle({ id: "1", from: { id: 1 }, data: encodeCallbackData("help") }),
    { handled: true, result: "first" });
});

test("isCommandForBot respects @bot username targeting", () => {
  const { isCommandForBot } = mod.callbackRouter;
  assert.equal(isCommandForBot("/start", "MyBot"), true);
  assert.equal(isCommandForBot("/start@MyBot", "MyBot"), true);
  assert.equal(isCommandForBot("/start@mybot", "MyBot"), true);
  assert.equal(isCommandForBot("/start@OtherBot", "MyBot"), false);
  assert.equal(isCommandForBot("hello", "MyBot"), false);
});

// —— html-format ————————————————————————————————————————————————

test("html-format escapes untrusted text and rejects unsafe hrefs", () => {
  const { escapeHtml, bold, link, htmlMessage } = mod.htmlFormat;
  assert.equal(escapeHtml('<script>&x'), "&lt;script&gt;&amp;x");
  assert.equal(bold("a<b"), "<b>a&lt;b</b>");
  assert.equal(
    link("docs", "https://example.com/?a=1&b=2"),
    '<a href="https://example.com/?a=1&amp;b=2">docs</a>',
  );
  assert.throws(() => link("x", "javascript:alert(1)"));
  const msg = htmlMessage(-100, bold("Hi"));
  assert.equal(msg.parse_mode, "HTML");
});

// —— admin-acl ————————————————————————————————————————————————

test("admin-acl fail-closed on API errors and missing rights", async () => {
  const { checkAdminAccess, evaluateMemberAccess } = mod.adminAcl;

  assert.equal(
    evaluateMemberAccess({ status: "member" }).allowed,
    false,
  );
  assert.equal(
    evaluateMemberAccess(
      { status: "administrator", can_restrict_members: false },
      ["can_restrict_members"],
    ).allowed,
    false,
  );
  assert.equal(
    evaluateMemberAccess(
      { status: "administrator", can_restrict_members: true },
      ["can_restrict_members"],
    ).allowed,
    true,
  );
  assert.equal(
    evaluateMemberAccess({ status: "creator" }, ["can_restrict_members"]).allowed,
    true,
  );

  const failing = fakeApi({
    getChatMember: async () => {
      throw Object.assign(new Error("fail"), {
        error_code: 400,
        description: "Bad Request: member list is inaccessible",
      });
    },
  });
  const denied = await checkAdminAccess({
    apiInjected: failing.apiInjected,
    chatId: -1001,
    userId: 7,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "api_error");
  assert.equal(denied.error_code, 400);

  const live = fakeApi({
    getChatMember: async ({ chat_id, user_id }) => {
      assert.equal(chat_id, -1001);
      assert.equal(user_id, 7);
      return {
        status: "administrator",
        user: { id: 7, is_bot: false, first_name: "Mod" },
        can_restrict_members: true,
        can_delete_messages: true,
      };
    },
  });
  const allowed = await checkAdminAccess({
    apiInjected: live.apiInjected,
    chatId: -1001,
    userId: 7,
    required: ["can_restrict_members"],
  });
  assert.equal(allowed.allowed, true);
});

// —— inline-menu ————————————————————————————————————————————————

test("inline-menu pages stay within callback_data byte budget", () => {
  const { buildMenuPage, decodeItemPayload, decodePagePayload } = mod.inlineMenu;
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: `i${i}`,
    label: `Item ${i}`,
  }));
  const page0 = buildMenuPage({ menuId: "shop", items, page: 0, pageSize: 5 });
  assert.equal(page0.pageCount, 3);
  assert.equal(page0.items.length, 5);
  for (const row of page0.reply_markup.inline_keyboard) {
    for (const btn of row) {
      assert.ok(btn.callback_data.length >= 1);
      assert.ok(
        new TextEncoder().encode(btn.callback_data).byteLength <= 64,
      );
    }
  }
  const select = page0.reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(select.startsWith("gb:mnu:"));
  const decoded = decodeItemPayload(select.slice("gb:mnu:".length));
  assert.deepEqual(decoded, { menuId: "shop", page: 0, itemId: "i0" });

  const page1 = buildMenuPage({ menuId: "shop", items, page: 1, pageSize: 5 });
  const nav = page1.reply_markup.inline_keyboard.at(-1);
  assert.ok(nav.some((b) => b.text === "‹ Prev"));
  const prevPayload = decodePagePayload(
    nav.find((b) => b.text === "‹ Prev").callback_data.slice("gb:mnv:".length),
  );
  assert.equal(prevPayload.page, 0);
});

// —— required-channel-join ————————————————————————————————————————

test("required-channel-join fails closed on inaccessible channels", async () => {
  const { checkRequiredChannelJoins, joinPrompt } = mod.requiredChannelJoin;

  const { apiInjected } = fakeApi({
    getChatMember: async ({ chat_id, user_id }) => {
      if (chat_id === "@okchannel") {
        return { status: "member", user: { id: user_id, is_bot: false, first_name: "U" } };
      }
      throw Object.assign(new Error("denied"), {
        error_code: 400,
        description: "Bad Request: member list is inaccessible",
      });
    },
  });

  const result = await checkRequiredChannelJoins({
    apiInjected,
    userId: 55,
    channelIds: ["@okchannel", "@privatechan"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.channels[0].joined, true);
  assert.equal(result.channels[1].joined, false);
  assert.equal(result.channels[1].reason, "api_error");

  const left = await checkRequiredChannelJoins({
    apiInjected: async () => ({ status: "left", user: { id: 55, is_bot: false, first_name: "U" } }),
    userId: 55,
    channelIds: ["@okchannel"],
  });
  assert.equal(left.ok, false);

  const prompt = joinPrompt(["@okchannel"]);
  assert.equal(prompt.reply_markup.inline_keyboard[0][0].url, "https://t.me/okchannel");
});

// —— join-captcha ————————————————————————————————————————————————

test("join-captcha mints one challenge per join and replays duplicates", async () => {
  const store = mod.joinCaptcha.createMemoryJoinCaptchaStore();
  const { apiInjected, calls } = fakeApi({
    sendMessage: async () => ({ message_id: 9 }),
  });

  const first = await mod.joinCaptcha.createJoinChallenge({
    store,
    chatId: -1001,
    userId: 42,
    eventId: "update:9001",
  });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.challenge.status, "awaiting");
  assert.equal(first.challenge.expiresAt, first.challenge.createdAt + mod.joinCaptcha.DEFAULT_JOIN_CAPTCHA_TTL_SECONDS * 1000);
  assert.equal(calls.length, 0, "challenge minting must not call the Bot API");

  const duplicate = await mod.joinCaptcha.createJoinChallenge({
    store,
    chatId: -1001,
    userId: 42,
    eventId: "update:9001",
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.challenge.id, first.challenge.id);
  assert.equal(duplicate.replayed, true);

  const redelivery = await mod.joinCaptcha.createJoinChallenge({
    store,
    chatId: -1001,
    userId: 42,
    eventId: "update:9002",
  });
  assert.equal(redelivery.ok, true);
  assert.equal(redelivery.created, false);
  assert.equal(redelivery.challenge.id, first.challenge.id);

  const otherMember = await mod.joinCaptcha.createJoinChallenge({ store, chatId: -1001, userId: 77 });
  assert.equal(otherMember.created, true);
  assert.notEqual(otherMember.challenge.id, first.challenge.id);
});

test("join-captcha refuses another user's button and admits the bound joiner on success", async () => {
  const store = mod.joinCaptcha.createMemoryJoinCaptchaStore();
  const { apiInjected, calls } = fakeApi({
    getChatMember: async ({ user_id }) => ({
      status: user_id === 1 ? "creator" : "member",
      user: { id: user_id, is_bot: false, first_name: "U" },
    }),
    restrictChatMember: async () => true,
    answerCallbackQuery: async () => true,
  });
  const captcha = mod.joinCaptcha.createJoinCaptcha({ apiInjected, store, botUserId: 1 });

  const challenge = await mod.joinCaptcha.createJoinChallenge({ store, chatId: -1001, userId: 42, eventId: "update:9001" });
  assert.equal(challenge.ok, true);

  const { callback_data: data } = mod.joinCaptcha.joinCaptchaPrompt(challenge.challenge).reply_markup.inline_keyboard[0][0];
  const queryFor = (id, userId) => ({
    id,
    from: { id: userId, is_bot: false, first_name: userId === 42 ? "Ada" : "Eve" },
    data,
    message: { message_id: 5, chat: { id: -1001, type: "supergroup" }, date: 1 },
  });

  const refused = await captcha.handle(queryFor("cq1", 99));
  assert.equal(refused.handled, true);
  assert.equal(refused.reason, "actor_mismatch");
  assert.equal(calls.some((c) => c.method === "restrictChatMember"), false, "foreign button must not admit anyone");

  const admitted = await captcha.handle(queryFor("cq2", 42));
  assert.equal(admitted.handled, true);
  assert.equal(admitted.result.admitted, true);
  assert.equal(calls.filter((c) => c.method === "restrictChatMember").length, 1);
  const { params } = calls.find((c) => c.method === "restrictChatMember");
  assert.equal(params.chat_id, -1001);
  assert.equal(params.user_id, 42);
  assert.deepEqual(Object.keys(params.permissions).sort(), [
    "can_add_web_page_previews", "can_change_info", "can_edit_tag", "can_invite_users", "can_manage_topics",
    "can_pin_messages", "can_react_to_messages", "can_send_audios", "can_send_documents", "can_send_messages",
    "can_send_other_messages", "can_send_photos", "can_send_polls", "can_send_video_notes", "can_send_videos",
    "can_send_voice_notes",
  ]);
  assert.ok(Object.values(params.permissions).every((value) => value === true));

  const alreadyAdmitted = await captcha.handle(queryFor("cq3", 42));
  assert.equal(alreadyAdmitted.result.admitted, true);
  assert.equal(calls.filter((c) => c.method === "restrictChatMember").length, 1, "admitted joiner must not be challenged twice");
});

test("join-captcha refuses admission when restrictChatMember fails and keeps the user not admitted", async () => {
  const store = mod.joinCaptcha.createMemoryJoinCaptchaStore();
  const failing = fakeApi({
    getChatMember: async ({ user_id }) => ({
      status: user_id === 1 ? "creator" : "member",
      user: { id: user_id, is_bot: false, first_name: "U" },
    }),
    restrictChatMember: async () => {
      throw Object.assign(new Error("denied"), {
        error_code: 400,
        description: "Bad Request: not enough rights to restrict a chat member",
      });
    },
    answerCallbackQuery: async () => true,
  });

  const challenge = await mod.joinCaptcha.createJoinChallenge({ store, chatId: -1001, userId: 42, eventId: "update:9001" });
  assert.equal(challenge.ok, true);

  const decision = await mod.joinCaptcha.admitJoinChallenge({
    apiInjected: failing.apiInjected,
    store,
    chatId: -1001,
    userId: 42,
    actorUserId: 42,
    botUserId: 1,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.admitted, false);
  assert.equal(decision.error_code, 400);
  assert.equal((await store.get(-1001, 42)).status, "awaiting", "failed restrictChatMember must not mark the user admitted");
});

test("join-captcha decides expiry on a later update and mints a fresh challenge after expiry", async () => {
  const store = mod.joinCaptcha.createMemoryJoinCaptchaStore();
  const created = await mod.joinCaptcha.createJoinChallenge({
    store,
    chatId: -1001,
    userId: 42,
    eventId: "update:9001",
    now: 1000,
    ttlSeconds: 60,
  });
  assert.equal(created.ok, true);
  assert.equal(created.challenge.expiresAt, 61000);

  const beforeExpiry = await mod.joinCaptcha.evaluateJoinChallenge({ store, chatId: -1001, userId: 42, now: 60999 });
  assert.equal(beforeExpiry.ok, true);
  assert.equal(beforeExpiry.status, "awaiting");

  const afterExpiry = await mod.joinCaptcha.evaluateJoinChallenge({ store, chatId: -1001, userId: 42, now: 61000 });
  assert.equal(afterExpiry.ok, false);
  assert.equal(afterExpiry.status, "expired");
  assert.equal(afterExpiry.reason, "expired");
  assert.equal((await store.get(-1001, 42)).status, "expired");

  const fresh = await mod.joinCaptcha.createJoinChallenge({ store, chatId: -1001, userId: 42, eventId: "update:9002", now: 8000 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.created, true);
  assert.equal(fresh.challenge.status, "awaiting");
  assert.equal(fresh.challenge.expiresAt, 308000);
});

test("join-captcha fails closed on missing gate context", async () => {
  const store = mod.joinCaptcha.createMemoryJoinCaptchaStore();
  const deniedNoChallenge = await mod.joinCaptcha.admitJoinChallenge({
    apiInjected: async () => true,
    store,
    chatId: -1001,
    userId: 42,
    actorUserId: 42,
    botUserId: 1,
  });
  assert.equal(deniedNoChallenge.ok, false);
  assert.equal(deniedNoChallenge.admitted, false);
  assert.equal(deniedNoChallenge.reason, "no_challenge");

  const deniedMissingBot = await mod.joinCaptcha.admitJoinChallenge({ apiInjected: async () => true, store, chatId: -1001, userId: 42 });
  assert.equal(deniedMissingBot.reason, "missing_bot_user_id");

  const minted = await mod.joinCaptcha.createJoinChallenge({ store, chatId: -1001, userId: 42 });
  assert.equal(minted.ok, true);
  const withoutStore = await mod.joinCaptcha.createJoinChallenge({ store: null, chatId: -1001, userId: 42 });
  assert.equal(withoutStore.ok, false);
  assert.equal(withoutStore.reason, "missing_store");
});

test("join-captcha prompt encodes the bound single-use button", () => {
  const prompt = mod.joinCaptcha.joinCaptchaPrompt({ userId: 42 });
  assert.equal(typeof prompt.text, "string");
  const button = prompt.reply_markup.inline_keyboard[0][0];
  assert.equal(button.callback_data, "gb:join:42");
  const decoded = mod.callbackRouter.decodeCallbackData(button.callback_data);
  assert.deepEqual(decoded, { route: "join", payload: "42" });
  assert.equal(mod.callbackRouter.validateCallbackData(button.callback_data).ok, true);
});

test("join-captcha serializes SQLite admission and leaves an unknown outcome claimed", async () => {
  const db = createSdkStyleDb();
  await installBlockSchemas(db, "join-captcha");
  const store = mod.joinCaptcha.createSqliteJoinCaptchaStore(db);
  const subject = { chatId: -1001, userId: 42 };
  const first = await Promise.all([store, mod.joinCaptcha.createSqliteJoinCaptchaStore(db)].map((workerStore) =>
    mod.joinCaptcha.createJoinChallenge({ store: workerStore, ...subject, eventId: "update:1" })));
  assert.equal(first.filter(({ created }) => created).length, 1);
  assert.equal(first[0].challenge.id, first[1].challenge.id);

  const { apiInjected, calls } = fakeApi({
    getChatMember: async () => ({ status: "creator" }),
    restrictChatMember: async () => { throw new Error("connection dropped"); },
  });
  const options = { store, ...subject, apiInjected, botUserId: 1, challengeId: first[0].challenge.id };
  const results = await Promise.all([
    mod.joinCaptcha.admitJoinChallenge(options),
    mod.joinCaptcha.admitJoinChallenge({ ...options, store: mod.joinCaptcha.createSqliteJoinCaptchaStore(db) }),
  ]);
  assert.ok(results.every(({ admitted }) => !admitted));
  assert.equal(calls.filter(({ method }) => method === "restrictChatMember").length, 1);
  await store.clear(subject.chatId, subject.userId);
  assert.equal((await store.get(subject.chatId, subject.userId)).status, "admitting");
  assert.equal((await mod.joinCaptcha.admitJoinChallenge(options)).reason, "outcome_unknown");
  assert.equal(calls.filter(({ method }) => method === "restrictChatMember").length, 1);
});

test("join-captcha denies a stale Telegram button and still admits a stored legacy challenge", async () => {
  const { createJoinCaptcha, createJoinChallenge, createMemoryJoinCaptchaStore, joinCaptchaPrompt } = mod.joinCaptcha;
  const store = createMemoryJoinCaptchaStore();
  const { apiInjected, calls } = fakeApi({
    getChatMember: async () => ({ status: "creator" }),
    restrictChatMember: async () => true,
    answerCallbackQuery: async () => true,
  });
  const captcha = createJoinCaptcha({ apiInjected, store, botUserId: 1 });
  const subject = { chatId: -1001, userId: 42 };
  const callback = (challenge) => ({
    id: "test-callback",
    from: { id: subject.userId },
    message: { chat: { id: subject.chatId } },
    data: joinCaptchaPrompt(challenge).reply_markup.inline_keyboard[0][0].callback_data,
  });
  const old = await createJoinChallenge({ store, ...subject, eventId: "update:1", now: 1 });
  const replay = await createJoinChallenge({ store, ...subject, eventId: "update:1", now: Date.now() });
  assert.equal(replay.created, false);
  const current = await createJoinChallenge({ store, ...subject, eventId: "update:2" });
  assert.equal(current.created, true);
  assert.equal((await captcha.handle(callback(old.challenge))).result.reason, "stale_challenge");
  assert.equal((await captcha.handle(callback(subject))).result.reason, "stale_challenge");
  assert.equal(calls.some(({ method }) => method === "restrictChatMember"), false);

  assert.equal((await captcha.handle(callback(current.challenge))).result.admitted, true);
  await store.save(subject.chatId, subject.userId, { ...current.challenge, id: "-1001:42", status: "awaiting" });
  assert.equal((await captcha.handle(callback(subject))).result.admitted, true);
});

// —— mod-locks ————————————————————————————————————————————————

test("mod-locks classify and enforce with opt-in delete", async () => {
  const {
    classifyMessageLocks,
    evaluateLocks,
    enforceLocks,
    createMemoryLockStore,
  } = mod.modLocks;

  const stickerMsg = {
    message_id: 9,
    chat: { id: -1009, type: "supergroup" },
    from: { id: 3, is_bot: false, first_name: "Spam" },
    sticker: { file_id: "sticker", width: 1, height: 1, is_animated: false, is_video: false },
    date: 1,
  };
  assert.deepEqual(classifyMessageLocks(stickerMsg), ["sticker"]);

  const store = createMemoryLockStore();
  store.addLocks(-1009, ["sticker", "url"]);
  const hit = evaluateLocks({ message: stickerMsg, locks: store.getLocks(-1009) });
  assert.equal(hit.violated, true);

  const bypass = evaluateLocks({
    message: stickerMsg,
    locks: store.getLocks(-1009),
    actorIsAdmin: true,
  });
  assert.equal(bypass.violated, false);

  const { apiInjected, calls } = fakeApi({
    deleteMessage: async () => true,
  });

  const blocked = await enforceLocks({
    apiInjected,
    message: stickerMsg,
    locks: store.getLocks(-1009),
    allowDelete: true,
    actorValidated: false,
  });
  assert.equal(blocked.deleted, false);
  assert.equal(blocked.reason, "actor_not_validated");
  assert.equal(calls.length, 0);

  const deleted = await enforceLocks({
    apiInjected,
    message: stickerMsg,
    locks: store.getLocks(-1009),
    allowDelete: true,
    actorValidated: true,
  });
  assert.equal(deleted.deleted, true);
  assert.deepEqual(calls[0].params, { chat_id: -1009, message_id: 9 });

  const urlMsg = {
    message_id: 10,
    chat: { id: -1009, type: "supergroup" },
    text: "see https://evil.example",
    from: { id: 3, is_bot: false, first_name: "Spam" },
    date: 1,
  };
  assert.ok(classifyMessageLocks(urlMsg).includes("url"));
});

// —— mod-blocklist ——————————————————————————————————————————————

test("mod-blocklist matches literals/regex and requires validation for delete", async () => {
  const {
    normalizePattern,
    evaluateBlocklist,
    enforceBlocklist,
    createMemoryBlocklistStore,
  } = mod.modBlocklist;

  const store = createMemoryBlocklistStore();
  store.add(
    -50,
    normalizePattern({ id: "p1", type: "literal", value: "crypto pump" }),
  );
  store.add(
    -50,
    normalizePattern({ id: "p2", type: "regex", source: "\\bfree\\s+nitro\\b", flags: "i" }),
  );

  const message = {
    message_id: 2,
    chat: { id: -50, type: "supergroup" },
    from: { id: 8, is_bot: false, first_name: "Bot" },
    text: "Join FREE nitro now",
    date: 1,
  };
  const hit = evaluateBlocklist({ message, patterns: store.list(-50) });
  assert.equal(hit.violated, true);
  assert.equal(hit.matched[0].id, "p2");

  const { apiInjected, calls } = fakeApi({
    deleteMessage: async () => {
      throw Object.assign(new Error("not enough rights"), {
        error_code: 400,
        description: "Bad Request: not enough rights to restrict a chat member",
      });
    },
  });
  const failed = await enforceBlocklist({
    apiInjected,
    message,
    patterns: store.list(-50),
    allowDelete: true,
    actorValidated: true,
  });
  assert.equal(failed.deleted, false);
  assert.match(failed.reason, /not enough rights/i);
  assert.equal(calls.length, 1);

  assert.throws(() =>
    normalizePattern({ id: "x", type: "regex", source: "(", flags: "i" }),
  );
});

// —— mod-report ————————————————————————————————————————————————

test("mod-report routes to staff and gates close on admin rights", async () => {
  const {
    draftReportFromMessage,
    submitReport,
    handleReportStaffAction,
    createMemoryReportStore,
  } = mod.modReport;

  const message = {
    message_id: 20,
    chat: { id: -200, type: "supergroup" },
    from: { id: 11, is_bot: false, first_name: "Reporter" },
    text: "/report spam",
    date: 1,
    reply_to_message: {
      message_id: 19,
      from: { id: 12, is_bot: false, first_name: "Suspect" },
      date: 1,
      chat: { id: -200, type: "supergroup" },
      text: "spam link",
    },
  };

  const draft = draftReportFromMessage({ message, reason: "spam link" });
  assert.equal(draft.ok, true);

  const store = createMemoryReportStore();
  const { apiInjected, calls } = fakeApi({
    sendMessage: async () => ({ message_id: 100 }),
    getChatMember: async ({ user_id }) => {
      if (user_id === 99) {
        return {
          status: "administrator",
          user: { id: 99, is_bot: false, first_name: "Staff" },
          can_restrict_members: true,
        };
      }
      return {
        status: "member",
        user: { id: user_id, is_bot: false, first_name: "X" },
      };
    },
    answerCallbackQuery: async () => true,
  });

  const submitted = await submitReport({
    apiInjected,
    store,
    draft: draft.draft,
    staffChatId: -900,
  });
  assert.equal(submitted.ok, true);
  assert.equal(calls[0].method, "sendMessage");
  assert.equal(calls[0].params.chat_id, -900);
  assert.equal(calls[0].params.parse_mode, "HTML");
  assert.ok(!calls[0].params.text.includes("<script>"));

  const closePayload = `c|${submitted.report.id}`;
  const denied = await handleReportStaffAction({
    apiInjected,
    store,
    query: {
      id: "cq",
      from: { id: 11, is_bot: false, first_name: "Reporter" },
      data: `gb:rpt:${closePayload}`,
    },
    payload: closePayload,
    originChatId: -200,
  });
  assert.equal(denied.ok, false);

  const closed = await handleReportStaffAction({
    apiInjected,
    store,
    query: {
      id: "cq2",
      from: { id: 99, is_bot: false, first_name: "Staff" },
      data: `gb:rpt:${closePayload}`,
    },
    payload: closePayload,
    originChatId: -200,
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.report.status, "closed");
});

// —— support-desk ————————————————————————————————————————————————

test("support-desk opens forum topics and relays with admin gate", async () => {
  const {
    openSupportTicket,
    relayStaffToUser,
    closeSupportTicket,
    createMemorySupportStore,
    topicNameForUser,
  } = mod.supportDesk;

  assert.match(topicNameForUser("@alice"), /alice/);

  const store = createMemorySupportStore();
  let threadSeq = 500;
  const { apiInjected, calls } = fakeApi({
    createForumTopic: async ({ chat_id, name }) => {
      assert.equal(chat_id, -700);
      assert.ok(typeof name === "string" && name.length > 0);
      return { message_thread_id: ++threadSeq, name, icon_color: 0 };
    },
    sendMessage: async () => ({ message_id: 1 }),
    getChatMember: async ({ user_id }) => {
      if (user_id === 1) {
        return { status: "creator", user: { id: 1, is_bot: false, first_name: "Owner" } };
      }
      return { status: "member", user: { id: user_id, is_bot: false, first_name: "U" } };
    },
    closeForumTopic: async () => true,
  });

  const opened = await openSupportTicket({
    apiInjected,
    store,
    staffChatId: -700,
    user: { id: 44, is_bot: false, first_name: "Pat", username: "pat" },
    firstMessage: "Need help with <billing>",
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.created, true);
  assert.ok(
    calls.some(
      (c) =>
        c.method === "sendMessage" &&
        String(c.params.text).includes("&lt;billing&gt;"),
    ),
  );

  const reused = await openSupportTicket({
    apiInjected,
    store,
    staffChatId: -700,
    user: { id: 44, is_bot: false, first_name: "Pat", username: "pat" },
    firstMessage: "follow up",
  });
  assert.equal(reused.created, false);
  assert.equal(reused.ticket.id, opened.ticket.id);

  const staffMsg = {
    message_id: 3,
    message_thread_id: opened.ticket.messageThreadId,
    chat: { id: -700, type: "supergroup", is_forum: true },
    from: { id: 1, is_bot: false, first_name: "Owner" },
    text: "We can help",
    date: 1,
  };
  const relayed = await relayStaffToUser({ apiInjected, store, message: staffMsg });
  assert.equal(relayed.ok, true);
  assert.ok(
    calls.some(
      (c) =>
        c.method === "sendMessage" &&
        c.params.chat_id === 44 &&
        c.params.text.includes("We can help"),
    ),
  );

  const nonAdmin = await relayStaffToUser({
    apiInjected,
    store,
    message: { ...staffMsg, from: { id: 44, is_bot: false, first_name: "Pat" } },
  });
  assert.ok(["skip_user_echo", "staff_required"].includes(nonAdmin.reason));

  const closed = await closeSupportTicket({
    apiInjected,
    store,
    ticketId: opened.ticket.id,
    actorId: 1,
    allowCloseTopic: true,
    actorValidated: true,
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.topicClosed, true);
});

test("support-desk createForumTopic API failure surfaces", async () => {
  const { openSupportTicket, createMemorySupportStore } = mod.supportDesk;
  const store = createMemorySupportStore();
  const { apiInjected } = fakeApi({
    createForumTopic: async () => {
      throw Object.assign(new Error("fail"), {
        error_code: 400,
        description: "Bad Request: chat is not a forum",
      });
    },
  });
  const result = await openSupportTicket({
    apiInjected,
    store,
    staffChatId: -1,
    user: { id: 2, is_bot: false, first_name: "A" },
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /forum/i);
});
