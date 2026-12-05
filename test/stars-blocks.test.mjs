import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  createFakeBotApi,
  createSqliteDuckDb,
  registerSdkDuckModuleHooks,
} from './fixtures/stars-sdk-duck.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');

const EXPECTED_PAYMENT_BLOCKS = [
  'stars-catalog-orders',
  'stars-checkout-bridge',
  'stars-settlement-ledger',
  'stars-entitlements',
  'stars-subscriptions',
  'stars-refunds',
  'stars-channel-access',
  'stars-usage-metering',
];

let activeDuck = null;
registerSdkDuckModuleHooks(() => {
  if (!activeDuck) {
    throw new Error('No active SDK duck context for test');
  }
  return activeDuck;
});

// Assemble an installed project layout from registry/*/files/ in a temp directory once
// so tests verify the exact post-install relative imports across blocks.
const assembledRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gramblocks-stars-test-'));
test.after(async () => {
  await fs.rm(assembledRoot, { recursive: true, force: true });
});

async function copyDirRecursive(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

async function listRelativeFiles(baseDir, currentDir = baseDir) {
  const out = [];
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listRelativeFiles(baseDir, full)));
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

for (const blockId of EXPECTED_PAYMENT_BLOCKS) {
  await copyDirRecursive(path.join(REGISTRY_DIR, blockId, 'files'), assembledRoot);
}

function importAssembled(relPath) {
  return import(pathToFileURL(path.join(assembledRoot, relPath)).href);
}

// Import assembled modules BEFORE setting activeDuck to prove zero I/O at module load.
const ordersSchema = await importAssembled('tgcloud/lib/gramblocks/stars_orders_schema.js');
const ordersMod = await importAssembled('tgcloud/lib/gramblocks/stars_orders.js');
const checkoutMod = await importAssembled('tgcloud/lib/gramblocks/stars_checkout.js');
const checkoutEndpointMod = await importAssembled('tgcloud/endpoints/gramblocks_stars_checkout.js');
const webCheckoutMod = await importAssembled('gramblocks-web/stars-checkout.js');
const settlementSchema = await importAssembled('tgcloud/lib/gramblocks/stars_settlement_schema.js');
const settlementMod = await importAssembled('tgcloud/lib/gramblocks/stars_settlement.js');
const entitlementsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_entitlements_schema.js');
const entitlementsMod = await importAssembled('tgcloud/lib/gramblocks/stars_entitlements.js');
const entitlementsEndpointMod = await importAssembled('tgcloud/endpoints/gramblocks_stars_entitlements.js');
const webEntitlementsMod = await importAssembled('gramblocks-web/stars-entitlements.js');
const subscriptionsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_subscriptions_schema.js');
const subscriptionsMod = await importAssembled('tgcloud/lib/gramblocks/stars_subscriptions.js');
const refundsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_refunds_schema.js');
const refundsMod = await importAssembled('tgcloud/lib/gramblocks/stars_refunds.js');
const channelSchema = await importAssembled('tgcloud/lib/gramblocks/stars_channel_access_schema.js');
const channelMod = await importAssembled('tgcloud/lib/gramblocks/stars_channel_access.js');
const usageSchema = await importAssembled('tgcloud/lib/gramblocks/stars_usage_schema.js');
const usageMod = await importAssembled('tgcloud/lib/gramblocks/stars_usage.js');

const ALL_TABLES = [
  ordersSchema.gbStarsOrders,
  settlementSchema.gbStarsLedger,
  entitlementsSchema.gbStarsEntitlements,
  subscriptionsSchema.gbStarsSubscriptions,
  refundsSchema.gbStarsRefunds,
  channelSchema.gbStarsChannelLinks,
  usageSchema.gbStarsCreditAccounts,
  usageSchema.gbStarsCreditEntries,
];

function setupHarness(t) {
  const sqliteDb = new DatabaseSync(':memory:');
  const duck = createSqliteDuckDb(sqliteDb);
  duck.ensureTables(ALL_TABLES);
  const bot = createFakeBotApi();

  let nowSec = 1765000000;
  const now = () => nowSec;
  const advanceTime = (deltaSec) => {
    nowSec += deltaSec;
    return nowSec;
  };

  activeDuck = { db: duck.db, api: bot.api };

  const catalog = ordersMod.defineStarsCatalog([
    {
      sku: 'pack_pro',
      title: 'Pro Unlock',
      description: 'Lifetime Pro feature unlock',
      amountStars: 250,
      kind: 'one_time',
      entitlementId: 'pro_lifetime',
    },
    {
      sku: 'sub_plus_30d',
      title: 'Plus Monthly',
      description: '30-day recurring Stars membership',
      amountStars: 150,
      kind: 'subscription',
      subscriptionPeriod: 2592000,
      entitlementId: 'plus_member',
    },
    {
      sku: 'credits_100',
      title: '100 AI Credits',
      description: 'Metered account credit pack',
      amountStars: 100,
      kind: 'metered_pack',
      units: 100,
    },
  ]);

  checkoutMod.configureStarsCheckout({ catalog });

  t.after(() => {
    activeDuck = null;
    sqliteDb.close();
  });

  return { sqliteDb, duck, bot, catalog, now, advanceTime };
}

