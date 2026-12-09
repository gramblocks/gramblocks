import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, after, test } from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { run } from '../lib/cli/index.js'
import { buildRegistry } from '../scripts/build-registry.mjs'
import { applyDeclaredSchema, createSdkStyleDb, installBlockSchemas } from './helpers/data-sqlite.mjs'

let project
before(async () => {
  project = await mkdtemp(join(tmpdir(), 'gramblocks-phase2-'))
  await mkdir(join(project, 'tgcloud'))
  await writeFile(join(project, 'tgcloud.jsonc'), '{}\n')
  await writeFile(join(project, 'package.json'), '{"type":"module"}\n')
})
after(async () => { if (project) await rm(project, { recursive: true, force: true }) })

let registry
async function block(id) {
  registry ??= await buildRegistry(fileURLToPath(new URL('../registry', import.meta.url)))
  const quiet = { write() {} }
  const result = await run({ argv: ['add', id], cwd: project, registry, stdout: quiet, stderr: quiet, exit: false })
  assert.equal(result.exitCode, 0, JSON.stringify(result.result))
  const location = id.startsWith('mini-app-') ? 'gramblocks-web' : 'tgcloud/lib/gramblocks'
  return import(pathToFileURL(join(project, location, `${id}.js`)))
}

async function database(...blocks) {
  const db = createSdkStyleDb()
  await installBlockSchemas(db, ...blocks)
  return db
}

function bot(responses = {}) {
  const calls = []
  const apiInjected = async (method, params) => {
    calls.push([method, params])
    if (Object.hasOwn(responses, method)) return responses[method](params)
    if (method === 'getChatMember') return { status: 'creator' }
    return true
  }
  return { calls, apiInjected }
}

test('ephemeral-message-gc retains a due batch after Telegram failure', async () => {
  const { scheduleMessageDeletion, drainMessageDeletions } = await block('ephemeral-message-gc')
  const db = await database('ephemeral-message-gc')
  for (const [messageId, dueAt] of [[1, 3], [2, 20]]) {
    await scheduleMessageDeletion({ db, chatId: -1, messageId, dueAt })
  }
  const options = { db, chatId: -1, now: 10 }
  await assert.rejects(drainMessageDeletions({ ...options, apiInjected: async () => false }))
  const { apiInjected, calls } = bot()
  assert.equal(await drainMessageDeletions({ ...options, apiInjected }), 1)
  assert.equal(await drainMessageDeletions({ ...options, apiInjected }), 0)
  assert.deepEqual(calls, [['deleteMessages', { chat_id: -1, message_ids: [1] }]])
})

test('bot-profile-copy writes only changed localized fields', async () => {
  const { syncBotProfileCopy } = await block('bot-profile-copy')
  let description = 'Old'
  const { apiInjected, calls } = bot({
    getMyName: () => ({ name: 'Same' }),
    getMyDescription: () => ({ description }),
    setMyDescription: (params) => { description = params.description; return true },
  })
  const options = { apiInjected, languageCode: 'en', name: 'Same', description: 'New' }
  assert.deepEqual(await syncBotProfileCopy(options), ['description'])
  assert.deepEqual(await syncBotProfileCopy(options), [])
  assert.deepEqual(calls.filter(([method]) => method.startsWith('set')), [
    ['setMyDescription', { description: 'New', language_code: 'en' }],
  ])
})

test('copy-policy checks rights and applies the configured policy', async () => {
  const { relayStaffMessage } = await block('copy-policy')
  const { apiInjected, calls } = bot({ copyMessage: () => ({ message_id: 9 }) })
  const options = { apiInjected, actorId: 2, message: { chat: { id: -1 }, message_id: 3 }, destinationChatId: -2 }
  assert.equal((await relayStaffMessage({ ...options, forward: true })).outcome, 'denied')
  assert.equal((await relayStaffMessage({ ...options, policy: { protectContent: true } })).messageId, 9)
  assert.deepEqual(calls[1], ['copyMessage', { from_chat_id: -1, chat_id: -2, message_id: 3, protect_content: true }])
  await assert.rejects(relayStaffMessage({ ...options, apiInjected: async () => ({ status: 'member' }) }))
})

function callback(data, userId = 2, chatId = -1) {
  return { id: 'test', data, from: { id: userId }, message: { chat: { id: chatId } } }
}

test('cohort-attendance-checkin binds the chat and records one attendance before expiry', async () => {
  const { openCheckin, checkinButton, registerCheckinRoute } = await block('cohort-attendance-checkin')
  const { createCallbackRouter } = await block('callback-router')
  const db = await database('cohort-attendance-checkin')
  const { apiInjected } = bot()
  const router = createCallbackRouter({ apiInjected })
  let now = 10
  registerCheckinRoute(router, { db, now: () => now })
  const session = await openCheckin({ db, sessionId: 's', chatId: -1, now, expiresAt: 20 })
  const data = checkinButton(session.token).callback_data
  assert.equal((await router.handle(callback(data, 2, -2))).reason, 'chat_mismatch')
  const results = await Promise.all([router.handle(callback(data)), router.handle(callback(data))])
  assert.equal(results.filter(result => result.result.recorded).length, 1)
  now = 20
  assert.equal((await router.handle(callback(data, 3))).result.recorded, false)
})

