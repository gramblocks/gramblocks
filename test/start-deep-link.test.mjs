import assert from "node:assert/strict";
import { register } from "node:module";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(ROOT, "test/")));

const BLOCK_IDS = ["idempotency-lease", "start-deep-link"];

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-start-deep-link-"));
  const lib = join(dir, "tgcloud", "lib", "gramblocks");
  mkdirSync(lib, { recursive: true });
  for (const id of BLOCK_IDS) {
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
  return { dir, lib };
}

const DDL = `
CREATE TABLE gb_idempotency (
  scope TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, idem_key)
);

CREATE TABLE gb_start_deep_links (
  token TEXT PRIMARY KEY NOT NULL,
  workflow TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  single_use INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  target_user_id INTEGER,
  created_by_user_id INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER,
  expires_at INTEGER,
  consumed_at INTEGER,
  consumed_by_user_id INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gb_start_deep_links_workflow ON gb_start_deep_links (workflow, status, created_at);
CREATE INDEX idx_gb_start_deep_links_expires ON gb_start_deep_links (expires_at);
`;

/** @type {string} */
let tempDir;
/** @type {typeof import("../registry/start-deep-link/files/tgcloud/lib/gramblocks/start-deep-link.js")} */
let sdl;
/** @type {any} */
let sdlSchema;
/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

before(async () => {
  const layout = assembleInstallLayout();
  tempDir = layout.dir;
  sdl = await import(pathToFileURL(join(layout.lib, "start-deep-link.js")).href);
  sdlSchema = await import(
    pathToFileURL(
      join(REGISTRY, "start-deep-link/files/tgcloud/lib/gramblocks/start-deep-link-schema.js"),
    ).href
  );
});

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(DDL);
});

describe("start-deep-link manifest, schema, and scope boundaries", () => {
  it("declares idempotency-lease dependency, local verification, and gb_ schema", () => {
    const manifest = JSON.parse(readFileSync(join(REGISTRY, "start-deep-link", "block.json"), "utf8"));
    assert.equal(manifest.id, "start-deep-link");
    assert.equal(manifest.category, "bot");
    assert.deepEqual(manifest.dependencies, ["idempotency-lease"]);
    assert.deepEqual(manifest.verification, ["local"]);
    assert.ok(!manifest.verification.includes("live"));

    assert.ok(sdlSchema.gbStartDeepLinks);
    assert.equal(sdlSchema.gbStartDeepLinks.__table, "gb_start_deep_links");
  });

  it("keeps Mini App start_param and first-touch referral off start-deep-link", () => {
    const filesDir = join(REGISTRY, "start-deep-link", "files");
    assert.equal(existsSync(join(filesDir, "gramblocks-web")), false);

    const source = readFileSync(
      join(filesDir, "tgcloud", "lib", "gramblocks", "start-deep-link.js"),
      "utf8",
    );
    assert.doesNotMatch(source, /tgWebAppStartParam|startapp=|startattach=|initData/i);
    assert.doesNotMatch(source, /gb_referral_codes|gb_referral_attributions|attributeFirstTouch/);

    assert.throws(
      () => sdl.buildStartUrl({ botUsername: "mybot", payload: "a".repeat(65) }),
      /PAYLOAD_TOO_LONG|payload_too_long/,
    );
    if (tempDir) {
      assert.ok(existsSync(tempDir));
    }
  });
});