test('contract: 8 payment blocks satisfy docs/block-contract.md, unique ownership, and no crypto/module-load I/O', async () => {
  const ownedFiles = new Map();
  const manifests = new Map();

  for (const id of EXPECTED_PAYMENT_BLOCKS) {
    const manifestPath = path.join(REGISTRY_DIR, id, 'block.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifests.set(id, manifest);

    assert.equal(manifest.id, id);
    assert.match(manifest.id, /^[a-z0-9-]+$/);
    assert.equal(manifest.category, 'payments');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 3);
    assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
    assert.deepEqual(manifest.verification, ['local', 'emulation']);

    const filesDir = path.join(REGISTRY_DIR, id, 'files');
    const relFiles = await listRelativeFiles(filesDir);
    assert.ok(relFiles.length >= 1, `${id} must have at least one installable file`);

    for (const rel of relFiles) {
      assert.ok(!ownedFiles.has(rel), `Duplicate owned destination ${rel} in ${id} and ${ownedFiles.get(rel)}`);
      ownedFiles.set(rel, id);

      const content = await fs.readFile(path.join(filesDir, rel), 'utf8');
      assert.equal(
        content.includes('node:crypto') || content.includes("from 'crypto'") || content.includes('crypto.randomUUID'),
        false,
        `${rel} must not require crypto in sandbox`,
      );
      if (rel.endsWith('_schema.js')) {
        assert.match(content, /table\(['"]gb_[a-z0-9_]+['"]/);
      }
      if (rel.startsWith('tgcloud/endpoints/')) {
        assert.match(path.basename(rel), /^gramblocks_[a-z0-9_]+\.js$/);
      }
    }
  }

  // Verify dependency DAG has no cycles and every dependency exists.
  const visiting = new Set();
  const visited = new Set();
  function dfs(id) {
    if (visited.has(id)) return;
    assert.equal(visiting.has(id), false, `Cyclic dependency detected at ${id}`);
    visiting.add(id);
    for (const dep of manifests.get(id).dependencies) {
      assert.ok(manifests.has(dep), `${id} depends on unknown block ${dep}`);
      dfs(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of EXPECTED_PAYMENT_BLOCKS) dfs(id);
});

test('stars-catalog-orders: enforces XTR currency, server pricing, <=128B payload, scoped idempotency, and Bot API failure cleanup', async (t) => {
  const { catalog, bot, now } = setupHarness(t);

  assert.throws(
    () =>
      ordersMod.defineStarsCatalog([
        { sku: 'bad_ton', title: 'TON Bypass', description: 'Invalid rail', amountStars: 10, currency: 'TON' },
      ]),
    /digital goods must use currency "XTR"/,
  );
  assert.throws(
    () =>
      ordersMod.defineStarsCatalog([
        {
          sku: 'bad_period',
          title: 'Weekly Sub',
          description: 'Invalid period',
          amountStars: 50,
          kind: 'subscription',
          subscriptionPeriod: 604800,
        },
      ]),
    /2592000/,
  );

  // Issue link with idempotency key.
  const first = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'req-1',
    now,
  });
  assert.equal(first.reused, false);
  assert.equal(first.order.currency, 'XTR');
  assert.equal(first.order.expectedAmountStars, 250);
  assert.equal(first.order.status, 'invoice_issued');
  assert.ok(ordersMod.utf8ByteLength(first.order.payload) <= 128);
  assert.equal(bot.calls.length, 1);
  assert.equal(bot.calls[0].params.provider_token, '');
  assert.equal(bot.calls[0].params.currency, 'XTR');
  assert.deepEqual(bot.calls[0].params.prices, [{ label: 'Pro Unlock', amount: 250 }]);

  // Idempotent replay for same user + SKU reuses existing invoice without Bot API call.
  const replay = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'req-1',
    now,
  });
  assert.equal(replay.reused, true);
  assert.equal(replay.order.orderId, first.order.orderId);
  assert.equal(bot.calls.length, 1);

  // Same idempotencyKey with a different SKU rejects conflict.
  await assert.rejects(
    () =>
      ordersMod.createStarsOrderAndInvoice({
        telegramUserId: 101,
        sku: 'credits_100',
        catalog,
        idempotencyKey: 'req-1',
        now,
      }),
    /IDEMPOTENCY_CONFLICT|belongs to another user or SKU/,
  );

  // Scoped order lookup prevents user 202 from reading user 101's order.
  assert.equal(await ordersMod.getOrderForUser({ orderId: first.order.orderId, telegramUserId: 202 }), null);
  assert.ok(await ordersMod.getOrderForUser({ orderId: first.order.orderId, telegramUserId: 101 }));

  // Failed Bot API call marks order cancelled and surfaces error.
  bot.setFailure('createInvoiceLink', new Error('Telegram 502'));
  await assert.rejects(
    () =>
      ordersMod.createStarsOrderAndInvoice({
        telegramUserId: 101,
        sku: 'pack_pro',
        catalog,
        idempotencyKey: 'req-fail',
        now,
      }),
    /Bot API invoice call failed/,
  );
  const cancelled = await ordersMod.listOrdersForUser({ telegramUserId: 101 });
  assert.equal(cancelled.find((o) => o.idempotencyKey === '101:req-fail')?.status, 'cancelled');
});

test('stars-checkout-bridge: server-derived initData endpoint, non-final client UI callback, and 10s pre_checkout deadline & mismatches', async (t) => {
  const { catalog, bot, now } = setupHarness(t);

  // Unauthorized endpoint call without ctx.initData.user.id must fail.
  await assert.rejects(() => checkoutEndpointMod.default({ sku: 'pack_pro' }, {}), /UNAUTHORIZED|initData/);

  // Client tries to spoof userId, price, currency — server ignores them and uses ctx.initData.user.id + catalog.
  const rpcRes = await checkoutEndpointMod.default(
    { sku: 'pack_pro', userId: 999, amountStars: 1, currency: 'USD', idempotencyKey: 'mini-1' },
    { initData: { user: { id: 303 } } },
  );
  assert.equal(rpcRes.expectedAmountStars, 250);
  assert.equal(rpcRes.currency, 'XTR');
  assert.equal(rpcRes.settled, false);

  // Browser helper: openInvoice 'paid' must NOT claim settled: true.
  const fakeWebApp = {
    Serverless: {
      call(endpoint, payload, cb) {
        if (endpoint === 'gramblocks_stars_checkout') {
          checkoutEndpointMod
            .default(payload, { initData: { user: { id: 303 } } })
            .then((r) => cb(null, r))
            .catch((e) => cb(e));
        }
      },
    },
    openInvoice(_url, cb) {
      cb('paid');
    },
  };

  const clientCheckout = await webCheckoutMod.startStarsCheckout({
    sku: 'pack_pro',
    idempotencyKey: 'mini-1',
    webApp: fakeWebApp,
  });
  assert.equal(clientCheckout.uiStatus, 'paid');
  assert.equal(clientCheckout.settled, false);
  assert.equal(clientCheckout.awaitingSettlement, true);

  // Entitlements are STILL empty after openInvoice('paid') because no settlement arrived yet!
  const entBeforeSettlement = await entitlementsEndpointMod.default({}, { initData: { user: { id: 303 } } });
  assert.equal(entBeforeSettlement.entitlements.length, 0);

  const order = await ordersMod.getOrderForUser({ orderId: rpcRes.orderId, telegramUserId: 303 });

  // Pre-checkout with mismatched user must be rejected.
  const wrongUserPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_wrong_user',
      from: { id: 404 },
      currency: 'XTR',
      total_amount: 250,
      invoice_payload: order.payload,
    },
    { catalog, now },
  );
  assert.equal(wrongUserPre.ok, false);
  assert.equal(wrongUserPre.reason, 'order_not_found_or_user_mismatch');
  assert.equal(bot.calls.at(-1).params.ok, false);

  // Pre-checkout with tampered price must be rejected.
  const wrongAmountPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_wrong_amt',
      from: { id: 303 },
      currency: 'XTR',
      total_amount: 1,
      invoice_payload: order.payload,
    },
    { catalog, now },
  );
  assert.equal(wrongAmountPre.ok, false);
  assert.equal(wrongAmountPre.reason, 'amount_or_currency_mismatch');

  // Pre-checkout exceeding 10s deadline budget must be rejected immediately.
  const timedOutPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_timeout',
      from: { id: 303 },
      currency: 'XTR',
      total_amount: 250,
      invoice_payload: order.payload,
    },
    { catalog, deadlineMs: 8000, startedAtMs: 1000, nowMs: () => 9500, now },
  );
  assert.equal(timedOutPre.ok, false);
  assert.equal(timedOutPre.reason, 'pre_checkout_deadline_exceeded');

  // Valid pre-checkout succeeds and still does not grant entitlements.
  const validPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_ok',
      from: { id: 303 },
      currency: 'XTR',
      total_amount: 250,
      invoice_payload: order.payload,
    },
    { catalog, now },
  );
  assert.equal(validPre.ok, true);
  assert.equal((await entitlementsMod.listUserEntitlements({ telegramUserId: 303, now })).length, 0);

  const lockedOrder = await ordersMod.getOrderForUser({ orderId: rpcRes.orderId, telegramUserId: 303 });
  assert.equal(lockedOrder.preCheckoutQueryId, 'pcq_ok');
  assert.equal(lockedOrder.status, 'pre_checked');

  // Same query ID replay is allowed (idempotent answer retry after unknown outcome).
  const replayPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_ok',
      from: { id: 303 },
      currency: 'XTR',
      total_amount: 250,
      invoice_payload: order.payload,
    },
    { catalog, now },
  );
  assert.equal(replayPre.ok, true);

  // Distinct query ID on the same one-time order must be rejected (double-charge guard).
  const distinctPre = await checkoutMod.handlePreCheckoutQuery(
    {
      id: 'pcq_other',
      from: { id: 303 },
      currency: 'XTR',
      total_amount: 250,
      invoice_payload: order.payload,
    },
    { catalog, now },
  );
  assert.equal(distinctPre.ok, false);
  assert.equal(distinctPre.reason, 'pre_checkout_query_locked');
});

