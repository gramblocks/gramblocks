import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { createFakeBotApi, createSqliteDuckDb, registerSdkDuckModuleHooks } from './fixtures/stars-sdk-duck.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');

let activeContext = null;
registerSdkDuckModuleHooks(() => {
  if (!activeContext) throw new Error('No active Stars refund policy context');
  return activeContext;
});

const assembledRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gramblocks-stars-refund-policy-'));
test.after(async () => {
  await fs.rm(assembledRoot, { recursive: true, force: true });
});

async function copyDirRecursive(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) await copyDirRecursive(srcPath, dstPath);
    else if (entry.isFile()) await fs.copyFile(srcPath, dstPath);
  }
}

for (const blockId of [
  'stars-catalog-orders',
  'stars-settlement-ledger',
  'stars-entitlements',
  'stars-subscriptions',
  'stars-refunds',
  'stars-usage-metering',
]) {
  await copyDirRecursive(path.join(REGISTRY_DIR, blockId, 'files'), assembledRoot);
}

const importAssembled = (relPath) => import(pathToFileURL(path.join(assembledRoot, relPath)).href);

const ordersSchema = await importAssembled('tgcloud/lib/gramblocks/stars_orders_schema.js');
const ordersMod = await importAssembled('tgcloud/lib/gramblocks/stars_orders.js');
const settlementSchema = await importAssembled('tgcloud/lib/gramblocks/stars_settlement_schema.js');
const settlementMod = await importAssembled('tgcloud/lib/gramblocks/stars_settlement.js');
const entitlementsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_entitlements_schema.js');
const entitlementsMod = await importAssembled('tgcloud/lib/gramblocks/stars_entitlements.js');
const subscriptionsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_subscriptions_schema.js');
const subscriptionsMod = await importAssembled('tgcloud/lib/gramblocks/stars_subscriptions.js');
const refundsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_refunds_schema.js');
const refundsMod = await importAssembled('tgcloud/lib/gramblocks/stars_refunds.js');
const usageSchema = await importAssembled('tgcloud/lib/gramblocks/stars_usage_schema.js');
const usageMod = await importAssembled('tgcloud/lib/gramblocks/stars_usage.js');

const TABLES = [
  ordersSchema.gbStarsOrders,
  settlementSchema.gbStarsLedger,
  entitlementsSchema.gbStarsEntitlements,
  subscriptionsSchema.gbStarsSubscriptions,
  refundsSchema.gbStarsRefunds,
  usageSchema.gbStarsCreditEntries,
];

function setup(t) {
  const sqliteDb = new DatabaseSync(':memory:');
  const harness = createSqliteDuckDb(sqliteDb);
  harness.ensureTables(TABLES);
  const bot = createFakeBotApi();
  let nowSec = 1765000000;
  const now = () => nowSec;
  const advanceTime = (deltaSec) => {
    nowSec += deltaSec;
    return nowSec;
  };
  activeContext = { db: harness.db, api: bot.api };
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
  t.after(() => {
    activeContext = null;
    sqliteDb.close();
  });
  return { sqliteDb, harness, bot, catalog, now, advanceTime };
}

function refundCalls(bot) {
  return bot.calls.filter((call) => call.method === 'refundStarPayment');
}

async function paySubscription(userId, order, chargeId, expiration, first, now) {
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: userId },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: order.payload,
        telegram_payment_charge_id: chargeId,
        is_recurring: true,
        is_first_recurring: first,
        subscription_expiration_date: expiration,
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await subscriptionsMod.applySubscriptionPayment(ctx, { entitlementId: 'plus_member', now });
      },
    },
  );
}