test('ai-tool-approval-gate denies a non-admin and keeps uncertain execution claimed', async () => {
  const { proposeToolCall, toolApprovalButton, registerToolApprovalRoute } = await block('ai-tool-approval-gate')
  const { createCallbackRouter } = await block('callback-router')
  const db = await database('ai-tool-approval-gate')
  const { apiInjected } = bot({ getChatMember: ({ user_id }) => ({ status: user_id === 2 ? 'creator' : 'member' }) })
  const router = createCallbackRouter({ apiInjected })
  let calls = 0
  registerToolApprovalRoute(router, {
    db, apiInjected, now: () => 10,
    tools: { export_report: (input) => { calls++; assert.deepEqual(input, { report: 3 }); throw new Error('side effect uncertain') } },
  })
  const id = await proposeToolCall({ db, chatId: -1, tool: 'export_report', input: { report: 3 }, now: 10, expiresAt: 20 })
  const data = toolApprovalButton(id).callback_data
  await router.handle(callback(data, 3)).catch(() => {})
  assert.equal(calls, 0)
  await Promise.allSettled([router.handle(callback(data)), router.handle(callback(data))])
  assert.equal(calls, 1)
  assert.equal((await db.get('SELECT status FROM gb_tool_proposals')).status, 'claimed')
})

test('fsm-transition-engine guards changes and rejects stale versions after expiry', async () => {
  const { startFsm, transitionFsm, readFsm } = await block('fsm-transition-engine')
  const db = await database('optimistic-session')
  const machine = { id: 'form', initial: 'new', ttlMs: 10, transitions: {
    new: { accept: { to: 'done', guard: (data, payload) => payload === 'ok' } },
  } }
  const options = { db, machine, userId: 2 }
  const started = await startFsm({ ...options, now: 1 })
  assert.equal((await transitionFsm({ ...options, now: 2, event: 'accept' })).outcome, 'denied')
  assert.equal((await transitionFsm({ ...options, now: 2, event: 'accept', payload: 'ok' })).state.name, 'done')
  assert.equal(await readFsm({ ...options, now: 11 }), null)
  const restarted = await startFsm({ ...options, now: 12 })
  assert.notEqual(restarted.version, started.version)
  assert.equal((await transitionFsm({ ...options, now: 13, event: 'accept', expectedVersion: started.version })).outcome, 'conflict')
})

test('ai-conversation-memory evicts old turns and fences summary updates', async () => {
  const { appendConversationTurn: append, setConversationSummary: summarize, readConversationMemory } = await block('ai-conversation-memory')
  const db = await database('optimistic-session')
  const options = { db, memoryId: 'topic', userId: 2, content: 'Hello', role: 'user', windowSize: 1 }
  const first = await append({ ...options, id: '1' })
  const second = await append({ ...options, id: '2' })
  assert.deepEqual(second.evicted.map(row => row.id), ['1'])
  assert.equal((await append({ ...options, id: '2' })).outcome, 'duplicate')
  assert.equal((await summarize({ ...options, summary: 'old', expectedVersion: first.version })).outcome, 'conflict')
  await summarize({ ...options, summary: 'latest', expectedVersion: second.version })
  assert.equal((await readConversationMemory(options)).state.summary, 'latest')
})

test('bot-metrics-rollup counts concurrent observations and prunes only earlier buckets', async () => {
  const { recordMetric, listMetricMinutes, pruneMetricMinutes } = await block('bot-metrics-rollup')
  const db = await database('bot-metrics-rollup')
  const options = { db, name: 'reply.latency' }
  await Promise.all([1, 2].map(value => recordMetric({ ...options, value, now: 500 })))
  await recordMetric({ ...options, value: 5, now: 60_001 })
  assert.deepEqual((await listMetricMinutes({ ...options, since: 400 })).map(row => row.total), [3, 5])
  assert.equal(await pruneMetricMinutes({ db, before: 60_002 }), 1)
  assert.equal((await listMetricMinutes({ ...options, since: 0 }))[0].count, 1)
})

test('button-style preserves the action and requires a readable label', async () => {
  const { styleButton, plainButton } = await block('button-style')
  const button = { text: 'Approve', callback_data: 'a' }
  const styled = styleButton(button, { style: 'success', iconCustomEmojiId: '123' })
  assert.deepEqual(plainButton(styled), button)
  assert.equal(styled.style, 'success')
  assert.throws(() => styleButton({ text: ' ' }, { style: 'danger' }))
})

test('job-barrier-dag rejects a cycle and releases only after children complete', async () => {
  const { enqueueHeldJob, registerJobChildren, releaseReadyJob } = await block('job-barrier-dag')
  const { enqueueOutbox, claimOutbox, completeOutbox } = await block('outbox-lease')
  const db = await database('outbox-lease', 'job-barrier-dag')
  const { id: parent } = await enqueueHeldJob({ db, topic: 'parent' })
  const { id: child } = await enqueueHeldJob({ db, topic: 'child' })
  const { id: leaf } = await enqueueOutbox({ db, topic: 'leaf', now: 1 })
  assert.equal(await registerJobChildren({ db, jobId: parent, childIds: [child] }), true)
  assert.equal(await registerJobChildren({ db, jobId: child, childIds: [parent] }), false)
  assert.equal(await registerJobChildren({ db, jobId: child, childIds: [leaf] }), true)
  assert.equal(await releaseReadyJob({ db, jobId: parent, now: 2 }), false)
  for (const [id, release] of [[leaf, child], [child, parent]]) {
    const claim = await claimOutbox({ db, owner: 'worker', leaseMs: 10, now: 2 })
    assert.equal(claim.id, id)
    await completeOutbox({ db, id, owner: 'worker', fence: claim.fence })
    assert.equal(await releaseReadyJob({ db, jobId: release, now: 2 }), true)
  }
})

test('hmac-signed-token consumes exactly once and binds the subject', async () => {
  const { createSignedTokenCodec } = await block('hmac-signed-token')
  const db = await database('hmac-signed-token')
  const { webcrypto } = await import('node:crypto')
  const codec = createSignedTokenCodec({ subtle: webcrypto.subtle, key: new Uint8Array(32).fill(7), purpose: 'handoff' })
  const token = await codec.issue({ db, subject: 2, now: 1, expiresAt: 10 })
  assert.equal(await codec.redeem({ db, token, subject: 3, now: 2 }), false)
  assert.equal(await codec.redeem({ db, token, subject: 2, now: 10 }), false)
  const results = await Promise.all([1, 2].map(() => codec.redeem({ db, token, subject: 2, now: 2 })))
  assert.equal(results.filter(Boolean).length, 1)
})