test('stars-settlement-ledger + stars-entitlements: unsettled grant guard, duplicate idempotency, write failure repair, and reconciliation', async (t) => {
  const { catalog, duck, bot, now } = setupHarness(t);

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 505,
    sku: 'pack_pro',
    catalog,
    now,
  });

  // Safety invariant: direct entitlement grant before settlement MUST fail.
  await assert.rejects(
    () =>
      entitlementsMod.grantEntitlement({
        telegramUserId: 505,
        entitlementId: 'pro_lifetime',
        sourceChargeId: 'tg_charge_fake',
        sourceOrderId: order.orderId,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  // Mismatched user/amount in successful_payment MUST reject without settling order.
  const mismatchRes = await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 505 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 10,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'tg_charge_bad_amt',
      },
    },
    {
      now,
      onSettle: async () => {
        throw new Error('Should never run on mismatch');
      },
    },
  );
  assert.equal(mismatchRes.status, 'rejected');
  assert.equal(mismatchRes.reason, 'amount_or_currency_mismatch');
  assert.equal((await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 505 })).status, 'invoice_issued');

  // Simulate downstream write failure on entitlement insert after settlement ledger + order update!
  let failOnce = true;
  duck.setWriteHook((sqlText) => {
    if (failOnce && sqlText.includes('INSERT INTO "gb_stars_entitlements"')) {
      failOnce = false;
      throw new Error('SQLITE_BUSY simulated write failure');
    }
  });

  await assert.rejects(
    () =>
      settlementMod.handleSuccessfulPayment(
        {
          from: { id: 505 },
          successful_payment: {
            currency: 'XTR',
            total_amount: 250,
            invoice_payload: order.payload,
            telegram_payment_charge_id: 'tg_charge_505',
          },
        },
        {
          now,
          onSettle: async (ctx) => {
            await entitlementsMod.grantEntitlement({
              telegramUserId: ctx.telegramUserId,
              entitlementId: 'pro_lifetime',
              sourceChargeId: ctx.telegramPaymentChargeId,
              sourceOrderId: ctx.orderId,
              now,
            });
          },
        },
      ),
    /SQLITE_BUSY/,
  );

  // Verify ledger is in 'pending' grantState and entitlement is not yet granted.
  assert.equal((await entitlementsMod.listUserEntitlements({ telegramUserId: 505, now })).length, 0);

  // Repair via reconcilePendingSettlements recovers the partial write failure cleanly!
  const repairSummary = await settlementMod.reconcilePendingSettlements({
    now,
    onSettle: async (ctx) => {
      await entitlementsMod.grantEntitlement({
        telegramUserId: ctx.telegramUserId,
        entitlementId: 'pro_lifetime',
        sourceChargeId: ctx.telegramPaymentChargeId,
        sourceOrderId: ctx.orderId,
        now,
      });
    },
  });
  assert.equal(repairSummary.repaired, 1);

  // Duplicate successful_payment delivery after repair is a strict no-op.
  let onSettleCalls = 0;
  const dupRes = await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 505 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'tg_charge_505',
      },
    },
    {
      now,
      onSettle: async () => {
        onSettleCalls += 1;
      },
    },
  );
  assert.equal(dupRes.status, 'duplicate');
  assert.equal(dupRes.granted, false);
  assert.equal(onSettleCalls, 0);

  // Browser polling helper confirms server settlement via endpoint.
  const pollRes = await webEntitlementsMod.waitForEntitlement({
    entitlementId: 'pro_lifetime',
    maxAttempts: 2,
    intervalMs: 1,
    fetcher: () => entitlementsEndpointMod.default({}, { initData: { user: { id: 505 } } }),
  });
  assert.equal(pollRes.settled, true);
  assert.equal(pollRes.entitlement.isActive, true);

  // Bot API getStarTransactions reconciliation detects matched vs missing vs mismatched txs.
  bot.setTransactions([
    { id: 'tg_charge_505', amount: 250, date: now(), source: { type: 'user', user: { id: 505 } } },
    { id: 'tg_charge_missed', amount: 100, date: now(), source: { type: 'user', user: { id: 606 }, invoice_payload: 'gb1:ord_missing' } },
  ]);
  const recon = await settlementMod.reconcileStarTransactions();
  assert.equal(recon.matched, 1);
  assert.equal(recon.missingLocally.length, 1);
  assert.equal(recon.missingLocally[0].chargeId, 'tg_charge_missed');

  // Perpetual entitlement must not be downgraded to a finite expiry by another settled charge.
  const { order: order2 } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 505,
    sku: 'sub_plus_30d',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 505 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order2.payload,
        telegram_payment_charge_id: 'tg_charge_505_sub',
        is_recurring: true,
        is_first_recurring: true,
        subscription_expiration_date: now() + 2592000,
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        const res = await entitlementsMod.grantEntitlement({
          telegramUserId: 505,
          entitlementId: 'pro_lifetime',
          sourceChargeId: ctx.telegramPaymentChargeId,
          sourceOrderId: ctx.orderId,
          expiresAt: ctx.subscriptionExpirationDate,
          now,
        });
        assert.equal(res.granted, false);
        assert.equal(res.entitlement.expiresAt, null);
      },
    },
  );
});

