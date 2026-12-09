import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm'
import { run } from '../lib/cli/index.js'
import { collectSchemaTableExports, isSchemaModulePath } from '../lib/schema.js'
import { buildRegistry } from '../scripts/build-registry.mjs'
import {
  parseAllowlist,
  parsePrepareLiveArgs,
  partitionSchemaExports,
  prepareLiveProject,
} from '../scripts/prepare-live.mjs'
import * as sdkDb from './helpers/sdk-db-mock.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const quiet = { write() {} }

const snapshot = await (async () => {
  try {
    return JSON.parse(await readFile(join(ROOT, 'dist/registry.json'), 'utf8'))
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err
    return buildRegistry(join(ROOT, 'registry'))
  }
})()

test('allowlist parsing rejects missing, empty, and invalid ids', () => {
  assert.throws(() => parseAllowlist(null), /allowlist required/i)
  assert.throws(() => parseAllowlist(''), /allowlist required/i)
  assert.throws(() => parseAllowlist('0'), /Invalid Telegram user id/)
  assert.throws(() => parseAllowlist('-3'), /Invalid Telegram user id/)
  assert.throws(() => parseAllowlist('1,1'), /Duplicate/)
  assert.deepEqual(parseAllowlist('42, 99'), [42, 99])
  assert.deepEqual(parseAllowlist(['1001']), [1001])
})

test('schema module naming and duplicate-safe table collection', () => {
  assert.equal(isSchemaModulePath('tgcloud/lib/gramblocks/x-schema.js'), true)
  assert.equal(isSchemaModulePath('tgcloud/lib/gramblocks/x.schema.js'), true)
  assert.equal(isSchemaModulePath('tgcloud/lib/gramblocks/x_schema.js'), true)
  assert.equal(isSchemaModulePath('tgcloud/lib/gramblocks/x.js'), false)

  const exports = collectSchemaTableExports(snapshot.blocks.flatMap((block) => block.files))
  assert.ok(exports.length >= 29)
  const symbols = new Set(exports.map((item) => item.symbol))
  const tables = new Set(exports.map((item) => item.table))
  assert.equal(symbols.size, exports.length)
  assert.equal(tables.size, exports.length)
  assert.ok([...tables].every((name) => name.startsWith('gb_')))

  assert.throws(
    () =>
      collectSchemaTableExports([
        {
          path: 'tgcloud/lib/gramblocks/a-schema.js',
          content: "export const gbA = table('gb_a', {});\n",
        },
        {
          path: 'tgcloud/lib/gramblocks/b_schema.js',
          content: "export const gbA = table('gb_b', {});\n",
        },
      ]),
    /Duplicate schema export gbA/,
  )

  const baseline = partitionSchemaExports(exports, 'baseline')
  assert.equal(baseline.active.length, exports.length)
  assert.equal(baseline.additive.length, 0)
  const additive = partitionSchemaExports(exports, 'additive')
  assert.equal(additive.active.length + additive.additive.length, exports.length)
  assert.ok(additive.additive.length > 0)
})

test('prepare-live args require allowlist and accept schema mode', () => {
  assert.equal(parsePrepareLiveArgs(['--help']).help, true)
  const parsed = parsePrepareLiveArgs([
    '--allowlist',
    '7,8',
    '--schema-mode',
    'additive',
    '--out',
    '/tmp/example',
  ])
  assert.equal(parsed.help, false)
  assert.equal(parsed.options.schemaMode, 'additive')
  assert.equal(parsed.options.out, '/tmp/example')
  assert.equal(parsed.options.allowlist, '7,8')
  assert.throws(() => parsePrepareLiveArgs(['--nope']), /Unknown argument/)
})

