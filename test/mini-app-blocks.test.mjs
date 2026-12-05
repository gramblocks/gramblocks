import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reg = (...parts) => path.join(ROOT, "registry", ...parts);

const { callEndpoint, RpcCallError, isPlainObject } = await import(
  reg("mini-app-rpc", "files", "gramblocks-web", "mini-app-rpc.js")
);
const { boundInput, createRpcHandler } = await import(
  reg("mini-app-rpc", "files", "tgcloud", "lib", "gramblocks", "mini-app-rpc.js")
);
const {
  readInitUser,
  requireInitUser,
  assertResourceOwner,
  resolveActorId,
} = await import(
  reg("mini-app-authz", "files", "tgcloud", "lib", "gramblocks", "mini-app-authz.js")
);
const {
  isInvoiceStatus,
  shouldRefreshEntitlements,
  createInvoiceClient,
  openInvoice,
} = await import(
  reg("mini-app-invoice", "files", "gramblocks-web", "mini-app-invoice.js")
);
const { bindThemeViewport, applyThemeViewport, themeCssVar } = await import(
  reg(
    "mini-app-theme-viewport",
    "files",
    "gramblocks-web",
    "mini-app-theme-viewport.js",
  )
);
const {
  resolveStartAttribution,
  validateStartParam,
  startParamFromSearch,
} = await import(
  reg("mini-app-start-param", "files", "gramblocks-web", "mini-app-start-param.js")
);
const { parseStartParam, parseStartParamFromCtx } = await import(
  reg(
    "mini-app-start-param",
    "files",
    "tgcloud",
    "lib",
    "gramblocks",
    "mini-app-start-param.js",
  )
);
const { createStorageQueue } = await import(
  reg(
    "mini-app-storage-queue",
    "files",
    "gramblocks-web",
    "mini-app-storage-queue.js",
  )
);
const { createTonConnectBridge } = await import(
  reg("mini-app-ton-connect", "files", "gramblocks-web", "mini-app-ton-connect.js")
);

/** Fake EndpointError matching sdk shape for local tests. */
class FakeEndpointError extends Error {
  /**
   * @param {string} message
   * @param {object} [parameters]
   */
  constructor(message, parameters) {
    super(message);
    this.name = "EndpointError";
    this.parameters = parameters;
  }
}

/**
 * @returns {{ webApp: object, calls: object[] }}
 */
function fakeServerlessWebApp() {
  /** @type {object[]} */
  const calls = [];
  const webApp = {
    Serverless: {
      /**
       * @param {string} name
       * @param {object | Function} inputOrCb
       * @param {Function} [maybeCb]
       */
      call(name, inputOrCb, maybeCb) {
        const hasInput = typeof inputOrCb === "object";
        const input = hasInput ? inputOrCb : undefined;
        const cb = hasInput ? maybeCb : inputOrCb;
        calls.push({ name, input });
        if (name === "boom") {
          const err = new Error("out of stock");
          err.type = "ENDPOINT_ERROR";
          err.status = 400;
          err.parameters = { code: "OUT_OF_STOCK" };
          cb(err);
          return;
        }
        if (name === "unauthorized") {
          const err = new Error("initData missing");
          err.type = "UNAUTHORIZED";
          err.status = 401;
          cb(err);
          return;
        }
        cb(null, { ok: true, name, input: input || {} });
      },
    },
  };
  return { webApp, calls };
}

/**
 * Minimal DeviceStorage/SecureStorage fake.
 * @param {{ failTimes?: number }} [opts]
 */
function fakeStorage(opts = {}) {
  /** @type {Map<string, string>} */
  const map = new Map();
  let failuresLeft = opts.failTimes ?? 0;
  return {
    map,
    setItem(key, value, cb) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        cb(new Error("transient"));
        return;
      }
      map.set(key, value);
      cb(null, true);
    },
    getItem(key, cb) {
      cb(null, map.has(key) ? map.get(key) : null);
    },
    removeItem(key, cb) {
      const had = map.delete(key);
      cb(null, had);
    },
    clear(cb) {
      map.clear();
      cb(null, true);
    },
  };
}

/**
 * Evented WebApp fake for theme/viewport.
 */
