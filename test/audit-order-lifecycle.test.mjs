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
  eq,
  registerSdkDuckModuleHooks,
} from './fixtures/stars-sdk-duck.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');

let activeDuck = null;
registerSdkDuckModuleHooks(() => {
  if (!activeDuck) throw new Error('No active SDK duck context for audit test');
  return activeDuck;
});

const assembledRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gramblocks-audit-orders-'));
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

for (const blockId of ['stars-catalog-orders', 'stars-checkout-bridge', 'stars-settlement-ledger', 'stars-subscriptions']) {
  await copyDirRecursive(path.join(REGISTRY_DIR, blockId, 'files'), assembledRoot);
}

const ordersMod = await import(pathToFileURL(path.join(assembledRoot, 'tgcloud/lib/gramblocks/stars_orders.js')).href);
const checkoutMod = await import(pathToFileURL(path.join(assembledRoot, 'tgcloud/lib/gramblocks/stars_checkout.js')).href);
const loadSchema = (name) => import(pathToFileURL(path.join(assembledRoot, `tgcloud/lib/gramblocks/stars_${name}_schema.js`)).href);
const { gbStarsLedger } = await loadSchema('settlement');
const { gbStarsSubscriptions } = await loadSchema('subscriptions');

function setupHarness(t) {
  const sqliteDb = new DatabaseSync(':memory:');
  const duck = createSqliteDuckDb(sqliteDb);
  duck.ensureTables([ordersMod.gbStarsOrders, gbStarsLedger, gbStarsSubscriptions]);
  const bot = createFakeBotApi();
  let nowSec = 1765000000;
  const now = () => nowSec;
  const catalog = ordersMod.defineStarsCatalog([
    {
      sku: 'pack_pro',
      title: 'Pro Unlock',
      description: 'Lifetime Pro feature unlock',
      amountStars: 250,
      kind: 'one_time',
    },
    {
      sku: 'sub_plus_30d',
      title: 'Plus Monthly',
      description: '30-day recurring Stars membership',
      amountStars: 150,
      kind: 'subscription',
      subscriptionPeriod: 2592000,
    },
  ]);
  activeDuck = { db: duck.db, api: bot.api };
  t.after(() => {
    activeDuck = null;
    sqliteDb.close();
  });
  return { duck, bot, catalog, now };
}

async function waitFor(fn, attempts = 50) {
  for (let i = 0; i < attempts; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

function gateMethod(bot, method) {
  let entered = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const original = bot.api[method].bind(bot.api);
  bot.api[method] = async (params) => {
    entered += 1;
    await gate;
    return original(params);
  };
  return {
    entered: () => entered,
    release: () => release(),
  };
}

function preCheckoutQuery(id, order, userId = 101) {
  return {
    id,
    from: { id: userId },
    currency: 'XTR',
    total_amount: order.expectedAmountStars,
    invoice_payload: order.payload,
  };
}

test('subscription Stars prices are inclusive 1..10000 and are not sent above the cap', async (t) => {
  const { bot, now } = setupHarness(t);

  assert.throws(
    () =>
      ordersMod.defineStarsCatalog([
        {
          sku: 'sub_huge',
          title: 'Huge Sub',
          description: 'Over the Telegram subscription cap',
          amountStars: 10001,
          kind: 'subscription',
        },
      ]),
    /1 to 10000/,
  );

  const capped = ordersMod.defineStarsCatalog([
    {
      sku: 'sub_max',
      title: 'Max Sub',
      description: 'Top of the Telegram subscription range',
      amountStars: 10000,
      kind: 'subscription',
    },
    {
      sku: 'sub_min',
      title: 'Min Sub',
      description: 'Bottom of the Telegram subscription range',
      amountStars: 1,
      kind: 'subscription',
    },
  ]);
  assert.equal(capped.get('sub_max').amountStars, 10000);

  const oneTimeHigh = ordersMod.defineStarsCatalog([
    {
      sku: 'pack_large',
      title: 'Large Pack',
      description: 'One-time pack above the subscription cap',
      amountStars: 10001,
      kind: 'one_time',
    },
  ]);
  assert.equal(oneTimeHigh.get('pack_large').amountStars, 10001);

  const rogue = new Map([
    [
      'sub_rogue',
      {
        sku: 'sub_rogue',
        title: 'Rogue Sub',
        description: 'Bypassed the catalog helper',
        label: 'Rogue Sub',
        amountStars: 10001,
        currency: 'XTR',
        kind: 'subscription',
        subscriptionPeriod: 2592000,
        entitlementId: null,
        units: null,
      },
    ],
  ]);
  await assert.rejects(
    () =>
      ordersMod.createStarsOrderAndInvoice({
        telegramUserId: 101,
        sku: 'sub_rogue',
        catalog: rogue,
        idempotencyKey: 'rogue-sub',
        now,
      }),
    /1 to 10000/,
  );
  assert.equal(bot.calls.filter((call) => call.method === 'createInvoiceLink').length, 0);

  const issued = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'sub_max',
    catalog: capped,
    idempotencyKey: 'sub-max',
    now,
  });
  assert.equal(issued.issuance, 'issued');
  assert.equal(issued.order.expectedAmountStars, 10000);
  assert.equal(bot.calls.at(-1).params.prices[0].amount, 10000);
  assert.equal(bot.calls.at(-1).params.subscription_period, 2592000);
});