test('prepareLiveProject assembles all blocks, schema, allowlist, and Mini App offline', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'gramblocks-live-out-'))
  await rm(out, { recursive: true, force: true })
  t.after(() => rm(out, { recursive: true, force: true }))

  const previous = process.env.GRAMBLOCKS_LIVE_ALLOWLIST
  delete process.env.GRAMBLOCKS_LIVE_ALLOWLIST
  t.after(() => {
    if (previous == null) delete process.env.GRAMBLOCKS_LIVE_ALLOWLIST
    else process.env.GRAMBLOCKS_LIVE_ALLOWLIST = previous
  })

  await assert.rejects(() => prepareLiveProject({ registry: snapshot, stdout: quiet }), /allowlist required/i)

  const dirty = await mkdtemp(join(tmpdir(), 'gramblocks-live-dirty-'))
  t.after(() => rm(dirty, { recursive: true, force: true }))
  await writeFile(join(dirty, 'keep.txt'), 'x\n')
  await assert.rejects(
    () =>
      prepareLiveProject({
        registry: snapshot,
        allowlist: [4242],
        out: dirty,
        stdout: quiet,
      }),
    /not empty/,
  )

  const result = await prepareLiveProject({
    registry: snapshot,
    allowlist: [4242, 4243],
    out,
    schemaMode: 'baseline',
    stdout: quiet,
  })

  assert.equal(result.projectRoot, out)
  assert.equal(result.temporary, false)
  assert.ok(result.blockIds.length >= 56, `Expected at least 56 blocks, got ${result.blockIds.length}`)
  assert.equal(result.schemaMode, 'baseline')
  assert.deepEqual(result.allowlist, [4242, 4243])
  assert.equal(result.additiveSchemaExports.length, 0)
  assert.ok(result.activeSchemaExports.length > 0)

  const status = await run({
    argv: ['status', '--json'],
    cwd: out,
    registry: snapshot,
    stdout: quiet,
    stderr: quiet,
    exit: false,
  })
  assert.ok(status.result.blocks.length >= 56, `Expected at least 56 blocks in status, got ${status.result.blocks.length}`)
  const dormant = snapshot.blocks.flatMap((block) => block.files)
    .filter((file) => file.path.startsWith('tgcloud/endpoints/'))
  assert.deepEqual(
    status.result.blocks.flatMap((block) => block.files)
      .filter((file) => file.state !== 'ok').map((file) => file.path).sort(),
    dormant.map((file) => file.path).sort(),
  )
  for (const file of dormant) {
    const name = file.path.split('/').at(-1)
    assert.equal(await readFile(join(out, 'live/unwired-endpoints', name), 'utf8'), file.content)
  }
  assert.deepEqual((await readdir(join(out, 'tgcloud/endpoints'))).sort(), [
    'gramblocks_live_auth.js', 'gramblocks_live_migration.js', 'gramblocks_live_smoke.js',
  ])

  const schemaSource = await readFile(join(out, 'tgcloud/schema.js'), 'utf8')
  assert.match(schemaSource, /export \{ gb/)
  assert.doesNotMatch(schemaSource, /export \*/)
  for (const item of result.activeSchemaExports) {
    assert.match(schemaSource, new RegExp(`export \\{ ${item.symbol} \\} from`))
  }

  const tgcloudJsonc = await readFile(join(out, 'tgcloud.jsonc'), 'utf8')
  assert.match(tgcloudJsonc, /"static"\s*:\s*\{/)
  assert.match(tgcloudJsonc, /"source"\s*:\s*"live-web"/)

  const miniHtml = await readFile(join(out, 'live-web/index.html'), 'utf8')
  assert.match(miniHtml, /telegram\.org\/js\/telegram-web-app\.js/)
  assert.match(miniHtml, /Serverless RPC/i)
  const miniJs = await readFile(join(out, 'live-web/app.js'), 'utf8')
  assert.match(miniJs, /Serverless\.call/)
  assert.match(miniJs, /gramblocks_live_auth/)

  const allowlistMod = await import(pathToFileURL(join(out, 'tgcloud/lib/gramblocks/live_allowlist.js')).href)
  assert.deepEqual([...allowlistMod.ALLOWED_TEST_USER_IDS], [4242, 4243])
  assert.equal(allowlistMod.isAllowlistedTestUser(4242), true)
  assert.equal(allowlistMod.isAllowlistedTestUser(1), false)

  const authSource = await readFile(join(out, 'tgcloud/endpoints/gramblocks_live_auth.js'), 'utf8')
  assert.match(authSource, /requireInitUser/)
  assert.match(authSource, /assertResourceOwner/)
  assert.match(authSource, /ALLOWLIST_DENIED/)
  assert.match(authSource, /allowlisted:\s*true/)
  assert.doesNotMatch(authSource, /first_name|language_code|phone_number/)

  const smokeSource = await readFile(join(out, 'tgcloud/endpoints/gramblocks_live_smoke.js'), 'utf8')
  assert.match(smokeSource, /SELECT 1 AS ok/)
  assert.match(smokeSource, /escapeHtml/)
  assert.match(smokeSource, /moduleLoad:\s*true/)
  assert.match(smokeSource, /synthetic/)

  const proof = JSON.parse(await readFile(join(out, 'live/migration-proof.json'), 'utf8'))
  assert.equal(proof.schemaMode, 'baseline')
  assert.equal(proof.expectedMigrateCharacter, 'additive_creates')
  assert.equal(proof.totalExportCount, result.schemaExports.length)

  const authResult = await evaluateAuthEndpoint(out, {}, { initData: { user: { id: 4242 } } })
  assert.equal(authResult.ok, true)
  assert.equal(authResult.allowlisted, true)
  assert.equal(authResult.ownerScoped, true)
  assert.deepEqual(Object.keys(authResult).sort(), ['allowlisted', 'ok', 'ownerScoped'])

  await assert.rejects(
    () => evaluateAuthEndpoint(out, {}, {}),
    /Authenticated Mini App user is required|MISSING_INIT_USER/,
  )
  await assert.rejects(
    () => evaluateAuthEndpoint(out, {}, { initData: { user: { id: 9 } } }),
    /allowlist/i,
  )
  await assert.rejects(
    () =>
      evaluateAuthEndpoint(
        out,
        { resourceOwnerId: 1 },
        { initData: { user: { id: 4242 } } },
      ),
    (error) => error.parameters.code === 'FORBIDDEN_OWNER' && Object.keys(error.parameters).length === 1,
  )
})