test('inventory-sku-reservations prevents overselling and returns expired capacity', async () => {
  const { setSkuCapacity, holdSku, resolveSkuHold } = await block('inventory-sku-reservations')
  const db = await database('inventory-sku-reservations')
  const options = { db, sku: 'shirt' }
  await setSkuCapacity({ ...options, capacity: 1 })
  const results = await Promise.all(['a', 'b'].map(orderId => holdSku({ ...options, orderId, quantity: 1, now: 1, expiresAt: 10 })))
  assert.equal(results.filter(result => result.outcome === 'held').length, 1)
  assert.equal((await holdSku({ ...options, orderId: 'c', quantity: 1, now: 10, expiresAt: 20 })).outcome, 'held')
  assert.equal(await resolveSkuHold({ ...options, orderId: 'c', commit: true, now: 11 }), true)
  assert.equal((await holdSku({ ...options, orderId: 'd', quantity: 1, now: 21, expiresAt: 30 })).outcome, 'unavailable')
})

test('chat-boost-perks ignores a replayed add after removal', async () => {
  const { recordBoostChange, countActiveBoosts } = await block('chat-boost-perks')
  const db = await database('chat-boost-perks')
  const chat = { id: -1 }
  const source = { source: 'premium', user: { id: 2 } }
  const added = { chat, boost: { boost_id: 'b', add_date: 10, expiration_date: 50, source } }
  const removed = { chat, boost_id: 'b', remove_date: 10, source }
  const options = { db, chatId: -1, userId: 2, now: 20 }
  await recordBoostChange({ db, added })
  assert.equal(await countActiveBoosts(options), 1)
  await recordBoostChange({ db, removed })
  assert.equal(await recordBoostChange({ db, added }), false)
  assert.equal(await countActiveBoosts(options), 0)
})

test('invite-link-tracker attributes a known link once to the new member', async () => {
  const { createInviteCampaign, recordInviteJoin } = await block('invite-link-tracker')
  const db = await database('invite-link-tracker')
  const { apiInjected, calls } = bot({ createChatInviteLink: () => ({ invite_link: 'https://t.me/+test' }) })
  const options = { db, apiInjected, actorId: 1, chatId: -1, campaignId: 'spring', name: 'Spring' }
  const link = await createInviteCampaign(options)
  assert.equal(await createInviteCampaign(options), link)
  assert.equal(calls.filter(([method]) => method === 'createChatInviteLink').length, 1)
  const event = { chat: { id: -1 }, date: 5, old_chat_member: { status: 'left' },
    new_chat_member: { status: 'member', user: { id: 2 } }, invite_link: { invite_link: link } }
  assert.equal(await recordInviteJoin({ db, event }), 'spring')
  assert.equal(await recordInviteJoin({ db, event }), false)
})

test('channel-discussion-guard posts one header for the configured automatic forward', async () => {
  const { maybePostDiscussionHeader } = await block('channel-discussion-guard')
  const db = await database('channel-discussion-guard')
  const { apiInjected, calls } = bot({ sendMessage: () => ({ message_id: 9 }) })
  const message = { chat: { id: -1 }, sender_chat: { id: -2 }, message_id: 3, is_automatic_forward: true }
  const options = { db, apiInjected, message, discussionChatId: -1, channelId: -2, botUserId: 1, text: 'Discuss here' }
  assert.equal(await maybePostDiscussionHeader({ ...options, channelId: -3 }), null)
  const results = await Promise.all([maybePostDiscussionHeader(options), maybePostDiscussionHeader(options)])
  assert.deepEqual(results, [9, null])
  assert.equal(calls.filter(([method]) => method === 'sendMessage').length, 1)
})

test('force-reply-prompt matches the prompt and consumes only one reply', async () => {
  const { rememberForceReply, takeForceReply } = await block('force-reply-prompt')
  const db = await database('optimistic-session')
  await rememberForceReply({ db, chatId: -1, userId: 2, messageId: 5, now: 1, expiresAt: 10 })
  const message = { chat: { id: -1 }, from: { id: 2 }, text: 'yes', reply_to_message: { message_id: 5 } }
  assert.equal(await takeForceReply({ db, message: { ...message, from: { id: 3 } }, now: 2 }), null)
  const replies = await Promise.all([1, 2].map(() => takeForceReply({ db, message, now: 2 })))
  assert.equal(replies.filter(reply => reply === 'yes').length, 1)
})

test('anti-raid-window preserves the prior permissions and respects an intervening change', async () => {
  const { recordRaidJoin, setRaidLock, restoreRaidLock } = await block('anti-raid-window')
  const db = await database('anti-raid-window', 'operation-journal')
  const observation = { db, chatId: -1, userId: 2, eventId: 1, eventAt: 1000, now: 1001, windowMs: 1000 }
  assert.equal(await recordRaidJoin(observation), 1)
  assert.equal(await recordRaidJoin({ ...observation, userId: 3 }), 2)
  assert.equal(await recordRaidJoin(observation), 2)
  let permissions = { can_send_messages: true, can_send_photos: true }
  const { apiInjected } = bot({
    getChat: () => ({ permissions }),
    setChatPermissions: (input) => { permissions = input.permissions; return true },
  })
  const options = { db, apiInjected, chatId: -1, actorId: 1 }
  assert.equal(await setRaidLock({ ...options, permissions: { can_send_messages: false } }), true)
  permissions.can_send_photos = false
  assert.equal(await restoreRaidLock(options), false)
  permissions.can_send_photos = true
  assert.equal(await restoreRaidLock(options), true)
  assert.equal(permissions.can_send_messages, true)
})

