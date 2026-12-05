import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";
import { sha256 } from "../lib/registry.js";
import { validateSnapshot } from "../lib/cli/registry.js";
import { buildDependencyPlan } from "../lib/cli/plan.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");

register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(ROOT, "test/")));

const NEW_BLOCK_IDS = [
  "media-group-collector",
  "media-intake",
  "outbound-json-client",
  "locale-catalog",
  "poll-vote-tracker",
  "operator-publish",
];

const SUPPORTING_DEP_IDS = ["html-format", "admin-acl"];

const INTEGRATION_DDL = `
CREATE TABLE gb_media_group_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  thread_key INTEGER NOT NULL,
  media_group_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  user_id INTEGER,
  media_kind TEXT NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT,
  caption TEXT,
  caption_entities_json TEXT,
  meta_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_mg_unique_msg ON gb_media_group_items (chat_id, thread_key, media_group_id, message_id);
CREATE INDEX idx_gb_mg_group ON gb_media_group_items (status, chat_id, thread_key, media_group_id, updated_at);

CREATE TABLE gb_media_assets (
  file_unique_id TEXT PRIMARY KEY NOT NULL,
  file_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime_type TEXT,
  file_name TEXT,
  file_size INTEGER,
  duration_sec INTEGER,
  width INTEGER,
  height INTEGER,
  owner_user_id INTEGER,
  meta_json TEXT NOT NULL,
  reuse_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_media_assets_owner ON gb_media_assets (owner_user_id, updated_at);

CREATE TABLE gb_polls (
  poll_id TEXT PRIMARY KEY NOT NULL,
  chat_id INTEGER,
  message_id INTEGER,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  option_count INTEGER NOT NULL,
  allows_multiple_answers INTEGER NOT NULL,
  is_anonymous INTEGER NOT NULL,
  is_closed INTEGER NOT NULL,
  closed_update_id INTEGER,
  last_update_id INTEGER NOT NULL,
  total_voter_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gb_poll_votes (
  poll_id TEXT NOT NULL,
  voter_key TEXT NOT NULL,
  voter_type TEXT NOT NULL,
  voter_id INTEGER NOT NULL,
  option_ids_json TEXT NOT NULL,
  last_update_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (poll_id, voter_key)
);

CREATE TABLE gb_published_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_chat_id INTEGER NOT NULL,
  thread_key INTEGER NOT NULL,
  publish_key TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  publisher_user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_published_key ON gb_published_posts (target_chat_id, thread_key, publish_key);
`;

/** @type {Record<string, any>} */
const mod = {};
/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-integration-primitives-"));
  const lib = join(dir, "tgcloud", "lib", "gramblocks");
  mkdirSync(lib, { recursive: true });

  for (const id of [...SUPPORTING_DEP_IDS, ...NEW_BLOCK_IDS]) {
    const filesRoot = join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks");
    if (!existsSync(filesRoot)) continue;
    for (const name of readdirSync(filesRoot)) {
      if (!name.endsWith(".js") || name.endsWith("-schema.js")) continue;
      const target = join(lib, name);
      if (!existsSync(target)) {
        copyFileSync(join(filesRoot, name), target);
      }
    }
  }
  return lib;
}