test('initial refund after renewal revokes current access; old renewal refund does not', async (t) => {
  const { sqliteDb, bot, catalog, now } = setup(t);

  const { order: renewed } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4101,
    sku: 'sub_plus_30d',
    catalog,
    now,
  });
  const period1 = now() + 2592000;
  const period2 = period1 + 2592000;
  await paySubscription(4101, renewed, 'init_4101', period1, true, now);
  await paySubscription(4101, renewed, 'renew_4101', period2, false, now);

  const beforeRead = await entitlementsMod.getEntitlement({
    telegramUserId: 4101,
    entitlementId: 'plus_member',
    now,
  });
  assert.equal(beforeRead.rootChargeId, 'init_4101');
  assert.equal(beforeRead.sourceChargeId, 'renew_4101');
  assert.equal(beforeRead.isActive, true);

  // A pre-upgrade entitlement has no root column value after an additive migration.
  sqliteDb.prepare('UPDATE gb_stars_entitlements SET root_charge_id = NULL WHERE telegram_user_id = 4101').run();

  sqliteDb
    .prepare(
      `INSERT INTO gb_stars_ledger (
        event_key, event_type, telegram_payment_charge_id, provider_payment_charge_id,
        order_id, telegram_user_id, sku, currency, amount_stars,
        is_recurring, is_first_recurring, subscription_expiration_date,
        grant_state, last_error, occurred_at, applied_at, updated_at
      ) VALUES (?, 'refund', ?, NULL, ?, 4101, 'sub_plus_30d', 'XTR', 150, 1, 1, NULL, 'applied', NULL, ?, ?, ?)`,
    )
    .run(`refund:init_4101`, 'init_4101', renewed.orderId, now(), now(), now());

  const rawEntitlement = sqliteDb
    .prepare(`SELECT status, source_charge_id, root_charge_id FROM gb_stars_entitlements WHERE telegram_user_id = 4101`)
    .get();
  const rawSubscription = sqliteDb
    .prepare(`SELECT status, latest_charge_id FROM gb_stars_subscriptions WHERE telegram_user_id = 4101`)
    .get();
  assert.equal(rawEntitlement.status, 'active');
  assert.equal(rawEntitlement.source_charge_id, 'renew_4101');
  assert.equal(rawSubscription.status, 'active');

  const closed = await entitlementsMod.getEntitlement({
    telegramUserId: 4101,
    entitlementId: 'plus_member',
    now,
  });
  assert.equal(closed.isActive, false);
  assert.equal(closed.status, 'revoked');
  assert.equal(closed.revokeReason, 'initial_charge_refunded');
  const listed = await entitlementsMod.listUserEntitlements({ telegramUserId: 4101, now });
  assert.equal(listed[0].isActive, false);
  const endpoint = await entitlementsMod.handleEntitlementsEndpoint(
    {},
    { initData: { user: { id: 4101 } } },
    { now },
  );
  assert.equal(endpoint.entitlements[0].isActive, false);
  const closedSub = await subscriptionsMod.getSubscriptionStatus({
    telegramUserId: 4101,
    sku: 'sub_plus_30d',
    now,
  });
  assert.equal(closedSub.isActive, false);
  assert.equal(closedSub.status, 'revoked');
  assert.equal(closedSub.autoRenewEnabled, false);

  const callsBefore = refundCalls(bot).length;
  const completed = await refundsMod.issueStarRefund({
    telegramUserId: 4101,
    telegramPaymentChargeId: 'init_4101',
    now,
  });
  assert.equal(completed.status, 'already_refunded');
  assert.equal(refundCalls(bot).length, callsBefore);
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_entitlements WHERE telegram_user_id = 4101`).get().status,
    'revoked',
  );
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_subscriptions WHERE telegram_user_id = 4101`).get().status,
    'revoked',
  );
  assert.equal(
    (await ordersMod.getOrderForUser({ orderId: renewed.orderId, telegramUserId: 4101 })).status,
    'refunded',
  );

  const blockedRenewal = await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 4101 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: renewed.payload,
        telegram_payment_charge_id: 'renew_after_refund_4101',
        is_recurring: true,
        is_first_recurring: false,
        subscription_expiration_date: period2 + 2592000,
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await subscriptionsMod.applySubscriptionPayment(ctx, { entitlementId: 'plus_member', now });
      },
    },
  );
  assert.equal(blockedRenewal.status, 'superseded_by_refund');
  assert.equal(blockedRenewal.granted, false);
  const stillClosed = await subscriptionsMod.getSubscriptionStatus({
    telegramUserId: 4101,
    sku: 'sub_plus_30d',
    now,
  });
  assert.equal(stillClosed.isActive, false);
  assert.equal(stillClosed.currentPeriodEnd, period2);

  const { order: chain } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4102,
    sku: 'sub_plus_30d',
    catalog,
    now,
  });
  const p1 = now() + 2592000;
  const p2 = p1 + 2592000;
  const p3 = p2 + 2592000;
  await paySubscription(4102, chain, 'init_4102', p1, true, now);
  await paySubscription(4102, chain, 'old_4102', p2, false, now);
  await paySubscription(4102, chain, 'current_4102', p3, false, now);
  assert.equal(
    (await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 4102, sku: 'sub_plus_30d', now })).renewalCount,
    3,
  );

  const oldRefund = await refundsMod.issueStarRefund({
    telegramUserId: 4102,
    telegramPaymentChargeId: 'old_4102',
    now,
  });
  assert.equal(oldRefund.status, 'refunded');
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4102, entitlementId: 'plus_member', now })).isActive,
    true,
  );
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4102, entitlementId: 'plus_member', now })).sourceChargeId,
    'current_4102',
  );
  const afterOld = await subscriptionsMod.getSubscriptionStatus({
    telegramUserId: 4102,
    sku: 'sub_plus_30d',
    now,
  });
  assert.equal(afterOld.isActive, true);
  assert.equal(afterOld.currentPeriodEnd, p3);
  assert.equal(afterOld.renewalCount, 3);
  assert.equal(
    (await ordersMod.getOrderForUser({ orderId: chain.orderId, telegramUserId: 4102 })).status,
    'settled',
  );

  const currentRefund = await refundsMod.issueStarRefund({
    telegramUserId: 4102,
    telegramPaymentChargeId: 'current_4102',
    now,
  });
  assert.equal(currentRefund.status, 'refunded');
  assert.equal(currentRefund.revokedEntitlements.length, 1);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4102, entitlementId: 'plus_member', now })).isActive,
    false,
  );
  assert.equal(
    (await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 4102, sku: 'sub_plus_30d', now })).isActive,
    false,
  );
  assert.equal(
    (await ordersMod.getOrderForUser({ orderId: chain.orderId, telegramUserId: 4102 })).status,
    'settled',
  );
  await assert.rejects(
    () => paySubscription(4102, chain, 'renew_after_current_4102', p3 + 2592000, false, now),
    { code: 'REFUNDED_CHARGE_CANNOT_GRANT' },
  );
  assert.equal(
    (await subscriptionsMod.getSubscriptionStatus({ telegramUserId: 4102, sku: 'sub_plus_30d', now })).currentPeriodEnd,
    p3,
  );

  const { order: credits } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4103,
    sku: 'credits_100',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 4103 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: credits.payload,
        telegram_payment_charge_id: 'credits_4103',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await usageMod.creditUsageFromSettlement({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          units: 40,
          now,
        });
      },
    },
  );
  const usageRefund = await refundsMod.issueStarRefund({
    telegramUserId: 4103,
    telegramPaymentChargeId: 'credits_4103',
    now,
  });
  assert.equal(usageRefund.status, 'refunded');
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 4103 })).balanceUnits, 0);
});