function fakeThemeWebApp(initial = {}) {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  const webApp = {
    colorScheme: initial.colorScheme || "light",
    themeParams: {
      bg_color: "#ffffff",
      text_color: "#000000",
      ...(initial.themeParams || {}),
    },
    viewportHeight: initial.viewportHeight ?? 600,
    viewportStableHeight: initial.viewportStableHeight ?? 600,
    safeAreaInset: initial.safeAreaInset || {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
    },
    contentSafeAreaInset: initial.contentSafeAreaInset || {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
    },
    onEvent(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    offEvent(name, handler) {
      listeners.get(name)?.delete(handler);
    },
    emit(name, payload) {
      for (const handler of listeners.get(name) || []) {
        handler(payload);
      }
    },
    listenerCount(name) {
      return listeners.get(name)?.size || 0;
    },
  };
  return webApp;
}

function fakeStyle() {
  /** @type {Map<string, string>} */
  const props = new Map();
  return {
    props,
    setProperty(name, value) {
      props.set(name, value);
    },
    removeProperty(name) {
      props.delete(name);
    },
  };
}

describe("mini-app-rpc", () => {
  it("bounds the aggregate input and rejects reserved keys at any depth", () => {
    const expanded = { a: { x: 1, y: 2 }, b: { x: 1, y: 2 } };
    assert.equal(boundInput(expanded, { maxKeys: 2, maxValues: 6 }).code, "INPUT_TOO_LARGE");
    assert.equal(boundInput(expanded, { maxKeys: 2, maxValues: 7 }).ok, true);
    assert.equal(boundInput(JSON.parse('{"a":{"__proto__":{}}}')).code, "BAD_KEY");
    assert.equal(boundInput({ a: { constructor: 1 } }).code, "BAD_KEY");
  });

  it("promisifies Serverless.call and maps EndpointError", async () => {
    const { webApp, calls } = fakeServerlessWebApp();
    const result = await callEndpoint(webApp, "getProfile", { lang: "en" });
    assert.deepEqual(result, { ok: true, name: "getProfile", input: { lang: "en" } });
    assert.equal(calls.length, 1);

    await assert.rejects(
      () => callEndpoint(webApp, "boom", {}),
      (err) => {
        assert.ok(err instanceof RpcCallError);
        assert.equal(err.type, "ENDPOINT_ERROR");
        assert.equal(err.parameters.code, "OUT_OF_STOCK");
        return true;
      },
    );

    await assert.rejects(
      () => callEndpoint(webApp, "unauthorized"),
      (err) => err instanceof RpcCallError && err.type === "UNAUTHORIZED",
    );
  });

  it("rejects non-plain input and invalid endpoint names", async () => {
    const { webApp } = fakeServerlessWebApp();
    assert.equal(isPlainObject([]), false);
    await assert.rejects(() => callEndpoint(webApp, "bad-name", {}));
    await assert.rejects(() => callEndpoint(webApp, "getProfile", [1]));
  });

  it("bounds endpoint input and wraps handlers", async () => {
    const bad = boundInput({ a: 1, b: 2 }, { allowKeys: ["a"] });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "UNEXPECTED_KEY");

    const deep = boundInput({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 });
    assert.equal(deep.ok, false);

    const handler = createRpcHandler({
      EndpointError: FakeEndpointError,
      rules: { allowKeys: ["lang"], maxStringLength: 8 },
      handler: async (input, ctx) => ({
        lang: input.lang,
        userId: ctx.initData.user.id,
      }),
    });

    const out = await handler(
      { lang: "en" },
      { initData: { user: { id: 42 } } },
    );
    assert.deepEqual(out, { lang: "en", userId: 42 });

    await assert.rejects(
      () => handler({ lang: "toolongvalue" }, { initData: { user: { id: 1 } } }),
      (err) =>
        err instanceof FakeEndpointError && err.parameters.code === "STRING_TOO_LONG",
    );
  });
});

describe("mini-app-authz", () => {
  it("requires initData.user and enforces ownership", () => {
    assert.equal(readInitUser({}), null);
    assert.equal(readInitUser({ initData: { user: { id: -1 } } }), null);
    assert.equal(readInitUser({ initData: { user: { id: Number.MAX_SAFE_INTEGER + 1 } } }), null);

    const user = requireInitUser(
      { initData: { user: { id: 7, first_name: "Ann" } } },
      FakeEndpointError,
    );
    assert.equal(user.id, 7);

    assert.throws(
      () => requireInitUser({}, FakeEndpointError),
      (err) =>
        err instanceof FakeEndpointError &&
        err.parameters.code === "MISSING_INIT_USER",
    );

    assert.throws(
      () =>
        assertResourceOwner({
          actorId: 7,
          ownerId: 9,
          EndpointError: FakeEndpointError,
        }),
      (err) => {
        assert.deepEqual(err.parameters, { code: "FORBIDDEN_OWNER" });
        return true;
      },
    );

    assert.throws(
      () =>
        resolveActorId(
          { initData: { user: { id: 7 } } },
          99,
          FakeEndpointError,
        ),
      (err) => {
        assert.deepEqual(err.parameters, { code: "USER_MISMATCH" });
        return true;
      },
    );

    assert.equal(
      resolveActorId({ initData: { user: { id: 7 } } }, 7, FakeEndpointError),
      7,
    );
  });
});