test('job-coalesce-queue replaces pending work and leaves a leased payload intact', async () => {
  const { coalesceJob } = await block('job-coalesce-queue')
  const { claimOutbox } = await block('outbox-lease')
  const db = await database('outbox-lease')
  const options = { db, key: 'sync:1', now: 1 }
  const first = await coalesceJob({ ...options, payload: 'one' })
  assert.deepEqual(await coalesceJob({ ...options, payload: 'two' }), { outcome: 'replaced', id: first.id })
  const claim = await claimOutbox({ db, owner: 'worker', now: 1, leaseMs: 10 })
  assert.equal(claim.payload, 'two')
  assert.notEqual((await coalesceJob({ ...options, payload: 'three' })).id, claim.id)
})

test('group-flood-guard deletes a burst and exempts administrators', async () => {
  const { guardGroupFlood } = await block('group-flood-guard')
  const db = await database('group-flood-guard')
  let status = 'member'
  const { apiInjected, calls } = bot({ getChatMember: ({ user_id }) => ({ status: user_id === 1 ? 'creator' : status }) })
  const options = { db, apiInjected, botUserId: 1, limit: 1, windowMs: 3000, now: 2500, enabled: true }
  const msg = { chat: { id: -1, type: 'supergroup' }, from: { id: 2 }, date: 2 }
  assert.equal((await guardGroupFlood({ ...options, message: { ...msg, message_id: 1 } })).deleted, 0)
  assert.equal((await guardGroupFlood({ ...options, message: { ...msg, message_id: 2 } })).deleted, 2)
  assert.equal((await guardGroupFlood({ ...options, message: { ...msg, message_id: 2 } })).deleted, 0)
  status = 'administrator'
  assert.equal((await guardGroupFlood({ ...options, message: { ...msg, message_id: 3 } })).deleted, 0)
  assert.equal(calls.filter(([method]) => method === 'deleteMessages').length, 1)
})

test('dice-outcome returns the original Telegram roll for a replay', async () => {
  const { recordDiceOutcome } = await block('dice-outcome')
  const db = await database('dice-outcome')
  const message = { chat: { id: -1 }, message_id: 1, dice: { emoji: '🎲', value: 4 } }
  assert.equal((await recordDiceOutcome({ db, message })).created, true)
  assert.deepEqual(await recordDiceOutcome({ db, message: { ...message, dice: { emoji: '🎲', value: 6 } } }),
    { emoji: '🎲', value: 4, created: false })
})

test('purge-range preserves the cursor after a partial batch failure', async () => {
  const { purgeMessageRange } = await block('purge-range')
  const { apiInjected, calls } = bot({ deleteMessages: ({ message_ids }) => message_ids[0] < 101 })
  assert.deepEqual(await purgeMessageRange({ apiInjected, actorId: 1, chatId: -1, firstId: 1, lastId: 125 }),
    { submitted: 100, nextId: 101 })
  assert.equal(calls[1][1].message_ids.length, 100)
  await assert.rejects(purgeMessageRange({ apiInjected, actorId: 1, chatId: -1, firstId: 1, lastId: 501 }))
})

test('mini-app-launch-guard distinguishes a browser from a supported client', async () => {
  const { inspectMiniAppLaunch } = await block('mini-app-launch-guard')
  assert.equal(inspectMiniAppLaunch({ platform: 'unknown', initData: '' }).mode, 'browser')
  const launch = inspectMiniAppLaunch({ platform: 'android', version: '8.0', isVersionAtLeast: () => true }, { deviceMemory: 2 })
  assert.deepEqual(launch, { mode: 'telegram', platform: 'android', version: '8.0', performance: 'constrained' })
})

test('mod-hygiene recognizes selected service messages and exempts allowed sender chats', async () => {
  const { classifyHygieneMessage, enforceHygiene } = await block('mod-hygiene')
  const { apiInjected } = bot()
  const chat = { id: -1, type: 'supergroup' }
  const policy = { restrictSenderChats: true, allowedSenderChatIds: [-2], serviceFields: ['new_chat_members'] }
  assert.equal(classifyHygieneMessage({ chat, sender_chat: { id: -2 } }, policy), null)
  const decision = await enforceHygiene({ apiInjected, botUserId: 1, policy, enabled: true,
    message: { chat, message_id: 2, new_chat_members: [{ id: 3 }] } })
  assert.deepEqual(decision, { reason: 'new_chat_members', deleted: true })
})

test('mini-app-dialog-prompts validates native choices and handles browser fallback', async () => {
  const { createDialogPrompts } = await block('mini-app-dialog-prompts')
  const dialogs = createDialogPrompts({ showPopup: (params, done) => done(params.buttons[0].id) })
  const popup = { message: 'Continue?', buttons: [{ id: 'yes', type: 'ok' }] }
  assert.equal(await dialogs.popup(popup), 'yes')
  await assert.rejects(dialogs.popup({ ...popup, buttons: Array(4).fill({ type: 'ok' }) }))
  assert.equal(await createDialogPrompts(null, { confirm: () => false }).confirm('Continue?'), false)
})

function events() {
  const handlers = new Map()
  return {
    onEvent: (name, fn) => handlers.set(name, fn),
    offEvent: (name, fn) => { if (handlers.get(name) === fn) handlers.delete(name) },
    emit: (name, ...args) => handlers.get(name)?.(...args),
    handlers,
  }
}

test('mini-app-motion-sensors stops observation on Telegram deactivation', async () => {
  const { watchMotionSensor } = await block('mini-app-motion-sensors')
  let stops = 0
  const telegram = { ...events(), Gyroscope: { x: 1, y: 2, z: 3, start: (_, done) => done(true), stop: () => { stops++ } } }
  const samples = []
  const sensor = watchMotionSensor(telegram, 'gyroscope', value => samples.push(value))
  assert.equal(await sensor.started, true)
  telegram.emit('gyroscopeChanged')
  telegram.emit('deactivated')
  telegram.emit('gyroscopeChanged')
  assert.deepEqual(samples, [{ x: 1, y: 2, z: 3 }])
  assert.equal(stops, 1)
  assert.equal(telegram.handlers.size, 0)
})