describe("64-byte /start payload parsing and encoding", () => {
  it("accepts payloads up to 64 bytes and rejects > 64 bytes or invalid characters", () => {
    const exact64 = "a".repeat(64);
    const ok64 = sdl.parseStartPayload(exact64);
    assert.equal(ok64.ok, true);
    assert.equal(ok64.byteLength, 64);
    assert.equal(ok64.mode, "inline");
    assert.equal(ok64.kind, "raw");
    assert.equal(ok64.payload, exact64);

    const over64 = "a".repeat(65);
    const bad65 = sdl.parseStartPayload(over64);
    assert.deepEqual(bad65, { ok: false, reason: "payload_too_long", byteLength: 65 });

    const emojiOver64 = "🚀".repeat(17);
    const badEmojiLen = sdl.parseStartPayload(emojiOver64);
    assert.equal(badEmojiLen.ok, false);
    assert.equal(badEmojiLen.reason, "payload_too_long");
    assert.equal(badEmojiLen.byteLength, 68);

    assert.equal(sdl.parseStartPayload("🚀").reason, "invalid_charset");
    assert.equal(sdl.parseStartPayload("foo bar").reason, "invalid_charset");
    assert.equal(sdl.parseStartPayload("foo:bar").reason, "invalid_charset");
    assert.equal(sdl.parseStartPayload("").reason, "empty");
    assert.equal(sdl.parseStartPayload(null).reason, "empty");
    assert.equal(sdl.parseStartPayload(123).reason, "not_string");
    assert.equal(sdl.parseStartPayload("tok_").reason, "invalid_token");
  });

  it("parses structured inline payloads, opaque token prefixes, and /start@Bot commands", () => {
    const structured = sdl.parseStartPayload("order__ord-42");
    assert.deepEqual(structured, {
      ok: true,
      raw: "order__ord-42",
      byteLength: 13,
      mode: "inline",
      kind: "order",
      payload: "ord-42",
      parts: ["ord-42"],
    });

    const multiPart = sdl.parseStartPayload("checkout__cart__99");
    assert.deepEqual(multiPart, {
      ok: true,
      raw: "checkout__cart__99",
      byteLength: 18,
      mode: "inline",
      kind: "checkout",
      payload: "cart__99",
      parts: ["cart", "99"],
    });

    // Does not interpret ref_ as special referral attribution; stays generic raw inline payload
    const refLike = sdl.parseStartPayload("ref_alice");
    assert.equal(refLike.ok, true);
    assert.equal(refLike.mode, "inline");
    assert.equal(refLike.kind, "raw");
    assert.equal(refLike.payload, "ref_alice");

    const tok = sdl.parseStartPayload("tok_0123456789abcdef0123456789abcdef");
    assert.equal(tok.ok, true);
    assert.equal(tok.mode, "token");
    assert.equal(tok.kind, "token");
    assert.equal(tok.token, "tok_0123456789abcdef0123456789abcdef");

    const bareStart = sdl.parseStartCommand("/start");
    assert.deepEqual(bareStart, {
      ok: true,
      hasPayload: false,
      botTarget: null,
      mode: "empty",
      kind: "empty",
      raw: null,
      payload: null,
      parts: [],
      byteLength: 0,
    });

    const targeted = sdl.parseStartCommand("/start@DemoBot order__42", { botUsername: "@demobot" });
    assert.equal(targeted.ok, true);
    assert.equal(targeted.botTarget, "DemoBot");
    assert.equal(targeted.kind, "order");
    assert.equal(targeted.payload, "42");

    const foreign = sdl.parseStartCommand("/start@OtherBot order__42", { botUsername: "DemoBot" });
    assert.deepEqual(foreign, { ok: false, reason: "foreign_bot", botTarget: "OtherBot" });

    assert.equal(sdl.parseStartCommand("/startgroup order__42").reason, "not_start_command");
    assert.equal(sdl.parseStartCommand("/help").reason, "not_start_command");
  });

  it("encodes inline payloads and builds t.me/?start= URLs without exceeding 64 bytes", () => {
    const encoded = sdl.encodeInlinePayload({ kind: "plan", parts: ["pro", "yearly"] });
    assert.equal(encoded, "plan__pro__yearly");
    assert.equal(
      sdl.buildStartUrl({ botUsername: "@sample_bot", payload: encoded }),
      "https://t.me/sample_bot?start=plan__pro__yearly",
    );
    assert.equal(
      sdl.buildStartUrl({ botUsername: "sample_bot", payload: encoded, startgroup: true }),
      "https://t.me/sample_bot?startgroup=plan__pro__yearly",
    );
    assert.equal(sdl.buildStartUrl({ botUsername: "sample_bot" }), "https://t.me/sample_bot");

    assert.throws(() => sdl.encodeInlinePayload("tok_abc"), /reserved prefix/i);
    assert.throws(
      () => sdl.encodeInlinePayload({ kind: "long", payload: "x".repeat(60) }),
      /rejected \(payload_too_long\)/,
    );
  });
});