describe("mini-app-invoice", () => {
  it("treats statuses as advisory and refreshes on paid/pending only", async () => {
    assert.equal(isInvoiceStatus("paid"), true);
    assert.equal(shouldRefreshEntitlements("paid"), true);
    assert.equal(shouldRefreshEntitlements("pending"), true);
    assert.equal(shouldRefreshEntitlements("cancelled"), false);

    const webApp = {
      openInvoice(url, cb) {
        assert.equal(url, "https://t.me/$invoice");
        cb("paid");
      },
    };

    let refreshes = 0;
    const client = createInvoiceClient({
      webApp,
      refreshEntitlements: async () => {
        refreshes += 1;
        return { plan: "pro", source: "server" };
      },
    });

    const paid = await client.openInvoice("https://t.me/$invoice");
    assert.equal(paid.status, "paid");
    assert.equal(paid.refreshed, true);
    assert.deepEqual(paid.entitlements, { plan: "pro", source: "server" });
    assert.equal(refreshes, 1);

    webApp.openInvoice = (_url, cb) => cb("cancelled");
    const cancelled = await client.openInvoice("https://t.me/$invoice");
    assert.equal(cancelled.refreshed, false);
    assert.equal(refreshes, 1);

    const pendingWebApp = {
      openInvoice(_url, cb) {
        cb("pending");
      },
    };
    const pendingClient = createInvoiceClient({
      webApp: pendingWebApp,
      refreshEntitlements: async () => ({ plan: "pending-check" }),
    });
    const pending = await pendingClient.openInvoice("https://t.me/$invoice");
    assert.equal(pending.refreshed, true);

    await assert.rejects(() => openInvoice({}, "x"));
  });
});

describe("mini-app-theme-viewport", () => {
  it("clears stale theme values and leaves older-client inset fallbacks intact", () => {
    const webApp = fakeThemeWebApp({ themeParams: { accent_text_color: "#aabbcc" } });
    webApp.isVersionAtLeast = () => false;
    const style = fakeStyle();
    style.setProperty("--tg-safe-area-inset-top", "19px");
    applyThemeViewport(webApp, style);
    assert.equal(style.props.get("--tg-theme-accent-text-color"), "#aabbcc");
    assert.equal(style.props.get("--tg-safe-area-inset-top"), "19px");
    delete webApp.themeParams.accent_text_color;
    applyThemeViewport(webApp, style);
    assert.equal(style.props.has("--tg-theme-accent-text-color"), false);

    assert.throws(() => bindThemeViewport(webApp, {
      root: { style },
      onChange() { throw new Error("initial render failed"); },
    }), /initial render failed/);
    assert.equal(webApp.listenerCount("themeChanged"), 0);
  });

  it("applies CSS vars and disposes listeners", () => {
    assert.equal(themeCssVar("bg_color"), "--tg-theme-bg-color");

    const webApp = fakeThemeWebApp({
      safeAreaInset: { top: 12, bottom: 34, left: 1, right: 2 },
      contentSafeAreaInset: { top: 48, bottom: 0, left: 0, right: 0 },
    });
    const style = fakeStyle();
    const root = { style, dataset: {} };
    const changes = [];
    const session = bindThemeViewport(webApp, {
      root,
      onChange: (snap) => changes.push(snap),
    });

    assert.equal(style.props.get("--tg-theme-bg-color"), "#ffffff");
    assert.equal(style.props.get("--tg-safe-area-inset-top"), "12px");
    assert.equal(style.props.get("--tg-content-safe-area-inset-top"), "48px");
    assert.equal(style.props.get("--tg-viewport-stable-height"), "600px");
    assert.equal(root.dataset.tgColorScheme, "light");
    assert.equal(webApp.listenerCount("themeChanged"), 1);

    webApp.themeParams.bg_color = "#111111";
    webApp.colorScheme = "dark";
    webApp.emit("themeChanged");
    assert.equal(style.props.get("--tg-theme-bg-color"), "#111111");
    assert.equal(root.dataset.tgColorScheme, "dark");
    assert.ok(changes.length >= 2);

    webApp.viewportStableHeight = 720;
    webApp.emit("viewportChanged", { isStateStable: true });
    assert.equal(style.props.get("--tg-viewport-stable-height"), "720px");

    session.dispose();
    session.dispose();
    assert.equal(session.disposed, true);
    assert.equal(webApp.listenerCount("themeChanged"), 0);
    assert.equal(webApp.listenerCount("viewportChanged"), 0);
    assert.equal(webApp.listenerCount("safeAreaChanged"), 0);
    assert.equal(webApp.listenerCount("contentSafeAreaChanged"), 0);

    const snapshot = applyThemeViewport(webApp, fakeStyle());
    assert.equal(snapshot.colorScheme, "dark");
  });
});