test('mini-app-haptics honors the mute switch and supports only valid patterns', async () => {
  const { createHaptics } = await block('mini-app-haptics')
  const played = []
  let muted = true
  const haptics = createHaptics({ HapticFeedback: { impactOccurred: kind => played.push(kind) } }, { muted: () => muted })
  assert.equal(haptics.impact(), false)
  muted = false
  assert.equal(haptics.impact('heavy'), true)
  assert.equal(haptics.impact('invalid'), false)
  assert.deepEqual(played, ['heavy'])
})

test('pii-log-sanitizer redacts common Telegram and contact values', async () => {
  const { sanitizeLogLine } = await block('pii-log-sanitizer')
  const line = 'user=a@b.example phone=+1 (212) 555-0123 token=bot123456:abcdefghijklmnop_QRSTUV initData="user=Jane Doe&hash=xxx" app12:abcdefghijk'
  const output = sanitizeLogLine(line)
  for (const leaked of ['a@b', '0123', 'abcdefgh', 'Jane']) assert.equal(output.includes(leaked), false)
  assert.equal(sanitizeLogLine('hash=first&auth_date=123&user=Jane'), '[redacted-init-data]')
  assert.equal(sanitizeLogLine('status=ok msg=12'), 'status=ok msg=12')
})

function button() {
  const callbacks = new Set()
  return { callbacks, active: true, hidden: false, setParams() {}, show() { this.hidden = false },
    disable() { this.active = false }, enable() { this.active = true }, hide() { this.hidden = true },
    onClick(fn) { callbacks.add(fn) }, offClick(fn) { callbacks.delete(fn) },
    click() { return [...callbacks][0]?.() },
  }
}

test('mini-app-action-bars locks a second click and removes route handlers', async () => {
  const { bindActionBars } = await block('mini-app-action-bars')
  const main = button()
  const secondary = button()
  let finish
  let dispatched = 0
  const actions = bindActionBars({ MainButton: main, SecondaryButton: secondary }, {
    main: { text: 'Run', run: () => new Promise(resolve => { finish = resolve }) },
    secondary: { text: 'Other', run: () => { dispatched++ } },
  })
  const pending = main.click()
  assert.equal(secondary.active, false)
  await secondary.click()
  assert.equal(dispatched, 0)
  actions.dispose()
  finish()
  await pending
  assert.equal(main.callbacks.size, 0)
  assert.equal(secondary.hidden, true)
})

test('location-share requires the expected private user and valid coordinates', async () => {
  const { requestLocationKeyboard, readSharedLocation } = await block('location-share')
  assert.throws(() => requestLocationKeyboard({ chatType: 'group' }))
  assert.equal(requestLocationKeyboard({ chatType: 'private' }).keyboard[0][0].request_location, true)
  const message = { chat: { type: 'private', id: 2 }, from: { id: 2 }, location: { latitude: 40, longitude: -73 } }
  assert.deepEqual(readSharedLocation({ message, userId: 2 }), { latitude: 40, longitude: -73 })
  assert.equal(readSharedLocation({ message, userId: 3 }), null)
})

test('order-fulfillment-tracker advances an applied charge and refuses a recorded refund', async () => {
  const { openFulfillment, advanceFulfillment } = await block('order-fulfillment-tracker')
  const db = await database('order-fulfillment-tracker')
  const hooks = registerHooks({ resolve(name, ctx, next) {
    return name === 'sdk/db' ? { shortCircuit: true, url: new URL('./helpers/sdk-db-mock.mjs', import.meta.url).href } : next(name, ctx)
  } })
  try {
    const { gbStarsLedger } = await import('../registry/stars-settlement-ledger/files/tgcloud/lib/gramblocks/stars_settlement_schema.js')
    applyDeclaredSchema(db, gbStarsLedger)
  } finally { hooks.deregister() }
  const { apiInjected } = bot()
  const options = { db, apiInjected, actorId: 1, chargeId: 'charge', staffChatId: -1 }
  assert.equal(await openFulfillment(options), null)
  const addLedger = (event, state) => db.run(
    "INSERT INTO gb_stars_ledger (event_key, event_type, telegram_payment_charge_id, order_id, telegram_user_id, currency, amount_stars, grant_state, occurred_at, updated_at) VALUES (:event, :event, 'charge', 'order', 2, 'XTR', 5, :state, 1, 1)",
    { ':event': event, ':state': state },
  )
  await addLedger('settlement', 'applied')
  assert.equal((await openFulfillment(options)).status, 'pending')
  assert.equal((await advanceFulfillment({ ...options, expected: 'pending', next: 'packing' })).status, 'packing')
  await addLedger('refund', 'applied')
  assert.equal(await advanceFulfillment({ ...options, expected: 'packing', next: 'delivered' }), null)
})

test('license-key-pool assigns distinct keys and keeps revoked inventory retired', async () => {
  const { addLicenseKey, claimLicenseKey, revokeLicenseKey } = await block('license-key-pool')
  const db = await database('license-key-pool')
  const options = { db, sku: 'plugin' }
  await addLicenseKey({ ...options, key: 'one' })
  await addLicenseKey({ ...options, key: 'two' })
  const first = await Promise.all(['a', 'b', 'a'].map(orderId => claimLicenseKey({ ...options, orderId })))
  assert.deepEqual(first, ['one', 'two', 'one'])
  assert.equal(await revokeLicenseKey({ ...options, orderId: 'a' }), true)
  assert.equal(await claimLicenseKey({ ...options, orderId: 'a' }), null)
  assert.equal(await claimLicenseKey({ ...options, orderId: 'c' }), null)
})