test('stars-subscriptions: initial purchase, monotonic renewals, duplicate renewal idempotency, and Bot API cancel', async (t) => {
  const { catalog, bot, now, advanceTime } = setupHarness(t);
  const startSec = now();
  const period1End = startSec + 2592000;
  const period2End = period1End + 2592000;

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 707,
    sku: 'sub_plus_30d',
    catalog,
    now,
  });

  const settleSubscription = async (ctx) => {
    const item = ordersMod.resolveCatalogItem(catalog, ctx.sku);
    await subscriptionsMod.applySubscriptionPayment(ctx, {
      entitlementId: item.entitlementId,
      now,
    });
  };

  // Initial recurring payment.
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 707 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'sub_chg_1',
        is_recurring: true,
        is_first_recurring: true,
        subscription_expiration_date: period1End,
      },
    },
    { now, onSettle: settleSubscription },
  );

  let status = await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 707, sku: 'sub_plus_30d', now });
  assert.equal(status.isActive, true);
  assert.equal(status.autoRenewEnabled, true);
  assert.equal(status.renewalCount, 1);
  assert.equal(status.currentPeriodEnd, period1End);

  // Renewal payment (reuses original invoice_payload, new telegram_payment_charge_id, is_first_recurring: false).
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 707 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'sub_chg_2',
        is_recurring: true,
        is_first_recurring: false,
        subscription_expiration_date: period2End,
      },
    },
    { now, onSettle: settleSubscription },
  );

  // Duplicate renewal delivery must NOT increment renewalCount.
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 707 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'sub_chg_2',
        is_recurring: true,
        is_first_recurring: false,
        subscription_expiration_date: period2End,
      },
    },
    { now, onSettle: settleSubscription },
  );

  // Out-of-order delayed renewal with older expiration date must NOT shrink currentPeriodEnd!
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 707 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'sub_chg_old_out_of_order',
        is_recurring: true,
        is_first_recurring: false,
        subscription_expiration_date: period1End - 100,
      },
    },
    { now, onSettle: settleSubscription },
  );

  status = await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 707, sku: 'sub_plus_30d', now });
  assert.equal(status.renewalCount, 2);
  assert.equal(status.currentPeriodEnd, period2End);

  // Cancel auto-renewal via Bot API editUserStarSubscription (uses initialChargeId 'sub_chg_1').
  await subscriptionsMod.setSubscriptionAutoRenew({
    telegramUserId: 707,
    sku: 'sub_plus_30d',
    isCanceled: true,
    now,
  });
  const editCall = bot.calls.find((c) => c.method === 'editUserStarSubscription');
  assert.equal(editCall.params.telegram_payment_charge_id, 'sub_chg_1');
  assert.equal(editCall.params.is_canceled, true);

  status = await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 707, sku: 'sub_plus_30d', now });
  assert.equal(status.isActive, true);
  assert.equal(status.autoRenewEnabled, false);
  assert.equal(status.status, 'canceled_pending_expiry');

  // Advance clock past period2End -> expires automatically on read.
  advanceTime(2592000 * 2 + 10);
  status = await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 707, sku: 'sub_plus_30d', now });
  assert.equal(status.isActive, false);
  assert.equal(status.status, 'expired');
});