test('concurrent same-key creates issue at most one invoice and a retry returns that link', async (t) => {
  const { bot, catalog, now } = setupHarness(t);
  const gate = gateMethod(bot, 'createInvoiceLink');
  const results = [];
  const first = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 101,
      sku: 'pack_pro',
      catalog,
      idempotencyKey: 'race-link',
      now,
    })
    .then((result) => {
      results.push(result);
      return result;
    });
  const second = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 101,
      sku: 'pack_pro',
      catalog,
      idempotencyKey: 'race-link',
      now,
    })
    .then((result) => {
      results.push(result);
      return result;
    });

  await waitFor(() => gate.entered() === 1 && results.length >= 1);
  assert.equal(gate.entered(), 1);
  assert.equal(results[0].issuance, 'in_progress');
  assert.equal(results[0].payable, false);
  assert.equal(results[0].invoiceUrl, null);

  gate.release();
  const settled = await Promise.all([first, second]);
  const issued = settled.find((result) => result.issuance === 'issued');
  const waiting = settled.find((result) => result.issuance === 'in_progress');
  assert.ok(issued?.invoiceUrl);
  assert.equal(waiting.invoiceUrl, null);
  assert.equal(bot.calls.filter((call) => call.method === 'createInvoiceLink').length, 1);

  const retry = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'race-link',
    now,
  });
  assert.equal(retry.issuance, 'issued');
  assert.equal(retry.reused, true);
  assert.equal(retry.payable, true);
  assert.equal(retry.invoiceUrl, issued.invoiceUrl);
  assert.equal(retry.order.orderId, issued.order.orderId);
  assert.equal(gate.entered(), 1);
});

