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
const {
  createTonConnectBridge,
  sessionFromAccount,
  isLikelyTonAddress,
} = await import(
  reg("mini-app-ton-connect", "files", "gramblocks-web", "mini-app-ton-connect.js")
);
const { assertDistinctIdentities, bindWalletAccount } = await import(
  reg(
    "mini-app-ton-connect",
    "files",
    "tgcloud",
    "lib",
    "gramblocks",
    "mini-app-ton-connect.js",
  )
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
  };
}

describe("mini-app-rpc", () => {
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
      (err) => err.parameters.code === "FORBIDDEN_OWNER",
    );

    assert.throws(
      () =>
        resolveActorId(
          { initData: { user: { id: 7 } } },
          99,
          FakeEndpointError,
        ),
      (err) => err.parameters.code === "USER_MISMATCH",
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
  it("keeps wallet session distinct from Telegram user id", async () => {
    const friendly = `EQ${"A".repeat(46)}`;
    assert.equal(isLikelyTonAddress(friendly), true);
    assert.equal(isLikelyTonAddress("not-an-address"), false);

    let account = null;
    /** @type {Set<Function>} */
    const statusListeners = new Set();
    const connector = {
      get account() {
        return account;
      },
      async connect() {
        account = { address: friendly, chain: "-239" };
        for (const listener of statusListeners) listener(account);
        return account;
      },
      async disconnect() {
        account = null;
        for (const listener of statusListeners) listener(null);
      },
      onStatusChange(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    };

    const bridge = createTonConnectBridge({
      connector,
      telegramUserId: 1001,
    });
    assert.equal(bridge.getSession().connected, false);

    const sessions = [];
    const stop = bridge.subscribe((session) => sessions.push(session));
    const connected = await bridge.connect();
    assert.equal(connected.telegramUserId, 1001);
    assert.equal(connected.walletAddress, friendly);
    assert.equal(connected.network, "-239");
    assert.notEqual(String(connected.telegramUserId), connected.walletAddress);

    const unbound = await bridge.disconnect();
    assert.equal(unbound.connected, false);
    stop();

    assert.throws(
      () =>
        assertDistinctIdentities({
          telegramUserId: 1001,
          walletAddress: "nope",
          EndpointError: FakeEndpointError,
        }),
      (err) => err.parameters.code === "INVALID_WALLET",
    );

    const bound = bindWalletAccount({
      actorId: 1001,
      input: { walletAddress: friendly, chain: "-239", telegramUserId: 1001 },
      EndpointError: FakeEndpointError,
    });
    assert.equal(bound.telegramUserId, 1001);
    assert.equal(bound.network, "-239");

    assert.throws(
      () =>
        bindWalletAccount({
          actorId: 1001,
          input: { walletAddress: friendly, telegramUserId: 2002 },
          EndpointError: FakeEndpointError,
        }),
      (err) => err.parameters.code === "USER_CLAIM_REJECTED",
    );

    const snap = sessionFromAccount(5, { address: friendly, chain: "-3" });
    assert.equal(snap.telegramUserId, 5);
    assert.equal(snap.chain, "-3");
  });
});