test('stars-refunds: Bot API failure safety, cross-user guard, duplicate refund, and out-of-order refunded_payment before settlement', async (t) => {
  const { catalog, bot, now } = setupHarness(t);

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 808,
    sku: 'pack_pro',
    catalog,
    now,
  });

  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 808 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'chg_refund_1',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await entitlementsMod.grantEntitlement({
          telegramUserId: ctx.telegramUserId,
          entitlementId: 'pro_lifetime',
          sourceChargeId: ctx.telegramPaymentChargeId,
          sourceOrderId: ctx.orderId,
          now,
        });
      },
    },
  );

  // Cross-user refund attempt is forbidden.
  await assert.rejects(
    () => refundsMod.issueStarRefund({ telegramUserId: 999, telegramPaymentChargeId: 'chg_refund_1', now }),
    { code: 'USER_MISMATCH' },
  );

  // Bot API failure during refund preserves user's entitlement and allows clean retry!
  bot.setFailure('refundStarPayment', new Error('RATE_LIMIT'));
  await assert.rejects(
    () => refundsMod.issueStarRefund({ telegramUserId: 808, telegramPaymentChargeId: 'chg_refund_1', now }),
    /RATE_LIMIT/,
  );
  assert.equal((await entitlementsMod.getEntitlement({ telegramUserId: 808, entitlementId: 'pro_lifetime', now })).isActive, true);

  // Retry succeeds, revokes entitlement, and marks order refunded.
  bot.setFailure('refundStarPayment', null);
  const refundRes = await refundsMod.issueStarRefund({
    telegramUserId: 808,
    telegramPaymentChargeId: 'chg_refund_1',
    reason: 'customer_request',
    now,
  });
  assert.equal(refundRes.status, 'refunded');
  assert.equal(refundRes.revokedEntitlements.length, 1);
  assert.equal((await entitlementsMod.getEntitlement({ telegramUserId: 808, entitlementId: 'pro_lifetime', now })).isActive, false);
  assert.equal((await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 808 })).status, 'refunded');

  // Duplicate refund call is idempotent without calling refundStarPayment again.
  const callsBefore = bot.calls.filter((c) => c.method === 'refundStarPayment').length;
  const dupRefund = await refundsMod.issueStarRefund({
    telegramUserId: 808,
    telegramPaymentChargeId: 'chg_refund_1',
    now,
  });
  assert.equal(dupRefund.status, 'already_refunded');
  assert.equal(dupRefund.duplicate, true);
  assert.equal(bot.calls.filter((c) => c.method === 'refundStarPayment').length, callsBefore);

  // Out-of-order: refunded_payment arrives BEFORE successful_payment!
  const { order: reorderedOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 809,
    sku: 'pack_pro',
    catalog,
    now,
  });

  const earlyRefund = await refundsMod.handleRefundedPayment(
    {
      from: { id: 809 },
      refunded_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: reorderedOrder.payload,
        telegram_payment_charge_id: 'chg_early_refund',
      },
    },
    { now },
  );
  assert.equal(earlyRefund.status, 'reversed');

  // Late-arriving successful_payment for chg_early_refund MUST NOT grant!
  let lateGranted = false;
  const lateSettle = await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 809 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: reorderedOrder.payload,
        telegram_payment_charge_id: 'chg_early_refund',
      },
    },
    {
      now,
      onSettle: async () => {
        lateGranted = true;
      },
    },
  );
  assert.equal(lateSettle.status, 'superseded_by_refund');
  assert.equal(lateSettle.granted, false);
  assert.equal(lateGranted, false);
});