test('concurrent chat sends and a legacy created row share one issuance at the stored price', async (t) => {
  const { duck, bot, catalog, now } = setupHarness(t);

  const chatGate = gateMethod(bot, 'sendInvoice');
  const chatResults = [];
  const chatA = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 202,
      sku: 'pack_pro',
      catalog,
      mode: 'chat',
      idempotencyKey: 'race-chat',
      now,
    })
    .then((result) => {
      chatResults.push(result);
      return result;
    });
  const chatB = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 202,
      sku: 'pack_pro',
      catalog,
      mode: 'chat',
      idempotencyKey: 'race-chat',
      now,
    })
    .then((result) => {
      chatResults.push(result);
      return result;
    });
  await waitFor(() => chatGate.entered() === 1 && chatResults.length >= 1);
  assert.equal(chatResults[0].issuance, 'in_progress');
  chatGate.release();
  await Promise.all([chatA, chatB]);
  assert.equal(bot.calls.filter((call) => call.method === 'sendInvoice').length, 1);
  const chatRetry = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 202,
    sku: 'pack_pro',
    catalog,
    mode: 'chat',
    idempotencyKey: 'race-chat',
    now,
  });
  assert.equal(chatRetry.issuance, 'issued');
  assert.equal(chatRetry.reused, true);
  assert.equal(chatRetry.invoiceUrl, null);
  assert.equal(bot.calls.filter((call) => call.method === 'sendInvoice').length, 1);

  await duck.db
    .insert(ordersMod.gbStarsOrders)
    .values({
      orderId: 'ord_legacy_1',
      telegramUserId: 101,
      sku: 'pack_pro',
      kind: 'one_time',
      currency: 'XTR',
      expectedAmountStars: 80,
      subscriptionPeriod: null,
      status: 'created',
      idempotencyKey: '101:legacy-price',
      payload: 'gb1:ord_legacy_1',
      invoiceUrl: null,
      createdAt: now(),
      updatedAt: now(),
    })
    .run();

  const legacyGate = gateMethod(bot, 'createInvoiceLink');
  const legacyResults = [];
  const legacyA = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 101,
      sku: 'pack_pro',
      catalog,
      idempotencyKey: 'legacy-price',
      now,
    })
    .then((result) => {
      legacyResults.push(result);
      return result;
    });
  const legacyB = ordersMod
    .createStarsOrderAndInvoice({
      telegramUserId: 101,
      sku: 'pack_pro',
      catalog,
      idempotencyKey: 'legacy-price',
      now,
    })
    .then((result) => {
      legacyResults.push(result);
      return result;
    });
  await waitFor(() => legacyGate.entered() === 1 && legacyResults.length >= 1);
  assert.equal(legacyResults[0].issuance, 'in_progress');
  legacyGate.release();
  const legacySettled = await Promise.all([legacyA, legacyB]);
  const legacyIssued = legacySettled.find((result) => result.issuance === 'issued');
  assert.equal(legacyIssued.order.orderId, 'ord_legacy_1');
  assert.equal(legacyIssued.order.expectedAmountStars, 80);
  const linkCalls = bot.calls.filter((call) => call.method === 'createInvoiceLink');
  assert.equal(linkCalls.length, 1);
  assert.equal(linkCalls[0].params.prices[0].amount, 80);
  assert.equal(linkCalls[0].params.payload, 'gb1:ord_legacy_1');
  assert.equal(linkCalls[0].params.currency, 'XTR');

  const legacyRetry = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'legacy-price',
    now,
  });
  assert.equal(legacyRetry.invoiceUrl, legacyIssued.invoiceUrl);
  assert.equal(legacyRetry.reused, true);
  assert.equal(legacyGate.entered(), 1);

  const stored = await ordersMod.getOrderForUser({ orderId: 'ord_legacy_1', telegramUserId: 101 });
  assert.equal(stored.status, 'invoice_issued');
  assert.equal(stored.expectedAmountStars, 80);
});