describe("mini-app-start-param", () => {
  it("parses attribution from initData and query without granting auth", () => {
    assert.equal(validateStartParam("ref_alice").ok, true);
    assert.equal(validateStartParam("x".repeat(512)).ok, true);
    assert.equal(validateStartParam("x".repeat(513)).ok, false);
    assert.equal(parseStartParamFromCtx({ initData: { start_param: "x".repeat(512) } }).ok, true);
    assert.equal(validateStartParam("bad value").ok, false);
    assert.equal(
      startParamFromSearch("?tgWebAppStartParam=camp_spring"),
      "camp_spring",
    );

    const fromInit = resolveStartAttribution({
      initDataUnsafe: { start_param: "ref_bob" },
      search: "?tgWebAppStartParam=ignored",
    });
    assert.equal(fromInit.valid, true);
    assert.equal(fromInit.source, "initData");
    assert.equal(fromInit.kind, "ref");
    assert.equal(fromInit.payload, "bob");

    const fromQuery = resolveStartAttribution({
      search: "?foo=1&tgWebAppStartParam=invite_42",
    });
    assert.equal(fromQuery.kind, "invite");
    assert.equal(fromQuery.payload, "42");

    const parsed = parseStartParam("promo__launch");
    assert.equal(parsed.ok, true);
    assert.equal(parsed.kind, "promo");
    assert.equal(parsed.payload, "launch");

    const fromCtx = parseStartParamFromCtx({
      initData: { start_param: "c_fall", user: { id: 1 } },
    });
    assert.equal(fromCtx.kind, "campaign");
  });
});

describe("mini-app-storage-queue", () => {
  it("does not reorder native operations after an ambiguous timeout", async () => {
    let finishWrite;
    let reads = 0;
    const queue = createStorageQueue({
      setItem(_key, _value, callback) { finishWrite = callback; },
      getItem(_key, callback) { reads += 1; callback(null, "saved"); },
    }, { timeoutMs: 10, retries: 2 });
    const write = queue.setItem("a", "saved");
    const pendingRead = queue.getItem("a");
    await Promise.all([
      assert.rejects(write, { cause: "STORAGE_TIMEOUT" }),
      assert.rejects(pendingRead, { cause: "STORAGE_OUTCOME_UNKNOWN" }),
    ]);
    assert.equal(reads, 0);
    finishWrite(null, true);
    assert.equal((await queue.getItem("a")).value, "saved");
    assert.equal(reads, 1);
  });

  it("does not retry permanent storage errors", async () => {
    let calls = 0;
    const queue = createStorageQueue({
      getItem(_key, callback) { calls += 1; callback("RESTORE_REQUIRED"); },
    }, { retries: 3 });
    await assert.rejects(queue.getItem("a"), /RESTORE_REQUIRED/);
    assert.equal(calls, 1);
  });

  it("serializes writes and retries transient failures", async () => {
    const backend = fakeStorage({ failTimes: 1 });
    const queue = createStorageQueue(backend, { retries: 1 });

    const writes = [
      queue.setItem("a", "1"),
      queue.setItem("b", "2"),
      queue.setItem("c", "3"),
    ];
    assert.ok(queue.pending() >= 1);
    await Promise.all(writes);

    const a = await queue.getItem("a");
    const b = await queue.getItem("b");
    assert.equal(a.value, "1");
    assert.equal(b.value, "2");
    assert.deepEqual([...backend.map.keys()].sort(), ["a", "b", "c"]);

    await queue.removeItem("b");
    assert.equal((await queue.getItem("b")).value, null);
    await queue.clear();
    assert.equal(backend.map.size, 0);

    await assert.rejects(() => queue.setItem("", "x"));
  });
});

describe("mini-app-ton-connect", () => {
  it("follows real Wallet.account notifications and gates the configured network", async () => {
    const address = `0:${"a".repeat(64)}`;
    let listener;
    let opened = 0;
    const tonConnectUI = {
      account: null,
      async openModal() { opened += 1; },
      async disconnect() { this.account = null; listener(null); },
      onStatusChange(callback) { listener = callback; return () => { listener = null; }; },
    };
    const bridge = createTonConnectBridge({ tonConnectUI });
    const sessions = [];
    const stop = bridge.subscribe((session) => sessions.push(session));
    assert.equal(bridge.getSession().state, "disconnected");
    await bridge.openConnect();
    assert.equal(opened, 1);
    tonConnectUI.account = { address, chain: "-3" };
    listener({ account: tonConnectUI.account });
    assert.deepEqual(sessions.at(-1), { state: "wrong-network", address: null, chain: "-3" });
    tonConnectUI.account = { address, chain: "-239" };
    listener({ account: tonConnectUI.account });
    assert.deepEqual(sessions.at(-1), { state: "connected", address, chain: "-239" });
    await bridge.disconnect();
    assert.equal(sessions.at(-1).state, "disconnected");
    stop();
    assert.equal(listener, null);
  });
});