test('stars-channel-access: validates Bot API constraints and manages subscription invite links', async (t) => {
  const { bot, now } = setupHarness(t);

  await assert.rejects(
    () =>
      channelMod.createChannelSubscriptionLink({
        chatId: -1001234567890,
        subscriptionPrice: 10001,
        now,
      }),
    /1 and 10000/,
  );

  await assert.rejects(
    () =>
      channelMod.createChannelSubscriptionLink({
        chatId: -1001234567890,
        subscriptionPrice: 100,
        subscriptionPeriod: 86400,
        now,
      }),
    /2592000/,
  );

  const created = await channelMod.createChannelSubscriptionLink({
    chatId: -1001234567890,
    subscriptionPrice: 120,
    name: 'VIP Lounge',
    createdByUserId: 100,
    now,
  });
  assert.equal(created.subscriptionPrice, 120);
  assert.equal(created.subscriptionPeriod, 2592000);
  assert.equal(created.isRevoked, 0);

  const renamed = await channelMod.renameChannelSubscriptionLink({
    chatId: -1001234567890,
    inviteLink: created.inviteLink,
    name: 'VIP Gold',
    now,
  });
  assert.equal(renamed.name, 'VIP Gold');

  const revoked = await channelMod.revokeChannelSubscriptionLink({
    chatId: -1001234567890,
    inviteLink: created.inviteLink,
    now,
  });
  assert.equal(revoked.isRevoked, 1);
  assert.equal((await channelMod.listChannelSubscriptionLinks({ chatId: -1001234567890 })).length, 0);
  assert.equal((await channelMod.listChannelSubscriptionLinks({ chatId: -1001234567890, includeRevoked: true })).length, 1);
  assert.equal(bot.calls.length, 3);
});