describe("opaque tokens for longer workflows & idempotency-lease replay protection", () => {
  it("automatically keeps compact workflows inline and stores opaque tokens for longer workflows", async () => {
    const inline = await sdl.prepareStartLink({
      db,
      workflow: "promo",
      payload: "spring26",
      botUsername: "shop_bot",
      now: 1_000,
    });
    assert.equal(inline.mode, "inline");
    assert.equal(inline.startPayload, "promo__spring26");
    assert.equal(inline.token, null);
    assert.equal(inline.url, "https://t.me/shop_bot?start=promo__spring26");
    const countAfterInline = await db.get("SELECT COUNT(*) AS n FROM gb_start_deep_links");
    assert.equal(countAfterInline.n, 0);

    const longPayload = {
      step: "checkout_confirm",
      cart: ["sku_alpha_001", "sku_beta_002", "sku_gamma_003"],
      coupon: "SPRING-2026-VIP",
      returnTo: "/checkout/summary?currency=XTR",
    };
    const tokenLink = await sdl.prepareStartLink({
      db,
      workflow: "checkout",
      payload: longPayload,
      botUsername: "shop_bot",
      now: 2_000,
    });
    assert.equal(tokenLink.mode, "token");
    assert.match(tokenLink.token, /^tok_[0-9a-f]{32}$/);
    assert.equal(sdl.utf8ByteLength(tokenLink.startPayload), 36);
    assert.equal(tokenLink.url, `https://t.me/shop_bot?start=${tokenLink.token}`);

    const inspected = await sdl.getStartToken({ db, token: tokenLink.token, now: 2_000 });
    assert.equal(inspected.workflow, "checkout");
    assert.deepEqual(inspected.payload, longPayload);
    assert.equal(inspected.status, "active");
    assert.equal(inspected.useCount, 0);
  });

  it("stores an opaque token when payload string > 64 bytes or contains non-deeplink chars", async () => {
    const longString = "segment_".repeat(12);
    const created = await sdl.prepareStartLink({
      db,
      workflow: "onboarding",
      payload: longString,
      now: 1_000,
    });
    assert.equal(created.mode, "token");
    assert.ok(sdl.utf8ByteLength(created.startPayload) <= 64);

    const resolved = await sdl.resolveStartDeepLink({
      db,
      message: { text: `/start ${created.startPayload}`, from: { id: 42 } },
      now: 1_050,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.mode, "token");
    assert.equal(resolved.workflow, "onboarding");
    assert.equal(resolved.payload, longString);
  });

  it("fails closed on sequential and concurrent replay of a single-use token", async () => {
    const created = await sdl.createStartToken({
      db,
      workflow: "magic_login",
      payload: { accountId: "acc_99", nonce: "n1" },
      singleUse: true,
      now: 10_000,
    });

    let sideEffects = 0;
    const [r1, r2] = await Promise.all([
      sdl.resolveStartDeepLink({
        db,
        message: { text: `/start ${created.startPayload}`, from: { id: 101 } },
        now: 10_100,
        onRedeem: async (rec) => {
          sideEffects += 1;
          return { linkedAccount: rec.payload.accountId };
        },
      }),
      sdl.resolveStartDeepLink({
        db,
        message: { text: `/start ${created.startPayload}`, from: { id: 202 } },
        now: 10_100,
        onRedeem: async (rec) => {
          sideEffects += 1;
          return { linkedAccount: rec.payload.accountId };
        },
      }),
    ]);

    const wins = [r1, r2].filter((r) => r.ok);
    const losses = [r1, r2].filter((r) => !r.ok);
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 1);
    assert.equal(sideEffects, 1);
    assert.deepEqual(wins[0].redeemResult, { linkedAccount: "acc_99" });
    assert.ok(["already_consumed", "in_flight"].includes(losses[0].reason));

    // Subsequent sequential replay by same user or another user must fail
    const replaySame = await sdl.consumeStartToken({
      db,
      token: created.token,
      userId: 101,
      now: 20_000,
    });
    assert.equal(replaySame.ok, false);
    assert.equal(replaySame.reason, "already_consumed");

    const replayOther = await sdl.consumeStartToken({
      db,
      token: created.token,
      userId: 999,
      now: 60_000,
    });
    assert.equal(replayOther.ok, false);
    assert.equal(replayOther.reason, "already_consumed");
    assert.equal(sideEffects, 1);
  });

  it("recovers cleanly if onRedeem throws before commit, and fails closed if row status lags after commit", async () => {
    const created = await sdl.createStartToken({
      db,
      workflow: "voucher",
      payload: { amount: 500 },
      singleUse: true,
      now: 1_000,
    });

    await assert.rejects(
      () =>
        sdl.consumeStartToken({
          db,
          token: created.token,
          userId: 77,
          now: 1_100,
          onRedeem: async () => {
            throw new Error("downstream outage");
          },
        }),
      /downstream outage/,
    );

    // Aborted lease leaves token active so legitimate retry succeeds
    const retry = await sdl.consumeStartToken({
      db,
      token: created.token,
      userId: 77,
      now: 1_200,
      onRedeem: async () => ({ redeemed: true }),
    });
    assert.equal(retry.ok, true);
    assert.deepEqual(retry.redeemResult, { redeemed: true });

    // Simulate crash between commitIdempotencyLease and UPDATE gb_start_deep_links
    await db.run(`UPDATE gb_start_deep_links SET status = 'active', use_count = 0 WHERE token = :t`, {
      ":t": created.token,
    });
    const postCrashReplay = await sdl.consumeStartToken({
      db,
      token: created.token,
      userId: 77,
      now: 1_300,
    });
    assert.equal(postCrashReplay.ok, false);
    assert.equal(postCrashReplay.reason, "already_consumed");
  });

  it("prevents stale worker from overwriting reclaimed expired lease", async () => {
    const created = await sdl.createStartToken({
      db,
      workflow: "handoff",
      payload: { docId: "d1" },
      singleUse: true,
      now: 1_000,
    });

    let slowResult;
    let reclaimerResult;

    slowResult = await sdl.consumeStartToken({
      db,
      token: created.token,
      userId: 10,
      now: 1_000,
      leaseMs: 100,
      onRedeem: async () => {
        // Simulate lease expiring at t=1200 and another worker reclaiming + committing
        reclaimerResult = await sdl.consumeStartToken({
          db,
          token: created.token,
          userId: 20,
          now: 1_200,
          leaseMs: 100,
          onRedeem: async () => "reclaimer_won",
        });
        return "slow_worker_done";
      },
    });

    assert.equal(reclaimerResult.ok, true);
    assert.equal(reclaimerResult.redeemResult, "reclaimer_won");
    assert.equal(slowResult.ok, false);
    assert.equal(slowResult.reason, "already_consumed");
  });

  it("enforces targetUserId binding, TTL expiration, missing actor, and explicit revocation", async () => {
    const bound = await sdl.createStartToken({
      db,
      workflow: "verify_account",
      payload: { code: "secret-1" },
      targetUserId: 500,
      ttlMs: 10_000,
      now: 1_000,
    });

    // Wrong user cannot consume AND does not burn the token
    const wrongUser = await sdl.resolveStartDeepLink({
      db,
      message: { text: `/start ${bound.startPayload}`, from: { id: 999 } },
      now: 2_000,
    });
    assert.equal(wrongUser.ok, false);
    assert.equal(wrongUser.reason, "user_mismatch");

    // Missing actor fails closed without consuming
    const noActor = await sdl.resolveStartDeepLink({
      db,
      message: { text: `/start ${bound.startPayload}` },
      now: 2_100,
    });
    assert.equal(noActor.ok, false);
    assert.equal(noActor.reason, "missing_actor");

    // Intended user can still redeem before expiration
    const rightUser = await sdl.resolveStartDeepLink({
      db,
      message: { text: `/start ${bound.startPayload}`, from: { id: 500 } },
      now: 2_200,
    });
    assert.equal(rightUser.ok, true);
    assert.deepEqual(rightUser.payload, { code: "secret-1" });

    // Expiration check
    const expiring = await sdl.createStartToken({
      db,
      workflow: "verify_account",
      payload: { code: "secret-2" },
      ttlMs: 5_000,
      now: 10_000,
    });
    assert.equal((await sdl.getStartToken({ db, token: expiring.token, now: 15_000 })).expired, true);
    const expiredAttempt = await sdl.consumeStartToken({
      db,
      token: expiring.token,
      userId: 500,
      now: 15_000,
    });
    assert.equal(expiredAttempt.ok, false);
    assert.equal(expiredAttempt.reason, "token_expired");

    // Revocation check
    const revocable = await sdl.createStartToken({
      db,
      workflow: "invite",
      payload: { group: "alpha" },
      now: 20_000,
    });
    const rev = await sdl.revokeStartToken({ db, token: revocable.token, now: 20_500 });
    assert.equal(rev.ok, true);
    const afterRevoke = await sdl.consumeStartToken({
      db,
      token: revocable.token,
      userId: 1,
      now: 21_000,
    });
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.reason, "token_revoked");
  });

  it("supports idempotent token creation, reusable maxUses tokens, and bounded pruning", async () => {
    const first = await sdl.createStartToken({
      db,
      workflow: "checkout",
      payload: { orderId: "ord_1", totalStars: 250 },
      idempotencyKey: "req_ord_1",
      now: 1_000,
    });
    const retry = await sdl.createStartToken({
      db,
      workflow: "checkout",
      payload: { orderId: "ord_1", totalStars: 250 },
      idempotencyKey: "req_ord_1",
      now: 1_500,
    });
    assert.equal(first.created, true);
    assert.equal(retry.created, false);
    assert.equal(retry.token, first.token);

    await assert.rejects(
      () =>
        sdl.createStartToken({
          db,
          workflow: "checkout",
          payload: { orderId: "ord_1", totalStars: 999 },
          idempotencyKey: "req_ord_1",
          now: 1_600,
        }),
      (err) => err.code === "IDEMPOTENCY_CONFLICT",
    );

    const reusable = await sdl.createStartToken({
      db,
      workflow: "campaign_bundle",
      payload: { tier: "gold", perks: ["a", "b"] },
      singleUse: false,
      maxUses: 2,
      now: 2_000,
    });

    const u1 = await sdl.consumeStartToken({
      db,
      token: reusable.token,
      userId: 11,
      idempotencyKey: "upd_100",
      now: 2_100,
    });
    assert.equal(u1.ok, true);
    assert.equal(u1.useCount, 1);

    // Duplicate update_id does not consume a second slot
    const u1Dup = await sdl.consumeStartToken({
      db,
      token: reusable.token,
      userId: 11,
      idempotencyKey: "upd_100",
      now: 2_150,
    });
    assert.equal(u1Dup.ok, false);
    assert.equal(u1Dup.reason, "duplicate_event");

    const u2 = await sdl.consumeStartToken({
      db,
      token: reusable.token,
      userId: 22,
      idempotencyKey: "upd_101",
      now: 2_200,
    });
    assert.equal(u2.ok, true);
    assert.equal(u2.useCount, 2);

    const u3 = await sdl.consumeStartToken({
      db,
      token: reusable.token,
      userId: 33,
      idempotencyKey: "upd_102",
      now: 2_300,
    });
    assert.equal(u3.ok, false);
    assert.equal(u3.reason, "max_uses_reached");

    // Prune consumed tokens while leaving active unexpired `first` token intact
    const pruned = await sdl.pruneExpiredStartTokens({ db, now: 3_000 });
    assert.equal(pruned.deletedCount, 1);
    assert.ok(await sdl.getStartToken({ db, token: first.token, now: 3_000 }));
    assert.equal(await sdl.getStartToken({ db, token: reusable.token, now: 3_000 }), null);
  });
});

// Clean up temporary assembled directory after tests complete
process.on("exit", () => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