test('member-restriction guards the moderator and sets a valid restriction expiry', async () => {
  const { changeMemberRestriction } = await block('member-restriction')
  const { apiInjected, calls } = bot({ getChatMember: ({ user_id }) => ({ status: user_id === 1 ? 'creator' : 'member' }) })
  const options = { apiInjected, chatId: -1, actorId: 1, userId: 2, now: 100 }
  await assert.rejects(changeMemberRestriction({ ...options, untilDate: 120 }))
  assert.equal(await changeMemberRestriction({ ...options, untilDate: 150 }), true)
  assert.equal(calls.at(-1)[1].permissions.can_send_messages, false)
  assert.equal(await changeMemberRestriction({ ...options, untilDate: null }), true)
  assert.ok(Object.values(calls.at(-1)[1].permissions).every(Boolean))
  await assert.rejects(changeMemberRestriction({ ...options, actorId: 3, untilDate: null }))
})

test('mini-app-browser-mock exercises actual RPC and rejects a public hostname', async () => {
  const { createMiniAppBrowserMock } = await block('mini-app-browser-mock')
  const { callEndpoint } = await block('mini-app-rpc')
  assert.throws(() => createMiniAppBrowserMock({ browser: { location: { hostname: 'example.com' } } }))
  const { webApp, clickMain } = createMiniAppBrowserMock({
    browser: { location: { hostname: 'localhost' } }, endpoints: { echo: input => input },
  })
  assert.deepEqual(await callEndpoint(webApp, 'echo', { id: 2 }), { id: 2 })
  await assert.rejects(callEndpoint(webApp, 'missing', {}))
  let clicks = 0
  webApp.MainButton.onClick(() => { clicks++ }).show()
  clickMain()
  assert.equal(clicks, 1)
})

test('mini-app-file-clipboard validates HTTPS and normalizes native callbacks', async () => {
  const { downloadMiniAppFile, openMiniAppLink, readMiniAppClipboard } = await block('mini-app-file-clipboard')
  const telegram = {
    downloadFile: (params, done) => { assert.equal(params.file_name, 'ticket.pdf'); done(true) },
    readTextFromClipboard: cb => cb('typed'),
  }
  assert.equal(await downloadMiniAppFile(telegram, { url: 'https://example.com/ticket', fileName: 'ticket.pdf' }), true)
  assert.throws(() => openMiniAppLink(telegram, 'javascript:alert(1)'))
  assert.equal(await readMiniAppClipboard(telegram), 'typed')
})

test('mini-app-qr-scanner accepts one validated scan and detaches its listener', async () => {
  const { scanMiniAppCode } = await block('mini-app-qr-scanner')
  let scan
  const telegram = { ...events(), showScanQrPopup: (_, callback) => { scan = callback }, closeScanQrPopup() {} }
  const pending = scanMiniAppCode(telegram, { accept: text => text.startsWith('ticket:') })
  assert.equal(scan('wrong'), false)
  assert.equal(scan('ticket:1'), true)
  assert.equal(await pending, 'ticket:1')
  assert.equal(telegram.handlers.size, 0)
  assert.equal(await scanMiniAppCode(null, { manual: () => 'manual' }), 'manual')
})

test('paid-media-offer allows 25000 Stars and prevents duplicate sends', async () => {
  const { sendPaidMediaOffer } = await block('paid-media-offer')
  const db = await database('paid-media-offer')
  const { apiInjected, calls } = bot({ sendPaidMedia: () => ({ message_id: 3 }) })
  const options = { db, apiInjected, chatId: -1, offerId: 'offer', stars: 25000, media: [{ type: 'photo', fileId: 'AA' }] }
  assert.equal(await sendPaidMediaOffer(options), 3)
  assert.equal(await sendPaidMediaOffer(options), 3)
  await assert.rejects(sendPaidMediaOffer({ ...options, stars: 25001 }))
  await assert.rejects(sendPaidMediaOffer({ ...options, stars: 2500 }))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].star_count, 25000)
})

test('mini-app-cloud-storage isolates namespaces and enforces key and value limits', async () => {
  const { createCloudPreferences } = await block('mini-app-cloud-storage')
  const storage = new Map()
  const telegram = { CloudStorage: {
    setItem: (key, val, cb) => { storage.set(key, val); cb(null, true) },
    getItem: (key, cb) => cb(null, storage.get(key) ?? ''),
    removeItem: (key, cb) => cb(null, storage.delete(key)),
    getKeys: cb => cb(null, [...storage.keys()]),
  } }
  const first = createCloudPreferences(telegram, { namespace: 'ui' })
  const second = createCloudPreferences(telegram, { namespace: 'ui_dark' })
  await first.set('theme', 'dark')
  await second.set('theme', 'light')
  assert.deepEqual(await first.keys(), ['theme'])
  assert.equal(await second.get('theme'), 'light')
  await assert.rejects(first.set('theme', 'a'.repeat(4097)))
})

test('mini-app-biometric-gate stops waiting on a hung device and handles denial', async () => {
  const { checkMiniAppBiometrics } = await block('mini-app-biometric-gate')
  const manager = { isBiometricAvailable: true, init() {}, requestAccess: (_, cb) => cb(false), authenticate() {} }
  assert.equal(await checkMiniAppBiometrics({ BiometricManager: manager }, { timeoutMs: 5 }), 'timeout')
  assert.equal(await checkMiniAppBiometrics({ BiometricManager: { ...manager, isInited: true } }), 'denied')
  assert.equal(await checkMiniAppBiometrics({ BiometricManager: {
    ...manager, isInited: true, isAccessGranted: true, authenticate: (_, cb) => cb(),
  } }), 'denied')
  assert.equal(await checkMiniAppBiometrics({
    BiometricManager: { ...manager, isInited: true, isAccessGranted: true, authenticate: (_, cb) => cb(true, 'unused') },
  }), 'authenticated')
})