test('terminal orders are not payable, unknown issuance is not replayed, and a stuck claim stays fail-closed', async (t) => {
  const { duck, bot, catalog, now } = setupHarness(t);
  const issued = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'terminal-1',
    now,
  });
  assert.equal(issued.issuance, 'issued');
  const storedUrl = issued.invoiceUrl;

  await duck.db
    .update(ordersMod.gbStarsOrders)
    .set({ status: 'settled', settledAt: now() })
    .where(eq(ordersMod.gbStarsOrders.orderId, issued.order.orderId))
    .run();

  const replay = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'terminal-1',
    now,
  });
  assert.equal(replay.issuance, 'terminal');
  assert.equal(replay.payable, false);
  assert.equal(replay.invoiceUrl, null);
  assert.equal(replay.order.invoiceUrl, null);
  assert.equal(bot.calls.filter((call) => call.method === 'createInvoiceLink').length, 1);

  const endpoint = await checkoutMod.handleCheckoutEndpoint(
    { sku: 'pack_pro', idempotencyKey: 'terminal-1' },
    { initData: { user: { id: 101 } } },
    { catalog, now },
  );
  assert.equal(endpoint.issuance, 'terminal');
  assert.equal(endpoint.payable, false);
  assert.equal(endpoint.invoiceUrl, null);
  assert.equal(endpoint.settled, false);

  const stillStored = await ordersMod.getOrderForUser({ orderId: issued.order.orderId, telegramUserId: 101 });
  assert.equal(stillStored.invoiceUrl, storedUrl);
  assert.equal(stillStored.status, 'settled');

  duck.setWriteHook((sqlText, params) => {
    if (sqlText.startsWith('UPDATE') && params.includes('invoice_issued')) {
      throw new Error('persist failed');
    }
  });
  const unknown = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 303,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'unknown-1',
    now,
  });
  assert.equal(unknown.issuance, 'unknown');
  assert.equal(unknown.payable, false);
  assert.match(unknown.invoiceUrl, /^https:\/\/t\.me\//);
  duck.setWriteHook(null);

  const unknownRetry = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 303,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'unknown-1',
    now,
  });
  assert.equal(unknownRetry.issuance, 'in_progress');
  assert.equal(unknownRetry.invoiceUrl, null);
  assert.equal(bot.calls.filter((call) => call.method === 'createInvoiceLink').length, 2);

  await duck.db
    .insert(ordersMod.gbStarsOrders)
    .values({
      orderId: 'ord_stuck_1',
      telegramUserId: 404,
      sku: 'pack_pro',
      kind: 'one_time',
      currency: 'XTR',
      expectedAmountStars: 250,
      status: 'created',
      idempotencyKey: '404:stuck-claim',
      payload: 'gb1:ord_stuck_1',
      issuanceClaim: 'clm_stuck',
      createdAt: now(),
      updatedAt: now(),
    })
    .run();
  const beforeStuck = bot.calls.length;
  const stuck = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 404,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'stuck-claim',
    now,
  });
  assert.equal(stuck.issuance, 'in_progress');
  assert.equal(stuck.payable, false);
  assert.equal(bot.calls.length, beforeStuck);
  const stuckRow = await ordersMod.getOrderForUser({ orderId: 'ord_stuck_1', telegramUserId: 404 });
  assert.equal(stuckRow.status, 'created');
  assert.equal(stuckRow.issuanceClaim, 'clm_stuck');
});