test('additive schema mode writes next-step export file and smaller active schema', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'gramblocks-live-additive-'))
  await rm(out, { recursive: true, force: true })
  t.after(() => rm(out, { recursive: true, force: true }))

  const result = await prepareLiveProject({
    registry: snapshot,
    allowlist: '9001',
    out,
    schemaMode: 'additive',
    stdout: quiet,
  })

  assert.ok(result.activeSchemaExports.length > 0)
  assert.ok(result.additiveSchemaExports.length > 0)
  assert.equal(
    result.activeSchemaExports.length + result.additiveSchemaExports.length,
    result.schemaExports.length,
  )

  const schemaSource = await readFile(join(out, 'tgcloud/schema.js'), 'utf8')
  for (const item of result.activeSchemaExports) {
    assert.match(schemaSource, new RegExp(`export \\{ ${item.symbol} \\} from`))
  }
  for (const item of result.additiveSchemaExports) {
    assert.doesNotMatch(schemaSource, new RegExp(`export \\{ ${item.symbol} \\} from`))
  }

  const next = await readFile(join(out, 'live/schema-additive-next.js'), 'utf8')
  for (const item of result.additiveSchemaExports) {
    assert.match(next, new RegExp(`export \\{ ${item.symbol} \\} from`))
  }

  const proof = JSON.parse(await readFile(join(out, 'live/migration-proof.json'), 'utf8'))
  assert.equal(proof.schemaMode, 'additive')
  assert.deepEqual(proof.additiveNextTables, result.additiveSchemaExports.map((item) => item.table))

  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec('CREATE TABLE gb_live_migration_probe (actor_id INTEGER PRIMARY KEY, marker INTEGER NOT NULL)')
  for (const { table } of result.activeSchemaExports) {
    sqlite.exec(`CREATE TABLE "${table}" (id INTEGER)`)
  }
  const db = {
    run: async (sql, args) => sqlite.prepare(sql).run(args),
    get: async (sql, args) => sqlite.prepare(sql).get(args),
    all: async (sql) => sqlite.prepare(sql).all(),
  }
  const probe = (action, id) => evaluateEndpoint(out, { action }, { initData: { user: { id } } }, {
    db,
    endpoint: 'gramblocks_live_migration',
  })
  await assert.rejects(probe('seed', 9002), /allowlist/i)
  assert.equal((await probe('check', 9001)).sentinelPresent, false)
  const seed = await probe('seed', 9001)
  assert.equal(seed.sentinelPresent, true)
  assert.equal(seed.catalogueTableCount, proof.activeExportCount)
  for (const { table } of result.additiveSchemaExports) {
    sqlite.exec(`CREATE TABLE "${table}" (id INTEGER)`)
  }
  const verified = await probe('check', 9001)
  assert.equal(verified.sentinelPresent, true)
  assert.equal(verified.catalogueTableCount, proof.totalExportCount)
})