test('mini-app-back-nav restores the previous route and disconnects on dispose', async () => {
  const { createMiniAppBackNav } = await block('mini-app-back-nav')
  const telegram = { BackButton: button(), SettingsButton: button(), isVerticalSwipesEnabled: true,
    enableVerticalSwipes() { this.isVerticalSwipesEnabled = true },
    disableVerticalSwipes() { this.isVerticalSwipesEnabled = false },
  }
  const nav = createMiniAppBackNav(telegram)
  const fired = []
  nav.push({ back: () => fired.push('outer') })
  const unmount = nav.push({ back: () => fired.push('inner'), verticalSwipes: false })
  telegram.BackButton.click()
  assert.equal(telegram.isVerticalSwipesEnabled, false)
  unmount()
  telegram.BackButton.click()
  nav.dispose()
  assert.deepEqual(fired, ['inner', 'outer'])
  assert.equal(telegram.isVerticalSwipesEnabled, true)
  assert.equal(telegram.BackButton.callbacks.size, 0)
})

test('pin-notice pins once, enforces channel rights, and permits an authorized unpin', async () => {
  const { setNoticePin } = await block('pin-notice')
  const db = await database('pin-notice')
  const { apiInjected, calls } = bot({
    getChat: () => ({ type: 'channel' }),
    getChatMember: ({ user_id }) => ({ status: 'administrator', can_edit_messages: user_id === 1 }),
  })
  const options = { db, apiInjected, actorId: 1, messageId: 4, chatId: -1, pinned: true }
  assert.equal((await setNoticePin(options)).outcome, 'changed')
  assert.equal((await setNoticePin(options)).outcome, 'unchanged')
  await assert.rejects(setNoticePin({ ...options, actorId: 2, pinned: false }))
  assert.equal((await setNoticePin({ ...options, pinned: false })).outcome, 'changed')
  assert.deepEqual(calls.filter(([method]) => method.endsWith('ChatMessage')).map(([method]) => method),
    ['pinChatMessage', 'unpinChatMessage'])
})

test('the starter recipe describes and installs the example handler’s blocks', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'gramblocks-first-bot-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await cp(new URL('../fixtures/starter/', import.meta.url), cwd, { recursive: true })
  registry ??= await buildRegistry(fileURLToPath(new URL('../registry', import.meta.url)))
  const quiet = { write() {} }
  const cli = (...argv) => run({ argv, cwd, registry, stdout: quiet, stderr: quiet, exit: false })
  const listed = (await cli('recipes', '--json')).result.recipes
  assert.equal(listed.length, 8)
  const starter = listed.find(recipe => recipe.id === 'starter')
  assert.deepEqual(starter.plan, ['callback-router', 'inline-menu', 'reply-keyboard'])
  assert.deepEqual(starter.schemaExports, [])
  const preview = await cli('add', '@starter', '--dry-run', '--json')
  assert.deepEqual(preview.result.plan, starter.plan)
  assert.equal((await cli('add', '@missing', '--json')).result.error.code, 'UNKNOWN_RECIPE')
  await assert.rejects(readFile(join(cwd, '.gramblocks-lock.json')), { code: 'ENOENT' })
  const installed = await cli('add', '@starter', '--json')
  assert.equal(installed.result.ok, true)
  assert.deepEqual(installed.result.plan, starter.plan)
  assert.equal((await cli('add', '@starter', '--json')).result.wrote.length, 0)

  const fakeSdk = 'data:text/javascript,' + encodeURIComponent(`
    export const calls = [];
    export const api = {
      sendMessage: async params => (calls.push(['sendMessage', params]), params),
      answerCallbackQuery: async params => (calls.push(['answerCallbackQuery', params]), true),
      getMe: async () => ({ username: 'ExampleBot' }),
      setMyCommands: async params => (calls.push(['setMyCommands', params]), params),
    };
  `)
  const hooks = registerHooks({ resolve(name, context, next) {
    return name === 'sdk' ? { shortCircuit: true, url: fakeSdk } : next(name, context)
  } })
  try {
    const { default: handler } = await import(pathToFileURL(join(cwd, 'tgcloud/handlers/message.js')).href)
    const { default: callback } = await import(pathToFileURL(join(cwd, 'tgcloud/handlers/callback_query.js')).href)
    const { default: syncCommands } = await import(pathToFileURL(join(cwd, 'tgcloud/tasks/sync_commands.js')).href)
    const { calls } = await import(fakeSdk)
    assert.deepEqual(calls, [])
    const chat = { type: 'private', id: 123 }
    const command = (text, target = chat) =>
      handler({ chat: target, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] })
    const reply = await command('/start')
    assert.deepEqual(reply.reply_markup.keyboard, [[{ text: 'Help' }, { text: 'About' }]])
    assert.equal((await handler({ chat, text: 'About' })).reply_markup.remove_keyboard, true)
    assert.equal(await handler({ chat, text: '/start' }), undefined)
    assert.equal(await command('/start', { type: 'group', id: -1 }), undefined)
    assert.equal(await command('/help@OtherBot'), undefined)
    const menu = await command('/help@ExampleBot')
    assert.deepEqual((await handler({ chat, text: 'Help' })).reply_markup, menu.reply_markup)
    const query = {
      id: 'topic', from: { id: chat.id }, message: { chat },
      data: menu.reply_markup.inline_keyboard[0][0].callback_data,
    }
    const beforeCallback = calls.length
    await callback(query)
    assert.deepEqual(calls.slice(beforeCallback).map(([method]) => method), ['answerCallbackQuery', 'sendMessage'])
    assert.match(calls.at(-1)[1].text, /\/start opens/)
    await callback({ ...query, id: 'wrong-user', from: { id: 456 } })
    assert.deepEqual(calls.at(-1), ['answerCallbackQuery', {
      callback_query_id: 'wrong-user', text: 'This help topic is unavailable.', show_alert: true,
    }])
    assert.equal(calls.some(([method]) => method === 'setMyCommands'), false)
    const commands = await syncCommands()
    assert.deepEqual(commands.commands.map(({ command }) => command), ['start', 'help'])
  } finally {
    hooks.deregister()
  }
})