test('pre-checkout budget release is exclusive, and a committed approval is not cleared', async (t) => {
  const { duck, bot, catalog, now } = setupHarness(t);
  const issued = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'pre-1',
    now,
  });
  const order = await ordersMod.getOrderForUser({ orderId: issued.order.orderId, telegramUserId: 101 });

  let overBudget = false;
  const budgetStart = 5_000_000;
  duck.setWriteHook((sqlText) => {
    if (sqlText.includes('pre_checkout_claim_token') && sqlText.includes('UPDATE')) {
      overBudget = true;
    }
  });
  const released = await checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_budget', order), {
    catalog,
    now,
    startedAtMs: budgetStart,
    deadlineMs: 8000,
    nowMs: () => (overBudget ? budgetStart + 9000 : budgetStart + 1),
  });
  duck.setWriteHook(null);
  assert.equal(released.ok, false);
  assert.equal(released.answered, true);
  assert.equal(released.reason, 'pre_checkout_deadline_exceeded');
  const restored = await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 101 });
  assert.equal(restored.status, 'invoice_issued');
  assert.equal(restored.preCheckoutQueryId, null);
  assert.equal(restored.preCheckoutClaimToken, null);
  assert.equal(restored.preCheckoutAnswerIntent, null);
  assert.equal(
    bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery' && call.params.ok === true).length,
    0,
  );
  assert.equal(bot.calls.at(-1).method, 'answerPreCheckoutQuery');
  assert.equal(bot.calls.at(-1).params.ok, false);

  const approved = await checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_after_release', restored), {
    catalog,
    now,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.reason, 'approved');

  const second = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'pre-live',
    now,
  });
  const liveOrder = await ordersMod.getOrderForUser({ orderId: second.order.orderId, telegramUserId: 101 });

  let releaseApproval;
  const approvalGate = new Promise((resolve) => {
    releaseApproval = resolve;
  });
  const originalAnswer = bot.api.answerPreCheckoutQuery.bind(bot.api);
  bot.api.answerPreCheckoutQuery = async (params) => {
    if (params.ok === true) await approvalGate;
    return originalAnswer(params);
  };

  const live = checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_live', liveOrder), { catalog, now });
  await waitFor(async () => {
    const row = await ordersMod.getOrderForUser({ orderId: liveOrder.orderId, telegramUserId: 101 });
    return row?.preCheckoutAnswerIntent === 'approve' && row?.preCheckoutQueryId === 'pcq_live';
  });

  const answersBeforeLate = bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery').length;
  const late = await checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_live', liveOrder), {
    catalog,
    now,
    startedAtMs: 0,
    deadlineMs: 8000,
    nowMs: () => 9000,
  });
  assert.equal(late.answered, false);
  assert.match(late.reason, /fail_closed/);
  const held = await ordersMod.getOrderForUser({ orderId: liveOrder.orderId, telegramUserId: 101 });
  assert.equal(held.status, 'pre_checked');
  assert.equal(held.preCheckoutQueryId, 'pcq_live');
  assert.equal(held.preCheckoutAnswerIntent, 'approve');
  assert.equal(bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery').length, answersBeforeLate);

  releaseApproval();
  const liveResult = await live;
  assert.equal(liveResult.ok, true);
  assert.equal(liveResult.reason, 'approved');
  const afterLive = await ordersMod.getOrderForUser({ orderId: liveOrder.orderId, telegramUserId: 101 });
  assert.equal(afterLive.preCheckoutQueryId, 'pcq_live');
  assert.equal(afterLive.status, 'pre_checked');
});

test('a transport failure leaves issuance owned and same-key retries do not call Telegram', async (t) => {
  const { bot, catalog, now } = setupHarness(t);
  bot.setFailure('createInvoiceLink', Object.assign(new Error('Connection was lost'), { code: 'ECONNRESET' }));
  const args = { telegramUserId: 101, sku: 'pack_pro', catalog, now, idempotencyKey: 'unknown-response' };
  assert.equal((await ordersMod.createStarsOrderAndInvoice(args)).issuance, 'unknown');
  assert.equal((await ordersMod.createStarsOrderAndInvoice(args)).issuance, 'in_progress');
  assert.equal(bot.calls.filter(({ method }) => method === 'createInvoiceLink').length, 1);
});

test('two distinct invoice keys cannot both authorize the same subscription', async (t) => {
  const { bot, catalog, now } = setupHarness(t);
  const args = { telegramUserId: 101, sku: 'sub_plus_30d', catalog, now };
  const [left, right] = await Promise.all([
    ordersMod.createStarsOrderAndInvoice({ ...args, idempotencyKey: 'subscription-a' }),
    ordersMod.createStarsOrderAndInvoice({ ...args, idempotencyKey: 'subscription-b' }),
  ]);
  const answers = await Promise.all([
    checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('sub-a', left.order), { catalog, now }),
    checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('sub-b', right.order), { catalog, now }),
  ]);
  assert.equal(answers.filter(({ ok }) => ok).length, 1);
  assert.equal(answers.find(({ ok }) => !ok).reason, 'subscription_checkout_blocked');
  assert.equal(bot.calls.filter(({ method, params }) => method === 'answerPreCheckoutQuery' && params.ok).length, 1);
});