test('a refunded subscription can be replaced by a new initial charge', async (t) => {
  const { catalog, now } = setup(t);
  const telegramUserId = 4110;
  const options = { telegramUserId, sku: 'sub_plus_30d', catalog, now };
  const old = await ordersMod.createStarsOrderAndInvoice(options);
  await paySubscription(telegramUserId, old.order, 'old_charge', now() + 2592000, true, now);
  await refundsMod.issueStarRefund({ telegramUserId, telegramPaymentChargeId: 'old_charge', now });
  const next = await ordersMod.createStarsOrderAndInvoice(options);
  await paySubscription(telegramUserId, next.order, 'next_charge', now() + 2592000, true, now);
  const ent = await entitlementsMod.getEntitlement({ telegramUserId, entitlementId: 'plus_member', now });
  assert.equal(ent.isActive, true);
  assert.equal(ent.rootChargeId, 'next_charge');
  await refundsMod.issueStarRefund({ telegramUserId, telegramPaymentChargeId: 'old_charge', now });
  assert.equal((await entitlementsMod.getEntitlement({ telegramUserId, entitlementId: 'plus_member', now })).isActive, true);
});

test('ambiguous refund is not repeated; recovery uses a verified event or one bounded official window', async (t) => {
  const { sqliteDb, harness, bot, catalog, now } = setup(t);

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4201,
    sku: 'pack_pro',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 4201 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'crash_4201',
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

  let crashLedger = true;
  harness.setWriteHook((sqlText) => {
    if (crashLedger && sqlText.includes('INSERT INTO "gb_stars_ledger"')) {
      crashLedger = false;
      throw new Error('process lost after refundStarPayment');
    }
  });
  await assert.rejects(
    () =>
      refundsMod.issueStarRefund({
        telegramUserId: 4201,
        telegramPaymentChargeId: 'crash_4201',
        now,
      }),
    /process lost after refundStarPayment/,
  );
  harness.setWriteHook(null);

  assert.equal(refundCalls(bot).length, 1);
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_refunds WHERE telegram_payment_charge_id = 'crash_4201'`).get().status,
    'requested',
  );
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4201, entitlementId: 'pro_lifetime', now })).isActive,
    true,
  );

  const replay = await refundsMod.issueStarRefund({
    telegramUserId: 4201,
    telegramPaymentChargeId: 'crash_4201',
    now,
  });
  assert.equal(replay.status, 'in_progress');
  assert.equal(refundCalls(bot).length, 1);

  await assert.rejects(
    () =>
      refundsMod.recoverAmbiguousStarRefund({
        telegramUserId: 4201,
        telegramPaymentChargeId: 'crash_4201',
        limit: 0,
        now,
      }),
    { code: 'INVALID_LIMIT' },
  );
  assert.equal(bot.calls.filter((call) => call.method === 'getStarTransactions').length, 0);

  bot.setTransactions([
    { id: 'crash_4201', amount: 250, date: now(), source: { type: 'user', user: { id: 4201 } } },
  ]);
  const paymentOnly = await refundsMod.recoverAmbiguousStarRefund({
    telegramUserId: 4201,
    telegramPaymentChargeId: 'crash_4201',
    now,
  });
  assert.equal(paymentOnly.status, 'unconfirmed');
  assert.equal(paymentOnly.reason, 'not_in_window');
  assert.equal(refundCalls(bot).length, 1);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4201, entitlementId: 'pro_lifetime', now })).isActive,
    true,
  );

  bot.setTransactions([
    { id: 'crash_4201', amount: 250, date: now(), receiver: { type: 'user', user: { id: 999 } } },
  ]);
  await assert.rejects(
    () =>
      refundsMod.recoverAmbiguousStarRefund({
        telegramUserId: 4201,
        telegramPaymentChargeId: 'crash_4201',
        now,
      }),
    { code: 'USER_MISMATCH' },
  );

  bot.setTransactions([
    { id: 'crash_4201', amount: 1, date: now(), receiver: { type: 'user', user: { id: 4201 } } },
  ]);
  const wrongAmount = await refundsMod.recoverAmbiguousStarRefund({
    telegramUserId: 4201,
    telegramPaymentChargeId: 'crash_4201',
    now,
  });
  assert.equal(wrongAmount.status, 'unconfirmed');
  assert.equal(wrongAmount.reason, 'amount_mismatch');

  bot.setTransactions([
    { id: 'other_tx', amount: 250, date: now(), receiver: { type: 'user', user: { id: 4201 } } },
    { id: 'crash_4201', amount: 250, date: now(), receiver: { type: 'user', user: { id: 4201 } } },
  ]);
  const outside = await refundsMod.recoverAmbiguousStarRefund({
    telegramUserId: 4201,
    telegramPaymentChargeId: 'crash_4201',
    offset: 0,
    limit: 1,
    now,
  });
  assert.equal(outside.status, 'unconfirmed');
  const windowCalls = bot.calls.filter((call) => call.method === 'getStarTransactions');
  assert.equal(windowCalls[windowCalls.length - 1].params.limit, 1);
  assert.equal(windowCalls[windowCalls.length - 1].params.offset, 0);
  assert.equal(refundCalls(bot).length, 1);

  const recovered = await refundsMod.recoverAmbiguousStarRefund({
    telegramUserId: 4201,
    telegramPaymentChargeId: 'crash_4201',
    offset: 1,
    limit: 1,
    now,
  });
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.revokedEntitlements.length, 1);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4201, entitlementId: 'pro_lifetime', now })).isActive,
    false,
  );
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_refunds WHERE telegram_payment_charge_id = 'crash_4201'`).get().status,
    'completed',
  );
  assert.equal(refundCalls(bot).length, 1);

  const { order: timed } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4202,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'timed-4202',
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 4202 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: timed.payload,
        telegram_payment_charge_id: 'timeout_4202',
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
  const timeoutErr = new Error('socket timeout');
  timeoutErr.code = 'ETIMEDOUT';
  bot.setFailure('refundStarPayment', timeoutErr);
  await assert.rejects(
    () =>
      refundsMod.issueStarRefund({
        telegramUserId: 4202,
        telegramPaymentChargeId: 'timeout_4202',
        now,
      }),
    { code: 'REFUND_AMBIGUOUS' },
  );
  const timeoutCalls = refundCalls(bot).length;
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_refunds WHERE telegram_payment_charge_id = 'timeout_4202'`).get()
      .status,
    'ambiguous',
  );
  const timeoutReplay = await refundsMod.issueStarRefund({
    telegramUserId: 4202,
    telegramPaymentChargeId: 'timeout_4202',
    now,
  });
  assert.equal(timeoutReplay.status, 'in_progress');
  assert.equal(refundCalls(bot).length, timeoutCalls);

  bot.setFailure('refundStarPayment', null);
  bot.setTransactions([
    { id: 'timeout_4202', amount: 250, date: now(), receiver: { type: 'user', user: { id: 4202 } } },
  ]);
  const timeoutRecovered = await refundsMod.recoverAmbiguousStarRefund({
    telegramUserId: 4202,
    telegramPaymentChargeId: 'timeout_4202',
    now,
  });
  assert.equal(timeoutRecovered.status, 'recovered');
  assert.equal(refundCalls(bot).length, timeoutCalls);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4202, entitlementId: 'pro_lifetime', now })).isActive,
    false,
  );

  const { order: eventOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 4203,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'event-4203',
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 4203 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: eventOrder.payload,
        telegram_payment_charge_id: 'event_4203',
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
  let crashEvent = true;
  harness.setWriteHook((sqlText) => {
    if (crashEvent && sqlText.includes('INSERT INTO "gb_stars_ledger"')) {
      crashEvent = false;
      throw new Error('process lost after refundStarPayment');
    }
  });
  await assert.rejects(
    () =>
      refundsMod.issueStarRefund({
        telegramUserId: 4203,
        telegramPaymentChargeId: 'event_4203',
        now,
      }),
    /process lost after refundStarPayment/,
  );
  harness.setWriteHook(null);
  const eventCalls = refundCalls(bot).length;
  const verified = await refundsMod.handleRefundedPayment(
    {
      from: { id: 999001, is_bot: true },
      refunded_payment: {
        currency: 'XTR',
        total_amount: 250,
        invoice_payload: eventOrder.payload,
        telegram_payment_charge_id: 'event_4203',
      },
    },
    { now },
  );
  assert.equal(verified.status, 'reversed');
  assert.equal(verified.reversed, true);
  assert.equal(
    (await entitlementsMod.getEntitlement({ telegramUserId: 4203, entitlementId: 'pro_lifetime', now })).isActive,
    false,
  );
  assert.equal(
    sqliteDb.prepare(`SELECT status FROM gb_stars_refunds WHERE telegram_payment_charge_id = 'event_4203'`).get().status,
    'completed',
  );
  assert.equal(refundCalls(bot).length, eventCalls);
});