test('temp out dir works when --out is omitted and env allowlist is set', async (t) => {
  const previous = process.env.GRAMBLOCKS_LIVE_ALLOWLIST
  process.env.GRAMBLOCKS_LIVE_ALLOWLIST = '555'
  t.after(() => {
    if (previous == null) delete process.env.GRAMBLOCKS_LIVE_ALLOWLIST
    else process.env.GRAMBLOCKS_LIVE_ALLOWLIST = previous
  })

  const result = await prepareLiveProject({ registry: snapshot, stdout: quiet })
  t.after(() => rm(result.projectRoot, { recursive: true, force: true }))
  assert.equal(result.temporary, true)
  assert.deepEqual(result.allowlist, [555])
  await readFile(join(result.projectRoot, 'tgcloud/schema.js'), 'utf8')
})

/**
 * Load the generated auth endpoint against sdk + sdk/db fakes.
 * @param {string} projectRoot
 * @param {object} input
 * @param {object} ctx
 */
function evaluateAuthEndpoint(projectRoot, input, ctx) {
  return evaluateEndpoint(projectRoot, input, ctx, { endpoint: 'gramblocks_live_auth' })
}

async function evaluateEndpoint(projectRoot, input, ctx, { db, endpoint }) {
  class EndpointError extends Error {
    /**
     * @param {string} message
     * @param {object} [parameters]
     */
    constructor(message, parameters) {
      super(message)
      this.name = 'EndpointError'
      this.parameters = parameters
    }
  }

  const files = new Map()
  for (const rel of new Set([
    `tgcloud/endpoints/${endpoint}.js`,
    'tgcloud/endpoints/gramblocks_live_auth.js',
    'tgcloud/lib/gramblocks/mini-app-authz.js',
    'tgcloud/lib/gramblocks/live_allowlist.js',
  ])) {
    files.set(rel, await readFile(join(projectRoot, rel), 'utf8'))
  }

  const context = createContext(
    { TextEncoder, TextDecoder },
    { name: 'live-auth', codeGeneration: { strings: false, wasm: false } },
  )
  const modules = new Map()
  const sdk = { EndpointError, db }
  modules.set(
    'sdk',
    new SyntheticModule(Object.keys(sdk), function () {
      for (const [name, value] of Object.entries(sdk)) this.setExport(name, value)
    }, { context, identifier: 'sdk' }),
  )
  modules.set(
    'sdk/db',
    new SyntheticModule(Object.keys(sdkDb), function () {
      for (const [name, value] of Object.entries(sdkDb)) this.setExport(name, value)
    }, { context, identifier: 'sdk/db' }),
  )
  for (const [id, source] of files) {
    modules.set(id, new SourceTextModule(source, { context, identifier: id }))
  }

  const main = new SourceTextModule(
    `import auth from ${JSON.stringify(`tgcloud/endpoints/${endpoint}.js`)};
     export default auth;`,
    { context, identifier: 'live-auth-main' },
  )
  await main.link((name, from) => {
    if (name === 'sdk' || name === 'sdk/db') return modules.get(name)
    if (from.identifier === 'live-auth-main') return modules.get(name)
    const file = joinPosix(dirnamePosix(from.identifier), name)
    assert.ok(modules.has(file), `missing module ${file} from ${from.identifier}`)
    return modules.get(file)
  })
  await main.evaluate({ timeout: 2_000 })
  const auth = main.namespace.default
  return auth(input, ctx)
}

function dirnamePosix(path) {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '.' : path.slice(0, idx)
}

function joinPosix(base, rel) {
  if (!rel.startsWith('.')) return rel
  const parts = base === '.' ? [] : base.split('/')
  for (const part of rel.split('/')) {
    if (part === '.' || part === '') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}