test('distinct pre-checkout queries cannot both approve, and a legacy pre_checked row is not released', async (t) => {
  const { duck, bot, catalog, now } = setupHarness(t);
  const issued = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'pack_pro',
    catalog,
    idempotencyKey: 'pre-race',
    now,
  });
  const order = await ordersMod.getOrderForUser({ orderId: issued.order.orderId, telegramUserId: 101 });

  let releaseApproval;
  const approvalGate = new Promise((resolve) => {
    releaseApproval = resolve;
  });
  const originalAnswer = bot.api.answerPreCheckoutQuery.bind(bot.api);
  bot.api.answerPreCheckoutQuery = async (params) => {
    if (params.ok === true) await approvalGate;
    return originalAnswer(params);
  };

  const results = [];
  const left = checkoutMod
    .handlePreCheckoutQuery(preCheckoutQuery('pcq_left', order), { catalog, now })
    .then((result) => {
      results.push(result);
      return result;
    });
  const right = checkoutMod
    .handlePreCheckoutQuery(preCheckoutQuery('pcq_right', order), { catalog, now })
    .then((result) => {
      results.push(result);
      return result;
    });

  await waitFor(async () => {
    if (results.length < 1) return false;
    const row = await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 101 });
    return row?.status === 'pre_checked' && row?.preCheckoutAnswerIntent === 'approve';
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].reason, 'pre_checkout_query_locked');
  const held = await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 101 });
  assert.equal(held.status, 'pre_checked');
  assert.ok(held.preCheckoutQueryId === 'pcq_left' || held.preCheckoutQueryId === 'pcq_right');

  releaseApproval();
  const pair = await Promise.all([left, right]);
  const winner = pair.find((result) => result.ok === true);
  const loser = pair.find((result) => result.ok === false);
  assert.equal(winner.reason, 'approved');
  assert.equal(loser.reason, 'pre_checkout_query_locked');
  assert.equal(
    bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery' && call.params.ok === true).length,
    1,
  );

  await duck.db
    .update(ordersMod.gbStarsOrders)
    .set({
      status: 'pre_checked',
      preCheckoutQueryId: 'pcq_legacy',
      preCheckoutClaimToken: null,
      preCheckoutAnswerIntent: null,
      updatedAt: now(),
    })
    .where(eq(ordersMod.gbStarsOrders.orderId, order.orderId))
    .run();

  const callsBefore = bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery').length;
  const legacyTimeout = await checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_legacy', order), {
    catalog,
    now,
    startedAtMs: 0,
    deadlineMs: 8000,
    nowMs: () => 9000,
  });
  assert.equal(legacyTimeout.answered, false);
  assert.equal(legacyTimeout.reason, 'pre_checkout_deadline_fail_closed');
  assert.equal(bot.calls.filter((call) => call.method === 'answerPreCheckoutQuery').length, callsBefore);
  const legacyRow = await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 101 });
  assert.equal(legacyRow.status, 'pre_checked');
  assert.equal(legacyRow.preCheckoutQueryId, 'pcq_legacy');
  assert.equal(legacyRow.preCheckoutClaimToken, null);

  const legacyReplay = await checkoutMod.handlePreCheckoutQuery(preCheckoutQuery('pcq_legacy', order), {
    catalog,
    now,
  });
  assert.equal(legacyReplay.ok, true);
  assert.equal(legacyReplay.reason, 'approved');
  const replayed = await ordersMod.getOrderForUser({ orderId: order.orderId, telegramUserId: 101 });
  assert.equal(replayed.preCheckoutQueryId, 'pcq_legacy');
  assert.equal(replayed.preCheckoutAnswerIntent, 'approve');
});