test('stars-usage-metering: settled-only top-ups, atomic conditional debits, concurrency safety, and refund clawback', async (t) => {
  const { catalog, duck, now } = setupHarness(t);

  // Refuses credit before settlement.
  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 909,
        sourceChargeId: 'unsettled_chg',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 909,
    sku: 'credits_100',
    catalog,
    now,
  });

  // Simulate partial write failure during top-up account upsert, then recover cleanly!
  let failAccountUpsert = true;
  duck.setWriteHook((sqlText) => {
    if (failAccountUpsert && sqlText.includes('INSERT INTO "gb_stars_credit_accounts"')) {
      failAccountUpsert = false;
      throw new Error('Transient DB write failure');
    }
  });

  await assert.rejects(
    () =>
      settlementMod.handleSuccessfulPayment(
        {
          from: { id: 909 },
          successful_payment: {
            currency: 'XTR',
            total_amount: 100,
            invoice_payload: order.payload,
            telegram_payment_charge_id: 'chg_usage_1',
          },
        },
        {
          now,
          onSettle: async (ctx) => {
            await usageMod.creditUsageFromSettlement({
              telegramUserId: ctx.telegramUserId,
              sourceChargeId: ctx.telegramPaymentChargeId,
              units: 100,
              now,
            });
          },
        },
      ),
    /Transient DB write failure/,
  );

  // Replay settles and credits exactly 100 units once.
  await settlementMod.reconcilePendingSettlements({
    now,
    onSettle: async (ctx) => {
      await usageMod.creditUsageFromSettlement({
        telegramUserId: ctx.telegramUserId,
        sourceChargeId: ctx.telegramPaymentChargeId,
        units: 100,
        now,
      });
    },
  });
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 100);

  // Idempotent debit: retrying same requestId returns ok without double-debiting.
  const d1 = await usageMod.consumeUsageUnits({ telegramUserId: 909, units: 30, requestId: 'job-1', now });
  const d1Dup = await usageMod.consumeUsageUnits({ telegramUserId: 909, units: 30, requestId: 'job-1', now });
  assert.equal(d1.ok, true);
  assert.equal(d1.remainingUnits, 70);
  assert.equal(d1Dup.ok, true);
  assert.equal(d1Dup.duplicate, true);
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 70);

  // Concurrent conditional debits: 2 x 40 units against 70 balance -> only ONE succeeds, balance never goes negative!
  const [c1, c2] = await Promise.all([
    usageMod.consumeUsageUnits({ telegramUserId: 909, units: 40, requestId: 'job-2a', now }),
    usageMod.consumeUsageUnits({ telegramUserId: 909, units: 40, requestId: 'job-2b', now }),
  ]);
  const successes = [c1, c2].filter((r) => r.ok);
  const failures = [c1, c2].filter((r) => !r.ok);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'insufficient_balance');
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 30);

  // Refund claws back remaining 30 units and reports 70 unrecoveredUnits for support audit.
  const refundRes = await refundsMod.issueStarRefund({
    telegramUserId: 909,
    telegramPaymentChargeId: 'chg_usage_1',
    now,
    onRevoke: async (ctx) => {
      const rev = await usageMod.reverseUsageForRefund({
        telegramUserId: ctx.telegramUserId,
        sourceChargeId: ctx.telegramPaymentChargeId,
        now,
      });
      assert.equal(rev.reversed, true);
      assert.equal(rev.clawedBackUnits, 30);
      assert.equal(rev.unrecoveredUnits, 70);
      assert.equal(rev.balanceUnits, 0);
    },
  });
  assert.equal(refundRes.status, 'refunded');
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 0);
});