test('reply-keyboard rejects mixed persistence settings and malformed rows', async () => {
  const { replyKeyboard } = await block('reply-keyboard')
  assert.throws(() => replyKeyboard([['Help']], { oneTime: true, persistent: true }))
  assert.throws(() => replyKeyboard([[' ']]))
  assert.equal(replyKeyboard([['Help']], { persistent: true }).is_persistent, true)
})

test('web-app-send-data binds the private sender and checks the UTF-8 byte limit', async () => {
  const { readKeyboardWebAppData } = await block('web-app-send-data')
  const message = { from: { id: 2 }, chat: { type: 'private', id: 2 }, web_app_data: { data: '{"name":"Alex"}' } }
  assert.deepEqual(readKeyboardWebAppData(message), { userId: 2, data: '{"name":"Alex"}' })
  assert.equal(readKeyboardWebAppData({ ...message, from: { id: 3 } }), null)
  assert.equal(readKeyboardWebAppData({ ...message, web_app_data: { data: '🙂'.repeat(1025) } }), null)
})

test('saved-notes authorizes writers and isolates matching names across chats', async () => {
  const { saveNote, getNote, deleteNote } = await block('saved-notes')
  const db = await database('saved-notes')
  const { apiInjected } = bot({ getChatMember: ({ user_id }) => ({ status: user_id === 1 ? 'creator' : 'member' }) })
  const options = { db, apiInjected, chatId: -1, actorId: 1, name: 'FAQ' }
  await assert.rejects(saveNote({ ...options, actorId: 3, text: 'wrong' }))
  await saveNote({ ...options, text: '<plain text>' })
  assert.equal(await getNote({ ...options, name: 'faq' }), '<plain text>')
  assert.equal(await getNote({ ...options, chatId: -2 }), null)
  assert.equal(await deleteNote(options), true)
})

test('keyword-reply claims once per message during the cooldown', async () => {
  const { claimKeywordReply } = await block('keyword-reply')
  const db = await database('keyword-reply')
  const message = { chat: { id: -1, type: 'supergroup' }, from: { id: 4 }, message_id: 1, text: '  Hours? ' }
  const options = { db, message, rules: new Map([['hours?', '9–5']]), cooldownMs: 100, now: 1 }
  const outcomes = await Promise.all([claimKeywordReply(options), claimKeywordReply(options)])
  assert.deepEqual(outcomes, ['9–5', null])
  assert.equal(await claimKeywordReply({ ...options, now: 101 }), null)
  assert.equal(await claimKeywordReply({ ...options, message: { ...message, message_id: 2 }, now: 100 }), null)
  assert.equal(await claimKeywordReply({ ...options, message: { ...message, message_id: 2 }, now: 101 }), '9–5')
})

test('runtime-config-flags fails closed for missing flags and unauthorized audiences', async () => {
  const { setChatFlag, isChatFlagEnabled } = await block('runtime-config-flags')
  const db = await database('runtime-config-flags')
  const { apiInjected } = bot()
  const options = { db, apiInjected, actorId: 1, chatId: -1, name: 'welcome' }
  assert.equal(await isChatFlagEnabled(options), false)
  await setChatFlag({ ...options, enabled: true, users: [2] })
  assert.equal(await isChatFlagEnabled({ ...options, userId: 2 }), true)
  assert.equal(await isChatFlagEnabled({ ...options, userId: 3 }), false)
})

test('scoped-rbac requires authorization and honors role scope and expiry', async () => {
  const { setScopedRole, hasScopedRole } = await block('scoped-rbac')
  const db = await database('scoped-rbac')
  const options = { db, scope: 'support', role: 'reviewer', userId: 3, now: 10, expiresAt: 20 }
  await assert.rejects(setScopedRole(options))
  await setScopedRole({ ...options, authorize: () => true })
  assert.equal(await hasScopedRole(options), true)
  assert.equal(await hasScopedRole({ ...options, scope: 'shop' }), false)
  assert.equal(await hasScopedRole({ ...options, now: 20 }), false)
})

test('welcome-card escapes Telegram names and suppresses a duplicate join', async () => {
  const { welcomeMembers } = await block('welcome-card')
  const db = await database('welcome-card')
  const { apiInjected, calls } = bot({ sendMessage: () => ({ message_id: 9 }) })
  const message = { chat: { id: -1, type: 'group' }, message_id: 2, new_chat_members: [{ id: 3, first_name: '<Alex>' }] }
  const options = { db, apiInjected, message, botName: 'Docs & Help' }
  const outcomes = await Promise.all([welcomeMembers(options), welcomeMembers(options)])
  assert.deepEqual(outcomes.flat(), [3])
  assert.match(calls[0][1].text, /&lt;Alex&gt;.*Docs &amp; Help/)
})

test('reaction-tally replaces an actor’s reactions and gives anonymous totals priority', async () => {
  const { recordReaction, readReactionTally } = await block('reaction-tally')
  const db = await database('reaction-tally')
  const base = { chat: { id: -1 }, message_id: 1, date: 100 }
  const emoji = { type: 'emoji', emoji: '👍' }
  await recordReaction({ db, event: { ...base, user: { id: 3 }, new_reaction: [emoji] }, updateId: 1 })
  await recordReaction({ db, event: { ...base, user: { id: 3 }, new_reaction: [] }, updateId: 2 })
  assert.equal(await recordReaction({ db, event: { ...base, user: { id: 3 }, new_reaction: [emoji] }, updateId: 1 }), false)
  assert.deepEqual(await readReactionTally({ db, chatId: -1, messageId: 1 }), {})
  await recordReaction({ db, event: { ...base, reactions: [{ type: emoji, total_count: 3 }] }, anonymous: true, updateId: 3 })
  assert.deepEqual(await readReactionTally({ db, chatId: -1, messageId: 1 }), { 'emoji:👍': 3 })
})