function fakeApi(impl = {}) {
  /** @type {Array<{ method: string, params: object }>} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") {
      return impl[method](params, calls.length);
    }
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

before(async () => {
  const assembledLib = assembleInstallLayout();
  const load = (name) => import(pathToFileURL(join(assembledLib, name)).href);
  mod.htmlFormat = await load("html-format.js");
  mod.mediaGroup = await load("media-group-collector.js");
  mod.mediaIntake = await load("media-intake.js");
  mod.outboundJson = await load("outbound-json-client.js");
  mod.localeCatalog = await load("locale-catalog.js");
  mod.pollTracker = await load("poll-vote-tracker.js");
  mod.operatorPublish = await load("operator-publish.js");
});

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(INTEGRATION_DDL);
});

// —— Manifest, schema & CLI snapshot contract ———————————————————————————

describe("integration primitives contract & schemas", () => {
  it("validates manifests, snapshot digests, and topological dependency plan", () => {
    const allowedCategories = new Set([
      "bot",
      "mini-app",
      "payments",
      "data",
      "community",
      "operations",
    ]);
    const ownedFiles = new Set();
    const snapshotBlocks = [];

    for (const id of [...SUPPORTING_DEP_IDS, ...NEW_BLOCK_IDS]) {
      const manifest = JSON.parse(readFileSync(join(REGISTRY, id, "block.json"), "utf8"));
      assert.equal(manifest.id, id);
      assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
      assert.ok(allowedCategories.has(manifest.category));
      assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 1);
      assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
      assert.ok(Array.isArray(manifest.verification) && manifest.verification.length >= 1);
      assert.ok(!manifest.verification.includes("live"));

      const files = [];
      const filesDir = join(REGISTRY, id, "files");
      const walk = (dir, relBase) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const abs = join(dir, entry.name);
          const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(abs, rel);
          else {
            assert.ok(!ownedFiles.has(rel), `duplicate owned destination ${rel}`);
            ownedFiles.add(rel);
            const content = readFileSync(abs, "utf8");
            files.push({ path: rel, content, sha256: sha256(content) });
          }
        }
      };
      walk(filesDir, "");
      assert.ok(files.some((f) => f.path.endsWith(".js") && !f.path.endsWith("-schema.js")));
      snapshotBlocks.push({ ...manifest, files });
    }

    const validated = validateSnapshot({ schemaVersion: 1, blocks: snapshotBlocks }, "test");
    const byId = new Map(validated.blocks.map((b) => [b.id, b]));
    const { plan: orderedIds } = buildDependencyPlan(NEW_BLOCK_IDS, byId);
    assert.ok(orderedIds.indexOf("html-format") < orderedIds.indexOf("locale-catalog"));
    assert.ok(orderedIds.indexOf("admin-acl") < orderedIds.indexOf("operator-publish"));
    assert.ok(orderedIds.indexOf("html-format") < orderedIds.indexOf("operator-publish"));

    for (const block of validated.blocks) {
      if (!NEW_BLOCK_IDS.includes(block.id)) continue;
      for (const file of block.files) {
        assert.ok(
          !/\bfrom\s+["']node:|\bimport\s*\(\s*["']node:/.test(file.content),
          `${file.path} must not import node: builtins`,
        );
        assert.ok(!file.content.includes("globalThis.fetch"), `${file.path} must not assume globalThis.fetch`);
      }
    }
  });

  it("loads schema fragments via sdk/db with gb_ tables and no node: imports", async () => {
    const schemas = [
      [
        "../registry/media-group-collector/files/tgcloud/lib/gramblocks/media-group-collector-schema.js",
        ["gbMediaGroupItems"],
      ],
      [
        "../registry/media-intake/files/tgcloud/lib/gramblocks/media-intake-schema.js",
        ["gbMediaAssets"],
      ],
      [
        "../registry/poll-vote-tracker/files/tgcloud/lib/gramblocks/poll-vote-tracker-schema.js",
        ["gbPolls", "gbPollVotes"],
      ],
      [
        "../registry/operator-publish/files/tgcloud/lib/gramblocks/operator-publish-schema.js",
        ["gbPublishedPosts"],
      ],
    ];

    for (const [rel, names] of schemas) {
      const loaded = await import(rel);
      for (const exportName of names) {
        assert.ok(loaded[exportName], `missing schema export ${exportName}`);
        assert.match(loaded[exportName].__table, /^gb_/);
      }
    }
  });
});

// —— 1. media-group-collector —————————————————————————————————————————————

describe("media-group-collector", () => {
  it("isolates topics, deduplicates replays, enforces bounds, and flushes atomically", async () => {
    const t0 = 1_700_000_000_000;
    const baseMsg = (overrides) => ({
      message_id: 101,
      chat: { id: -100111, type: "supergroup" },
      from: { id: 77 },
      media_group_id: "mg-1",
      photo: [
        { file_id: "small", file_unique_id: "u_small", width: 90, height: 90, file_size: 1000 },
        { file_id: "large_101", file_unique_id: "u_large_101", width: 1280, height: 720, file_size: 50000 },
      ],
      ...overrides,
    });

    // Topic 10 receives two items + replay of message_id 101.
    const r1 = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: baseMsg({ message_id: 101, message_thread_id: 10, caption: "Album caption" }),
      now: t0,
    });
    assert.equal(r1.collected, true);
    assert.equal(r1.itemCount, 1);

    const replay = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: baseMsg({ message_id: 101, message_thread_id: 10, caption: "Album caption" }),
      now: t0 + 10,
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.itemCount, 1);

    const r2 = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: baseMsg({
        message_id: 102,
        message_thread_id: 10,
        video: { file_id: "vid_102", file_unique_id: "u_vid_102", duration: 12 },
        photo: undefined,
      }),
      now: t0 + 200,
    });
    assert.equal(r2.itemCount, 2);

    // Same media_group_id in topic 20 stays isolated.
    const otherTopic = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: baseMsg({ message_id: 201, message_thread_id: 20 }),
      now: t0 + 250,
    });
    assert.equal(otherTopic.itemCount, 1);

    // Respects quiet window before explicit flush.
    const tooEarly = await mod.mediaGroup.flushMediaGroup({
      db,
      chatId: -100111,
      messageThreadId: 10,
      mediaGroupId: "mg-1",
      minQuietMs: 1000,
      now: t0 + 500,
    });
    assert.equal(tooEarly.flushed, false);
    assert.equal(tooEarly.reason, "quiet_window_not_elapsed");
    assert.equal(tooEarly.retryAfterMs, 700);

    // Concurrent explicit flushers produce a single winner.
    const [fA, fB] = await Promise.all([
      mod.mediaGroup.flushMediaGroup({
        db,
        chatId: -100111,
        messageThreadId: 10,
        mediaGroupId: "mg-1",
        minQuietMs: 1000,
        now: t0 + 1500,
      }),
      mod.mediaGroup.flushMediaGroup({
        db,
        chatId: -100111,
        messageThreadId: 10,
        mediaGroupId: "mg-1",
        minQuietMs: 1000,
        now: t0 + 1500,
      }),
    ]);
    const winners = [fA, fB].filter((f) => f.flushed);
    assert.equal(winners.length, 1);
    assert.equal(winners[0].items.length, 2);
    assert.equal(winners[0].items[0].fileId, "large_101");
    assert.equal(winners[0].items[1].fileId, "vid_102");

    // Build sendMediaGroup payload.
    const album = mod.mediaGroup.buildInputMediaAlbum(winners[0].items);
    assert.equal(album.ok, true);
    assert.equal(album.media[0].type, "photo");
    assert.equal(album.media[0].caption, "Album caption");
    assert.equal(album.media[1].type, "video");

    // Late arrival after flush is rejected.
    const late = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: baseMsg({ message_id: 103, message_thread_id: 10 }),
      now: t0 + 1600,
    });
    assert.equal(late.collected, false);
    assert.equal(late.reason, "already_flushed");

    // Topic 20 is still buffered and discoverable via listFlushableMediaGroups.
    const ready = await mod.mediaGroup.listFlushableMediaGroups({
      db,
      minQuietMs: 1000,
      now: t0 + 2000,
    });
    assert.equal(ready.length, 1);
    assert.equal(ready[0].messageThreadId, 20);
  });

  it("enforces item-per-group and pending-groups-per-chat bounds and rejects incompatible mixes", async () => {
    const t0 = 1_700_000_000_000;
    for (let i = 1; i <= 2; i++) {
      const ok = await mod.mediaGroup.collectMediaGroupItem({
        db,
        message: {
          message_id: i,
          chat: { id: -100222 },
          media_group_id: "bounded",
          document: { file_id: `doc_${i}`, file_unique_id: `u_${i}` },
        },
        maxItemsPerGroup: 2,
        now: t0 + i,
      });
      assert.equal(ok.collected, true);
    }
    const overflow = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: {
        message_id: 3,
        chat: { id: -100222 },
        media_group_id: "bounded",
        document: { file_id: "doc_3", file_unique_id: "u_3" },
      },
      maxItemsPerGroup: 2,
      now: t0 + 10,
    });
    assert.equal(overflow.collected, false);
    assert.equal(overflow.reason, "group_item_limit");

    const secondGroupDenied = await mod.mediaGroup.collectMediaGroupItem({
      db,
      message: {
        message_id: 10,
        chat: { id: -100222 },
        media_group_id: "another-group",
        document: { file_id: "doc_10", file_unique_id: "u_10" },
      },
      maxPendingGroupsPerChat: 1,
      now: t0 + 20,
    });
    assert.equal(secondGroupDenied.collected, false);
    assert.equal(secondGroupDenied.reason, "chat_pending_group_limit");

    const badMix = mod.mediaGroup.buildInputMediaAlbum([
      { mediaKind: "photo", fileId: "p1", caption: null, captionEntities: null },
      { mediaKind: "document", fileId: "d1", caption: null, captionEntities: null },
    ]);
    assert.equal(badMix.ok, false);
    assert.equal(badMix.reason, "mixed_incompatible_media");
  });
});

// —— 2. media-intake ——————————————————————————————————————————————————————

describe("media-intake", () => {
  it("validates size/MIME/duration bounds, sanitizes filenames, and resolves getFile safely", async () => {
    const ext = mod.mediaIntake.extractMediaAttachment({
      message_id: 55,
      chat: { id: 9001 },
      from: { id: 42 },
      document: {
        file_id: "doc_abc",
        file_unique_id: "uniq_doc_abc",
        file_name: "../../secret/..\\voice-note.ogg",
        mime_type: "AUDIO/OGG",
        file_size: 120_000,
      },
    });
    assert.equal(ext.ok, true);
    assert.equal(ext.media.fileName, "voice-note.ogg");
    assert.equal(ext.media.mimeType, "audio/ogg");

    const okPolicy = mod.mediaIntake.validateMediaIntake(ext.media, {
      allowedKinds: ["document", "voice"],
      allowedMimeTypes: ["audio/*"],
      allowedExtensions: [".ogg", ".mp3"],
      maxBytes: 1_000_000,
    });
    assert.equal(okPolicy.valid, true);

    const tooLarge = mod.mediaIntake.validateMediaIntake(
      { ...ext.media, fileSize: mod.mediaIntake.TELEGRAM_GETFILE_MAX_BYTES + 1 },
      {},
    );
    assert.equal(tooLarge.valid, false);
    assert.equal(tooLarge.code, "file_too_large");

    const badExt = mod.mediaIntake.validateMediaIntake(ext.media, {
      allowedExtensions: [".pdf"],
    });
    assert.equal(badExt.valid, false);
    assert.equal(badExt.code, "disallowed_extension");

    // Reject unsafe getFile traversal path.
    const badApi = fakeApi({
      getFile: async () => ({
        file_id: "doc_abc",
        file_unique_id: "uniq_doc_abc",
        file_size: 100,
        file_path: "../etc/passwd",
      }),
    });
    const rejectedPath = await mod.mediaIntake.resolveTelegramFile({
      apiInjected: badApi.apiInjected,
      fileId: "doc_abc",
    });
    assert.equal(rejectedPath.ok, false);
    assert.equal(rejectedPath.reason, "invalid_file_path");

    const goodApi = fakeApi({
      getFile: async () => ({
        file_id: "doc_abc",
        file_unique_id: "uniq_doc_abc",
        file_size: 120_000,
        file_path: "voice/file_12.ogg",
      }),
    });
    const resolved = await mod.mediaIntake.resolveTelegramFile({
      apiInjected: goodApi.apiInjected,
      fileId: "doc_abc",
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.filePath, "voice/file_12.ogg");
  });

  it("caches file_unique_id for AI/content reuse and builds zero-upload send payloads", async () => {
    const voiceMsg = {
      message_id: 1,
      chat: { id: 100 },
      from: { id: 501 },
      voice: {
        file_id: "voice_v1",
        file_unique_id: "uniq_voice_1",
        mime_type: "audio/ogg",
        file_size: 4096,
        duration: 14,
      },
    };
    const first = mod.mediaIntake.extractMediaAttachment(voiceMsg);
    assert.equal(first.ok, true);

    const saved1 = await mod.mediaIntake.recordMediaAsset({
      db,
      media: first.media,
      ownerUserId: 501,
      meta: { transcript: "hello world" },
      now: 1000,
    });
    assert.equal(saved1.reused, false);
    assert.equal(saved1.reuseCount, 1);

    // Another user forwards the same audio -> same file_unique_id, refreshed file_id, original owner kept.
    const saved2 = await mod.mediaIntake.recordMediaAsset({
      db,
      media: { ...first.media, fileId: "voice_v2", userId: 999 },
      ownerUserId: 999,
      meta: { language: "en" },
      now: 2000,
    });
    assert.equal(saved2.reused, true);
    assert.equal(saved2.reuseCount, 2);
    assert.equal(saved2.fileId, "voice_v2");
    assert.equal(saved2.ownerUserId, 501);
    assert.deepEqual(saved2.meta, { transcript: "hello world", language: "en" });

    const cached = await mod.mediaIntake.findReusableMedia({
      db,
      fileUniqueId: "uniq_voice_1",
    });
    assert.ok(cached);
    const sendCall = mod.mediaIntake.buildReuseSendPayload(cached, {
      chatId: -100777,
      caption: "Reused audio",
    });
    assert.equal(sendCall.method, "sendVoice");
    assert.equal(sendCall.params.voice, "voice_v2");
    assert.equal(sendCall.params.chat_id, -100777);
  });
});

// —— 3. outbound-json-client —————————————————————————————————————————————

describe("outbound-json-client", () => {
  it("rejects missing transport, non-HTTPS/private hosts, host mismatch, and path traversal", async () => {
    assert.throws(
      () =>
        mod.outboundJson.createOutboundJsonClient({
          baseUrl: "https://api.example.com",
          allowedHosts: ["api.example.com"],
          allowedPathPrefixes: ["/v1/"],
        }),
      /fetchInjected/,
    );

    for (const badBase of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://169.254.169.254/latest",
      "https://[::1]/v1",
      "https://metadata.internal/v1",
    ]) {
      assert.throws(
        () =>
          mod.outboundJson.createOutboundJsonClient({
            baseUrl: badBase,
            allowedHosts: ["api.example.com"],
            allowedPathPrefixes: ["/v1/"],
            fetchInjected: async () => ({ status: 200, text: async () => "{}" }),
          }),
        `expected rejection for ${badBase}`,
      );
    }

    assert.throws(
      () =>
        mod.outboundJson.createOutboundJsonClient({
          baseUrl: "https://api.example.com",
          allowedHosts: ["other.example.com"],
          allowedPathPrefixes: ["/v1/"],
          fetchInjected: async () => ({ status: 200, text: async () => "{}" }),
        }),
      /allowedHosts/,
    );

    const seen = [];
    const client = mod.outboundJson.createOutboundJsonClient({
      baseUrl: "https://api.example.com/api",
      allowedHosts: ["api.example.com"],
      allowedPathPrefixes: ["/v1/"],
      allowedMethods: ["GET", "POST"],
      headers: { Authorization: "Bearer secret-token" },
      maxRequestBytes: 64,
      maxResponseBytes: 128,
      timeoutMs: 200,
      fetchInjected: async (url, init) => {
        seen.push({ url, init });
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          text: async () => JSON.stringify({ ok: true }),
        };
      },
    });

    // Traversal, full URL, query injection, disallowed path, and oversized payload must never reach fetchInjected.
    for (const badPath of [
      "https://evil.com/v1/x",
      "//evil.com/v1/x",
      "/v1/../admin",
      "/v1/%2e%2e/admin",
      "/v1/items?host=evil",
      "/v2/items",
    ]) {
      const r = await client.request({ method: "GET", path: badPath });
      assert.equal(r.ok, false);
      assert.equal(seen.length, 0);
    }

    const tooBig = await client.request({
      method: "POST",
      path: "/v1/items",
      body: { data: "x".repeat(100) },
    });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.reason, "request_body_too_large");
    assert.equal(seen.length, 0);

    // Valid allowlisted call builds exact URL and query without touching global fetch.
    const good = await client.request({
      method: "POST",
      path: "/v1/items",
      query: { page: 2 },
      body: { q: "hi" },
    });
    assert.equal(good.ok, true);
    assert.equal(good.data.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://api.example.com/api/v1/items?page=2");
    assert.equal(seen[0].init.headers.authorization, "Bearer secret-token");
  });

  it("bounds streamed response bytes, classifies 429/5xx vs 4xx, and enforces timeout", async () => {
    // Streaming response exceeding maxResponseBytes aborts early.
    const bigStreamClient = mod.outboundJson.createOutboundJsonClient({
      baseUrl: "https://api.example.com",
      allowedHosts: ["api.example.com"],
      allowedPathPrefixes: ["/v1/"],
      maxResponseBytes: 64,
      fetchInjected: async () => {
        let pulled = 0;
        return {
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  pulled += 1;
                  if (pulled > 3) return { done: true };
                  return { done: false, value: new Uint8Array(40).fill(65) };
                },
                async cancel() {},
              };
            },
          },
        };
      },
    });
    const bigRes = await bigStreamClient.request({ method: "GET", path: "/v1/stream" });
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.reason, "response_too_large");

    // 429 Retry-After vs 400 terminal.
    let statusToSend = 429;
    const statusClient = mod.outboundJson.createOutboundJsonClient({
      baseUrl: "https://api.example.com",
      allowedHosts: ["api.example.com"],
      allowedPathPrefixes: ["/v1/"],
      fetchInjected: async () => ({
        status: statusToSend,
        headers: { "Retry-After": "12" },
        text: async () => JSON.stringify({ error: "rate_limited" }),
      }),
    });
    const r429 = await statusClient.request({ method: "POST", path: "/v1/run", body: {} });
    assert.equal(r429.ok, false);
    assert.equal(r429.retryable, true);
    assert.equal(r429.retryAfterSec, 12);

    statusToSend = 400;
    const r400 = await statusClient.request({ method: "POST", path: "/v1/run", body: {} });
    assert.equal(r400.ok, false);
    assert.equal(r400.retryable, false);

    // Timeout enforcement even when fetchInjected hangs.
    const slowClient = mod.outboundJson.createOutboundJsonClient({
      baseUrl: "https://api.example.com",
      allowedHosts: ["api.example.com"],
      allowedPathPrefixes: ["/v1/"],
      timeoutMs: 60,
      fetchInjected: () => new Promise(() => {}),
    });
    const timedOut = await slowClient.request({ method: "GET", path: "/v1/slow" });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.retryable, true);
    assert.equal(timedOut.reason, "request_timeout");
  });
});

// —— 4. locale-catalog ——————————————————————————————————————————————————

describe("locale-catalog", () => {
  it("resolves BCP-47 fallback chains, plural forms, and escaping boundaries", () => {
    const catalog = mod.localeCatalog.createMessageCatalog({
      defaultLocale: "en",
      messages: {
        en: {
          welcome: "Hello, <b>{name}</b>! {badge}",
          items: {
            zero: "No items for {name}",
            one: "1 item for {name}",
            other: "{count} items for {name}",
          },
          md_note: {
            mode: "markdown_v2",
            template: "*Note* for {name}: {detail}",
          },
        },
        pt: {
          welcome: "Olá, <b>{name}</b>! {badge}",
        },
      },
    });

    const loc = mod.localeCatalog.resolveUserLocale(
      { message: { from: { language_code: "pt_BR" } } },
      { supportedLocales: catalog.supportedLocales, defaultLocale: catalog.defaultLocale },
    );
    assert.equal(loc, "pt");

    // Untrusted HTML in {name} is escaped; spoofed plain object in {badge} is NOT treated as trustedHtml.
    const msg = catalog.toSendMessage(
      12345,
      "welcome",
      {
        name: '<script>alert(1)</script> & {other}',
        badge: { html: "<b>SPOOF</b>" },
      },
      { locale: "pt-BR" },
    );
    assert.equal(msg.parse_mode, "HTML");
    assert.ok(msg.text.startsWith("Olá, <b>&lt;script&gt;alert(1)&lt;/script&gt; &amp; {other}</b>!"));
    assert.ok(!msg.text.includes("<b>SPOOF</b>"));

    // Genuine trustedHtml from html-format works in HTML mode, rejected in MarkdownV2 mode.
    const safeHtml = catalog.t(
      "welcome",
      {
        name: "Alice",
        badge: mod.localeCatalog.trustedHtml(mod.htmlFormat.bold("PRO")),
      },
      { locale: "en" },
    );
    assert.equal(safeHtml, "Hello, <b>Alice</b>! <b>PRO</b>");

    assert.throws(
      () =>
        catalog.t("md_note", {
          name: "Alice",
          detail: mod.localeCatalog.trustedHtml("<b>bad</b>"),
        }),
      /only allowed in html mode/,
    );

    // MarkdownV2 escaping boundary.
    const md = catalog.toSendMessage(12345, "md_note", {
      name: "Bob_1",
      detail: "v2.0 (beta)!",
    });
    assert.equal(md.parse_mode, "MarkdownV2");
    assert.equal(md.text, "*Note* for Bob\\_1: v2\\.0 \\(beta\\)\\!");

    // Pluralization.
    assert.equal(catalog.t("items", { count: 0, name: "<A>" }), "No items for &lt;A&gt;");
    assert.equal(catalog.t("items", { count: 1, name: "<A>" }), "1 item for &lt;A&gt;");
    assert.equal(catalog.t("items", { count: 5, name: "<A>" }), "5 items for &lt;A&gt;");
  });
});

// —— 5. poll-vote-tracker —————————————————————————————————————————————————

describe("poll-vote-tracker", () => {
  it("tracks user and voter_chat votes idempotently, handles retractions, and ignores stale updates", async () => {
    await mod.pollTracker.registerPollFromMessage({
      db,
      message: {
        message_id: 90,
        chat: { id: -100555 },
        poll: {
          id: "poll-1",
          question: "Pick a day",
          options: [
            { text: "Mon", voter_count: 0 },
            { text: "Tue", voter_count: 0 },
            { text: "Wed", voter_count: 0 },
          ],
          total_voter_count: 0,
          is_closed: false,
          is_anonymous: false,
          type: "regular",
          allows_multiple_answers: false,
        },
      },
      now: 1000,
    });

    // User 10 votes Mon (update_id: 100).
    const v1 = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 100,
        poll_answer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [0] },
      },
      now: 1100,
    });
    assert.equal(v1.applied, true);
    assert.equal(v1.changed, true);

    // Stale update_id 95 arrives late -> ignored.
    const stale = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 95,
        poll_answer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [2] },
      },
      now: 1200,
    });
    assert.equal(stale.applied, false);
    assert.equal(stale.stale, true);

    // Duplicate replay of update_id 100 -> ignored cleanly.
    const dup = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 100,
        poll_answer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [0] },
      },
      now: 1250,
    });
    assert.equal(dup.applied, false);
    assert.equal(dup.duplicate, true);

    // Channel voter_chat votes Tue (update_id: 101).
    const chatVote = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 101,
        poll_answer: { poll_id: "poll-1", voter_chat: { id: -100888 }, option_ids: [1] },
      },
      now: 1300,
    });
    assert.equal(chatVote.applied, true);

    // User 10 switches vote to Tue (update_id: 102) then retracts (update_id: 103).
    await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 102,
        poll_answer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [1] },
      },
      now: 1400,
    });
    const retracted = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 103,
        poll_answer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [] },
      },
      now: 1500,
    });
    assert.equal(retracted.retracted, true);

    const tally = await mod.pollTracker.getPollTally({ db, pollId: "poll-1" });
    assert.equal(tally.activeVoters, 1);
    assert.equal(tally.retractedVoters, 1);
    assert.deepEqual(
      tally.options.map((o) => o.trackedVotes),
      [0, 1, 0],
    );

    // Multiple options rejected on single-answer poll.
    const multiBad = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 104,
        poll_answer: { poll_id: "poll-1", user: { id: 11 }, option_ids: [0, 1] },
      },
    });
    assert.equal(multiBad.applied, false);
    assert.equal(multiBad.reason, "multiple_answers_not_allowed");

    // Update.poll closes the poll; stale Update.poll (update_id 50) ignored; new votes rejected.
    await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 105,
        poll: { id: "poll-1", is_closed: true, total_voter_count: 1, options: [] },
      },
    });
    const staleOpen = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 50,
        poll: { id: "poll-1", is_closed: false, total_voter_count: 0, options: [] },
      },
    });
    assert.equal(staleOpen.stale, true);

    const afterClose = await mod.pollTracker.handlePollUpdate({
      db,
      update: {
        update_id: 106,
        poll_answer: { poll_id: "poll-1", user: { id: 12 }, option_ids: [0] },
      },
    });
    assert.equal(afterClose.applied, false);
    assert.equal(afterClose.reason, "poll_closed");
  });
});

// —— 6. operator-publish ——————————————————————————————————————————————————

describe("operator-publish", () => {
  it("gates on admin-acl, deduplicates retries, edits in place, and rolls back failed sends", async () => {
    let nextMessageId = 500;
    let role = "member";
    let failNextSend = false;

    const { apiInjected, calls } = fakeApi({
      getChatMember: async ({ user_id }) => {
        if (role === "member") return { status: "member", user: { id: user_id } };
        if (role === "editor_only") {
          return {
            status: "administrator",
            can_post_messages: false,
            can_edit_messages: true,
            can_delete_messages: false,
          };
        }
        return {
          status: "administrator",
          can_post_messages: true,
          can_edit_messages: true,
          can_delete_messages: true,
        };
      },
      sendMessage: async () => {
        if (failNextSend) {
          failNextSend = false;
          // Known refusal (BotApiError.code 400) releases the claim. A 5xx stays unresolved.
          throw Object.assign(new Error("Bad Request: chat not found"), {
            name: "BotApiError",
            code: 400,
            description: "Bad Request: chat not found",
          });
        }
        return { message_id: ++nextMessageId };
      },
      editMessageText: async () => ({ message_id: nextMessageId }),
      deleteMessage: async () => true,
    });

    // Guard flags required.
    const noAllow = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Hello <world>",
      actorId: 1,
      actorValidated: true,
      allowPublish: false,
    });
    assert.equal(noAllow.ok, false);
    assert.equal(noAllow.reason, "publish_not_enabled");

    // Member denied by admin-acl.
    const denied = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Hello <world>",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "not_admin");

    // Admin lacking can_post_messages denied.
    role = "editor_only";
    const missingPerm = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Hello <world>",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(missingPerm.ok, false);
    assert.equal(missingPerm.reason, "missing_can_post_messages");

    // Failed sendMessage rolls back claim so next attempt succeeds.
    role = "full_admin";
    failNextSend = true;
    const failedSend = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Hello <world>",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(failedSend.ok, false);

    // Concurrent publish attempts for same key result in one sendMessage.
    const [p1, p2] = await Promise.all([
      mod.operatorPublish.publishOrUpdatePost({
        db,
        apiInjected,
        targetChatId: -100999,
        publishKey: "release-1",
        text: "Hello <world>",
        actorId: 1,
        actorValidated: true,
        allowPublish: true,
      }),
      mod.operatorPublish.publishOrUpdatePost({
        db,
        apiInjected,
        targetChatId: -100999,
        publishKey: "release-1",
        text: "Hello <world>",
        actorId: 1,
        actorValidated: true,
        allowPublish: true,
      }),
    ]);
    const succeeded = [p1, p2].filter((r) => r.ok);
    assert.equal(succeeded.length, 1);
    assert.equal(succeeded[0].action, "published");
    assert.equal(succeeded[0].messageId, 501);
    const sendCall = calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.equal(sendCall.params.text, "Hello &lt;world&gt;");

    // Exact retry deduplicates without calling sendMessage or editMessageText.
    const beforeCalls = calls.length;
    const dedup = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Hello <world>",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(dedup.ok, true);
    assert.equal(dedup.action, "deduplicated");
    assert.equal(calls.slice(beforeCalls).filter((c) => c.method !== "getChatMember").length, 0);

    // Content change edits message_id 501 in place.
    const edited = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Updated announcement",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.action, "edited");
    assert.equal(edited.messageId, 501);

    // Retract requires allowDelete: true, then allows republishing under same key.
    const noDel = await mod.operatorPublish.retractPublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      actorId: 1,
      actorValidated: true,
      allowDelete: false,
    });
    assert.equal(noDel.ok, false);
    assert.equal(noDel.reason, "delete_not_enabled");

    const del = await mod.operatorPublish.retractPublishedPost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      actorId: 1,
      actorValidated: true,
      allowDelete: true,
    });
    assert.equal(del.ok, true);
    assert.equal(del.retracted, true);

    const republished = await mod.operatorPublish.publishOrUpdatePost({
      db,
      apiInjected,
      targetChatId: -100999,
      publishKey: "release-1",
      text: "Fresh post",
      actorId: 1,
      actorValidated: true,
      allowPublish: true,
    });
    assert.equal(republished.ok, true);
    assert.equal(republished.action, "published");
    assert.equal(republished.messageId, 502);

    // Pure-JS SHA-256 matches Node crypto digest.
    const sample = "gramblocks:publish:test:🚀";
    assert.equal(
      mod.operatorPublish.sha256Hex(sample),
      createHash("sha256").update(sample, "utf8").digest("hex"),
    );
  });
});