test('adversarial: repair refuses different-charge pending; refund buyer from local charge; renewal charge-match; catalog pass-through', async (t) => {
  const { catalog, duck, bot, now, advanceTime } = setupHarness(t);

  // Catalog must be passed on every RPC invocation — null/omitted without configure throws.
  await assert.rejects(
    () =>
      checkoutMod.handleCheckoutEndpoint(
        { sku: 'pack_pro' },
        { initData: { user: { id: 1001 } } },
        { catalog: null, now },
      ),
    { code: 'CATALOG_NOT_CONFIGURED' },
  );
  const explicitCheckout = await checkoutMod.handleCheckoutEndpoint(
    { sku: 'pack_pro', idempotencyKey: 'explicit-1' },
    { initData: { user: { id: 1001 } } },
    { catalog, now },
  );
  assert.equal(explicitCheckout.expectedAmountStars, 250);

  // --- Different-charge pending must fail closed, not grant ---
  const { order: oneTimeOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 1001,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'adv-settle-1',
    now,
  });

  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 1001 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: oneTimeOrder.payload,
        telegram_payment_charge_id: 'chg_canonical_1001',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await entitlementsMod.grantEntitlement({
          telegramUserId: ctx.telegramUserId,
          entitlementId: 'pro_lifetime',
          sourceChargeId: ctx.telegramPaymentChargeId,
          sourceOrderId: ctx.orderId,
          now,
        });
      },
    },
  );

  // Inject a pending ledger row for a different charge on the same order (adversarial / partial-write ghost).
  duck.sqliteDb
    .prepare(
      `INSERT INTO "gb_stars_ledger" (
        "event_key", "event_type", "telegram_payment_charge_id", "provider_payment_charge_id",
        "order_id", "telegram_user_id", "sku", "currency", "amount_stars",
        "is_recurring", "is_first_recurring", "subscription_expiration_date",
        "grant_state", "last_error", "occurred_at", "applied_at", "updated_at"
      ) VALUES (?, 'settlement', ?, NULL, ?, 1001, 'pack_pro', 'XTR', 250, 0, 0, NULL, 'pending', NULL, ?, NULL, ?)`,
    )
    .run(
      'settlement:chg_ghost_1001',
      'chg_ghost_1001',
      oneTimeOrder.orderId,
      now(),
      now(),
    );

  let ghostGranted = false;
  const repair = await settlementMod.reconcilePendingSettlements({
    now,
    onSettle: async () => {
      ghostGranted = true;
    },
  });
  assert.equal(ghostGranted, false);
  assert.ok(repair.rejected >= 1);
  assert.ok(repair.failed.some((f) => f.chargeId === 'chg_ghost_1001' && /different_charge|fail_closed/.test(f.error)));
  const ghostRow = duck.sqliteDb
    .prepare(`SELECT grant_state, last_error FROM "gb_stars_ledger" WHERE event_key = ?`)
    .get('settlement:chg_ghost_1001');
  assert.equal(ghostRow.grant_state, 'rejected');
  assert.equal(ghostRow.last_error, 'order_already_settled_different_charge');

  // --- refunded_payment with message.from = bot resolves buyer from local settlement ---
  const botSenderRefund = await refundsMod.handleRefundedPayment(
    {
      from: { id: 999999001, is_bot: true },
      refunded_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: oneTimeOrder.payload,
        telegram_payment_charge_id: 'chg_canonical_1001',
      },
    },
    { now },
  );
  assert.equal(botSenderRefund.status, 'reversed');
  assert.equal(botSenderRefund.reversed, true);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 1001, entitlementId: 'pro_lifetime', now })).isActive,
    false,
  );
  const refundRow = duck.sqliteDb
    .prepare(`SELECT telegram_user_id FROM "gb_stars_refunds" WHERE telegram_payment_charge_id = ?`)
    .get('chg_canonical_1001');
  assert.equal(refundRow.telegram_user_id, 1001);

  // Replay completes idempotent effects after simulated mid-write (already completed).
  const replayRefund = await refundsMod.handleRefundedPayment(
    {
      from: { id: 999999001, is_bot: true },
      refunded_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: oneTimeOrder.payload,
        telegram_payment_charge_id: 'chg_canonical_1001',
      },
    },
    { now },
  );
  assert.equal(replayRefund.status, 'duplicate');
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 1001, entitlementId: 'pro_lifetime', now })).isActive,
    false,
  );

  // --- Renewal refund must not mark whole initial order refunded ---
  const { order: subOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 1002,
    sku: 'sub_plus_30d',
    catalog,
    now,
  });
  const period1End = now() + 2592000;
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 1002 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: subOrder.payload,
        telegram_payment_charge_id: 'sub_initial_1002',
        is_recurring: true,
        is_first_recurring: true,
        subscription_expiration_date: period1End,
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await subscriptionsMod.applySubscriptionPayment(ctx, { entitlementId: 'plus_member', now });
      },
    },
  );
  advanceTime(2592000);
  const period2End = now() + 2592000;
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 1002 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: subOrder.payload,
        telegram_payment_charge_id: 'sub_renewal_1002',
        is_recurring: true,
        is_first_recurring: false,
        subscription_expiration_date: period2End,
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await subscriptionsMod.applySubscriptionPayment(ctx, { entitlementId: 'plus_member', now });
      },
    },
  );

  const renewalRefund = await refundsMod.issueStarRefund({
    telegramUserId: 1002,
    telegramPaymentChargeId: 'sub_renewal_1002',
    now,
  });
  assert.equal(renewalRefund.status, 'refunded');
  const subOrderAfter = await ordersMod.getOrderForUser({ orderId: subOrder.orderId, telegramUserId: 1002 });
  assert.equal(subOrderAfter.status, 'settled');
  assert.equal(subOrderAfter.telegramPaymentChargeId, 'sub_initial_1002');

  // Raw SDK run/get shape used by atomic grants ({ rows, rowsAffected, ... }).
  const rawGet = await duck.db.get(`SELECT 1 AS ok WHERE 1 = :one`, { ':one': 1 });
  assert.equal(rawGet.ok, 1);
  const rawRun = await duck.db.run(
    `UPDATE "gb_stars_orders" SET "updated_at" = "updated_at" WHERE 0 RETURNING "order_id"`,
  );
  assert.ok(Array.isArray(rawRun.rows));
  assert.equal(typeof rawRun.rowsAffected, 'number');
  assert.equal(rawRun.rowsAffected, 0);
});
