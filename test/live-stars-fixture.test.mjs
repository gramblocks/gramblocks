import assert from 'node:assert/strict'
import { cp, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { prepareLiveProject } from '../scripts/prepare-live.mjs'
import { createFakeBotApi, createSqliteDuckDb, registerSdkDuckModuleHooks } from './fixtures/stars-sdk-duck.mjs'

test('staged Stars fixture composes checkout, settlement, and operator refund in SQLite', async (t) => {
  const { projectRoot: root } = await prepareLiveProject({ allowlist: [42, 43] })
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(readFile(join(root, 'live-web/stars.html')), { code: 'ENOENT' })
  await assert.rejects(readFile(join(root, 'tgcloud/endpoints/gramblocks_live_stars.js')), { code: 'ENOENT' })
  await assert.rejects(readFile(join(root, 'tgcloud/handlers/message.js')), { code: 'ENOENT' })
  await cp(join(root, 'live/stars/tgcloud'), join(root, 'tgcloud'), { recursive: true })
  await assert.rejects(readFile(join(root, 'tgcloud/endpoints/gramblocks_live_stars_operator.js')), { code: 'ENOENT' })
  await mkdir(join(root, 'tgcloud/endpoints'), { recursive: true })
  await cp(join(root, 'live/stars/cli/gramblocks_live_stars_operator.js'),
    join(root, 'tgcloud/endpoints/gramblocks_live_stars_operator.js'))

  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  const duck = createSqliteDuckDb(sqlite)
  const bot = createFakeBotApi()
  registerSdkDuckModuleHooks(() => ({ db: duck.db, api: bot.api }))
  const load = (file) => import(pathToFileURL(join(root, 'tgcloud', file)).href)
  const names = ['orders', 'settlement', 'entitlements', 'subscriptions', 'refunds', 'usage']
  const layer = await Promise.all(names.map((name) => load(`lib/gramblocks/stars_${name}_schema.js`)))
  duck.ensureTables(layer.flatMap((namespace) => Object.values(namespace)))
  const [endpoint, preCheckout, message, operator] = await Promise.all([
    load('endpoints/gramblocks_live_stars.js'),
    load('handlers/pre_checkout_query.js'),
    load('handlers/message.js'),
    load('endpoints/gramblocks_live_stars_operator.js'),
  ]).then((modules) => modules.map((module) => module.default))

  const ctx = { initData: { user: { id: 42 } } }
  await assert.rejects(endpoint({ action: 'checkout' }, { initData: { user: { id: 99 } } }), /allowlist/)
  await assert.rejects(operator({ action: 'refund', telegramUserId: 42 }, ctx), /CLI only/)
  assert.equal(bot.calls.length, 0)

  const buy = async (sku, chargeId, extra = {}) => {
    const checkout = await endpoint({ action: 'checkout', sku, idempotencyKey: `fixture-${sku.replaceAll('_', '-')}` }, ctx)
    assert.equal(checkout.expectedAmountStars, 1)
    assert.equal(checkout.payable, true)
    const invoice = bot.calls.findLast(({ method }) => method === 'createInvoiceLink').params
    const receipt = {
      currency: invoice.currency,
      total_amount: 1,
      invoice_payload: invoice.payload,
      telegram_payment_charge_id: chargeId,
      ...extra,
    }
    const query = { id: `pc-${sku}`, ...receipt }
    assert.equal((await preCheckout({ ...query, from: { id: 42 } })).ok, true)
    assert.equal((await message({ from: { id: 42 }, successful_payment: receipt })).granted, true)
    await message({ from: { id: 42 }, successful_payment: receipt })
  }

  assert.equal((await endpoint({ action: 'check' }, ctx)).unlock, false)
  await buy('live_unlock', 'test-unlock')
  await buy('live_credits', 'test-credits')
  await buy('live_subscription', 'test-subscription', {
    is_recurring: true,
    is_first_recurring: true,
    subscription_expiration_date: Math.floor(Date.now() / 1000) + 2_592_000,
  })
  assert.deepEqual(await endpoint({ action: 'check' }, ctx),
    { unlock: true, subscribed: true, autoRenew: true, credits: 10 })
  assert.deepEqual(await endpoint({ action: 'check' }, { initData: { user: { id: 43 } } }),
    { unlock: false, subscribed: false, autoRenew: false, credits: 0 })
  await operator({ action: 'cancel', telegramUserId: 42 })
  assert.equal((await endpoint({ action: 'check' }, ctx)).autoRenew, false)
  await operator({ action: 'consume', telegramUserId: 42, requestId: 'fixture-use' })
  const refund = await operator({ action: 'refund', telegramUserId: 42, chargeId: 'test-unlock' })
  assert.equal(refund.status, 'refunded')
  assert.deepEqual(await endpoint({ action: 'check' }, ctx),
    { unlock: false, subscribed: true, autoRenew: false, credits: 9 })
})
