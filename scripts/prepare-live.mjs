/**
 * Offline generator for a disposable Telegram Serverless live-verification project.
 *
 * Installs the full registry snapshot, composes tgcloud/schema.js from block schema
 * modules, and emits a minimal Mini App + auth/smoke endpoints. Performs no remote
 * actions, Bot API calls, or credential reads.
 *
 * Usage:
 *   node scripts/prepare-live.mjs --allowlist 111,222 [--out DIR] [--schema-mode baseline|additive]
 *
 * Allowlist may also come from GRAMBLOCKS_LIVE_ALLOWLIST.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { run } from '../lib/cli/index.js'
import { buildRegistry } from './build-registry.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SCHEMA_MODULE_RE = /(?:-schema|\.schema|_schema)\.js$/
const TABLE_EXPORT_RE = /export\s+const\s+(gb[A-Za-z0-9_]*)\s*=\s*table\s*\(/g
const DEFAULT_SCHEMA_MODE = 'baseline'
const VALID_SCHEMA_MODES = new Set(['baseline', 'additive'])

/**
 * @typedef {{
 *   out?: string | null,
 *   allowlist?: Array<number|string> | string | null,
 *   schemaMode?: 'baseline' | 'additive',
 *   registry?: unknown,
 *   registryPath?: string | null,
 *   packageRoot?: string,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 * }} PrepareLiveOptions
 *
 * @typedef {{
 *   projectRoot: string,
 *   temporary: boolean,
 *   schemaMode: 'baseline' | 'additive',
 *   allowlist: number[],
 *   blockIds: string[],
 *   schemaExports: Array<{ symbol: string, table: string, from: string }>,
 *   activeSchemaExports: Array<{ symbol: string, table: string, from: string }>,
 *   additiveSchemaExports: Array<{ symbol: string, table: string, from: string }>,
 *   files: string[],
 * }} PrepareLiveResult
 */

/**
 * Parse CLI argv into options. Unknown flags throw.
 * @param {string[]} argv
 */
export function parsePrepareLiveArgs(argv = process.argv.slice(2)) {
  /** @type {PrepareLiveOptions} */
  const options = {
    out: null,
    allowlist: null,
    schemaMode: DEFAULT_SCHEMA_MODE,
    registryPath: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') {
      options.out = requireValue(argv, ++i, '--out')
      continue
    }
    if (arg === '--allowlist') {
      options.allowlist = requireValue(argv, ++i, '--allowlist')
      continue
    }
    if (arg === '--schema-mode') {
      options.schemaMode = /** @type {'baseline'|'additive'} */ (
        requireValue(argv, ++i, '--schema-mode')
      )
      continue
    }
    if (arg === '--registry') {
      options.registryPath = requireValue(argv, ++i, '--registry')
      continue
    }
    if (arg === '--help' || arg === '-h') {
      return { help: true, options }
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return { help: false, options }
}

/**
 * Normalize and validate Telegram test-user allowlist IDs.
 * @param {unknown} value
 * @returns {number[]}
 */
export function parseAllowlist(value) {
  if (value == null || value === '') {
    throw new Error(
      'Test user allowlist required. Pass --allowlist <id,id,…> or set GRAMBLOCKS_LIVE_ALLOWLIST.',
    )
  }
  const raw = Array.isArray(value)
    ? value.map(String)
    : String(value)
        .split(/[\s,]+/)
        .map((part) => part.trim())
        .filter(Boolean)
  if (raw.length === 0) {
    throw new Error('Test user allowlist is empty.')
  }
  const ids = []
  const seen = new Set()
  for (const part of raw) {
    if (!/^[1-9]\d{0,15}$/.test(part)) {
      throw new Error(`Invalid Telegram user id in allowlist: ${part}`)
    }
    const id = Number(part)
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`Invalid Telegram user id in allowlist: ${part}`)
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate Telegram user id in allowlist: ${id}`)
    }
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * True when a registry file path is a schema fragment module.
 * @param {string} filePath
 */
export function isSchemaModulePath(filePath) {
  const base = posix.basename(filePath)
  return SCHEMA_MODULE_RE.test(base)
}

/**
 * Collect named table exports from schema modules with duplicate checks.
 * @param {Iterable<{ path: string, content: string }>} files
 */
export function collectSchemaTableExports(files) {
  /** @type {Array<{ symbol: string, table: string, from: string }>} */
  const exports = []
  const bySymbol = new Map()
  const byTable = new Map()

  for (const file of files) {
    if (!file.path.startsWith('tgcloud/') || !isSchemaModulePath(file.path)) continue
    const from = './' + posix.relative('tgcloud', file.path)
    TABLE_EXPORT_RE.lastIndex = 0
    let match
    while ((match = TABLE_EXPORT_RE.exec(file.content)) !== null) {
      const symbol = match[1]
      const tableMatch = file.content
        .slice(match.index)
        .match(/table\s*\(\s*['"]([a-z][a-z0-9_]*)['"]/)
      if (!tableMatch) {
        throw new Error(`Could not read table name for ${symbol} in ${file.path}`)
      }
      const table = tableMatch[1]
      if (!table.startsWith('gb_')) {
        throw new Error(`Refusing non-gb_ table ${table} from ${file.path}`)
      }
      if (bySymbol.has(symbol)) {
        throw new Error(
          `Duplicate schema export ${symbol}: ${bySymbol.get(symbol)} and ${file.path}`,
        )
      }
      if (byTable.has(table)) {
        throw new Error(
          `Duplicate table ${table}: ${byTable.get(table)} and ${file.path}`,
        )
      }
      bySymbol.set(symbol, file.path)
      byTable.set(table, file.path)
      exports.push({ symbol, table, from })
    }
  }

  exports.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))
  return exports
}

/**
 * Split exports for baseline (all active) vs additive (half now, half next).
 * @param {Array<{ symbol: string, table: string, from: string }>} exports
 * @param {'baseline'|'additive'} mode
 */
export function partitionSchemaExports(exports, mode) {
  if (mode === 'baseline') {
    return { active: exports.slice(), additive: [] }
  }
  const split = Math.ceil(exports.length / 2)
  return {
    active: exports.slice(0, split),
    additive: exports.slice(split),
  }
}

/**
 * Assemble the disposable live project.
 * @param {PrepareLiveOptions} [options]
 * @returns {Promise<PrepareLiveResult>}
 */
export async function prepareLiveProject(options = {}) {
  const schemaMode = options.schemaMode ?? DEFAULT_SCHEMA_MODE
  if (!VALID_SCHEMA_MODES.has(schemaMode)) {
    throw new Error(`Unsupported schema mode: ${schemaMode}`)
  }

  const allowlistSource =
    options.allowlist ??
    process.env.GRAMBLOCKS_LIVE_ALLOWLIST ??
    null
  const allowlist = parseAllowlist(allowlistSource)

  const snapshot = await loadSnapshot(options)
  const blockIds = snapshot.blocks.map((block) => block.id).sort()
  const schemaExports = collectSchemaTableExports(
    snapshot.blocks.flatMap((block) => block.files),
  )
  if (schemaExports.length === 0) {
    throw new Error('No schema table exports found in registry snapshot')
  }
  const { active, additive } = partitionSchemaExports(schemaExports, schemaMode)

  const { projectRoot, temporary } = await resolveOutDir(options.out ?? null)
  const quiet = { write() {} }
  const stdout = options.stdout ?? quiet
  const stderr = options.stderr ?? quiet

  await mkdir(join(projectRoot, 'tgcloud/endpoints'), { recursive: true })
  await mkdir(join(projectRoot, 'tgcloud/lib/gramblocks'), { recursive: true })
  await mkdir(join(projectRoot, 'live-web'), { recursive: true })
  await mkdir(join(projectRoot, 'live'), { recursive: true })

  await writeFile(join(projectRoot, 'tgcloud.jsonc'), renderTgcloudJsonc(), 'utf8')

  const install = await run({
    argv: ['add', ...blockIds],
    cwd: projectRoot,
    packageRoot: options.packageRoot ?? ROOT,
    registry: snapshot,
    registryPath: options.registryPath ?? null,
    stdout: quiet,
    stderr,
    exit: false,
  })
  if (install.exitCode !== 0) {
    throw new Error(`gramblocks add failed while preparing live project (exit ${install.exitCode})`)
  }

  // The catalogue endpoints are application wiring examples. Keep them out of
  // tgcloud/ until an individual workflow is configured for the test bot.
  await mkdir(join(projectRoot, 'live/unwired-endpoints'))
  for (const name of await readdir(join(projectRoot, 'tgcloud/endpoints'))) {
    await rename(
      join(projectRoot, 'tgcloud/endpoints', name),
      join(projectRoot, 'live/unwired-endpoints', name),
    )
  }

  const written = []
  const write = async (rel, content) => {
    const abs = join(projectRoot, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
    written.push(rel)
  }

  await write('tgcloud/schema.js', renderCentralSchema(active, true))
  await write('tgcloud/lib/gramblocks/live_allowlist.js', renderAllowlistModule(allowlist))
  await write('tgcloud/endpoints/gramblocks_live_auth.js', renderAuthEndpoint())
  await write('tgcloud/endpoints/gramblocks_live_smoke.js', renderSmokeEndpoint(snapshot))
  await write('tgcloud/endpoints/gramblocks_live_migration.js', renderMigrationEndpoint(schemaExports))
  await write('live-web/index.html', renderMiniAppHtml())
  await write('live-web/app.js', renderMiniAppScript())
  // Staged outside the directories scanned by tgcloud push.
  await cp(join(ROOT, 'fixtures/live-stars'), join(projectRoot, 'live/stars'), { recursive: true })
  await write('live/stars/live-web/stars-checkout.js', await readFile(
    join(projectRoot, 'gramblocks-web/stars-checkout.js'), 'utf8',
  ))
  await write(
    'live/migration-proof.json',
    JSON.stringify(
      {
        schemaMode,
        expectedMigrateCharacter: 'additive_creates',
        sentinelTable: 'gb_live_migration_probe',
        activeTables: active.map((item) => item.table),
        additiveNextTables: additive.map((item) => item.table),
        activeExportCount: active.length,
        additiveExportCount: additive.length,
        totalExportCount: schemaExports.length,
      },
      null,
      2,
    ) + '\n',
  )
  await write('live/allowlist.json', JSON.stringify({ telegramUserIds: allowlist }, null, 2) + '\n')
  if (additive.length) {
    await write('live/schema-additive-next.js', renderCentralSchema(additive))
  }
  await write(
    'live/README.txt',
    [
      'Disposable GramBlocks live verification project (generated offline).',
      `schemaMode=${schemaMode}`,
      'No credentials are stored here. Remote actions require a dedicated bot token outside this tree.',
      'Auth probe: endpoints/gramblocks_live_auth (Mini App Serverless.call).',
      'Smoke and migration: use tgcloud run with the allowlisted synthetic --ctx. It proves SDK behavior only.',
      'Catalogue endpoints are stored in live/unwired-endpoints and deliberately absent from the deployed project.',
      '',
    ].join('\n'),
  )

  stdout.write(`${projectRoot}\n`)

  return {
    projectRoot,
    temporary,
    schemaMode,
    allowlist,
    blockIds,
    schemaExports,
    activeSchemaExports: active,
    additiveSchemaExports: additive,
    files: written,
  }
}

function helpText() {
  return `Usage: node scripts/prepare-live.mjs --allowlist <id,id,…> [options]

Options:
  --allowlist <ids>       Required positive Telegram user ids (or GRAMBLOCKS_LIVE_ALLOWLIST)
  --out <dir>             Empty or nonexistent output directory (default: temp dir)
  --schema-mode <mode>    baseline (default) or additive
  --registry <path>       Use a trusted registry.json (default: build from registry/)
  -h, --help              Show this help

Offline only: installs blocks via the local CLI run() API, composes schema.js,
and writes Mini App + probe endpoints. Does not call Telegram or read tokens.
`
}

/**
 * @param {PrepareLiveOptions} options
 */
async function loadSnapshot(options) {
  if (options.registry) {
    return /** @type {{ blocks: Array<{ id: string, files: Array<{ path: string, content: string }> }> }} */ (
      options.registry
    )
  }
  if (options.registryPath) return JSON.parse(await readFile(options.registryPath, 'utf8'))
  return buildRegistry(join(options.packageRoot ?? ROOT, 'registry'))
}

/**
 * @param {string | null} out
 */
async function resolveOutDir(out) {
  if (!out) {
    const projectRoot = await mkdtemp(join(tmpdir(), 'gramblocks-live-project-'))
    return { projectRoot, temporary: true }
  }
  const projectRoot = join(out)
  let entries
  try {
    entries = await readdir(projectRoot)
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code
    if (code === 'ENOENT') {
      await mkdir(projectRoot, { recursive: true })
      return { projectRoot, temporary: false }
    }
    throw err
  }
  if (entries.length > 0) {
    throw new Error(`Output directory is not empty: ${projectRoot}`)
  }
  return { projectRoot, temporary: false }
}

function renderTgcloudJsonc() {
  return `{
  // Disposable GramBlocks live Mini App static source (official telegram-web-app.js + Serverless RPC).
  "static": {
    "source": "live-web"
  }
}
`
}

/**
 * @param {Array<{ symbol: string, from: string }>} exports
 */
function renderCentralSchema(exports, includeProbe = false) {
  const lines = [
    '/**',
    ' * Generated central schema for GramBlocks live verification.',
    ' * Re-exports only gb_* table definitions discovered from block schema modules.',
    ' * Review with `tgcloud migrate --dry-run` / `--safe` before applying on a dedicated bot.',
    ' */',
    '',
  ]
  for (const item of exports) {
    lines.push(`export { ${item.symbol} } from ${JSON.stringify(item.from)};`)
  }
  if (includeProbe) {
    lines.push(
      '',
      "import { integer, table } from 'sdk/db';",
      "export const gbLiveMigrationProbe = table('gb_live_migration_probe', {",
      "  actorId: integer('actor_id').primaryKey(),",
      "  marker: integer('marker').notNull(),",
      '});',
    )
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * @param {number[]} allowlist
 */
function renderAllowlistModule(allowlist) {
  return `/**
 * Generated test-user allowlist for the live auth probe.
 * Numeric Telegram user ids only — never store names, usernames, or phone numbers.
 */
export const ALLOWED_TEST_USER_IDS = Object.freeze(${JSON.stringify(allowlist)});

/**
 * @param {number} userId
 * @returns {boolean}
 */
export function isAllowlistedTestUser(userId) {
  return ALLOWED_TEST_USER_IDS.includes(userId);
}
`
}

function renderAuthEndpoint() {
  return `/**
 * Mini App auth probe for dedicated live verification.
 * Confirms missing vs present initData and owner scoping against the baked allowlist.
 * Public responses return only boolean status flags — never caller identity fields.
 */
import { EndpointError } from 'sdk';
import {
  assertResourceOwner,
  requireInitUser,
} from '../lib/gramblocks/mini-app-authz.js';
import { isAllowlistedTestUser } from '../lib/gramblocks/live_allowlist.js';

/**
 * @param {{ resourceOwnerId?: unknown }} [input]
 * @param {{ initData?: { user?: { id?: number } } }} ctx
 */
export default async function gramblocksLiveAuth(input = {}, ctx) {
  const user = requireInitUser(ctx, EndpointError);
  if (!isAllowlistedTestUser(user.id)) {
    throw new EndpointError('Caller is not on the live test allowlist', {
      code: 'ALLOWLIST_DENIED',
    });
  }

  const claimedOwner =
    input && Object.prototype.hasOwnProperty.call(input, 'resourceOwnerId')
      ? input.resourceOwnerId
      : user.id;

  assertResourceOwner({
    actorId: user.id,
    ownerId: claimedOwner,
    EndpointError,
  });

  return {
    ok: true,
    allowlisted: true,
    ownerScoped: true,
  };
}
`
}

/**
 * @param {{ blocks: Array<{ files: Array<{ path: string }> }> }} snapshot
 */
function renderSmokeEndpoint(snapshot) {
  const libImports = snapshot.blocks
    .flatMap((block) => block.files)
    .filter((file) => file.path.startsWith('tgcloud/lib/') && file.path.endsWith('.js'))
    .map((file) => file.path)
    .sort()
  const importLines = libImports.map(
    (path) => `import ${JSON.stringify('../' + path.slice('tgcloud/'.length))};`,
  )

  return `/**
 * Remote smoke target for a dedicated disposable bot.
 * Loads installed library modules, asserts SDK db SELECT 1, and exercises a
 * representative non-money helper (html-format). Use synthetic --ctx only for
 * local logic checks; platform-verified Mini App auth is endpoints/gramblocks_live_auth.
 */
import { db } from 'sdk';
import authorize from './gramblocks_live_auth.js';
import { escapeHtml } from '../lib/gramblocks/html-format.js';
${importLines.join('\n')}

/**
 * @returns {Promise<{ moduleLoad: true, sqlite: boolean, nonMoney: boolean }>}
 */
export default async function gramblocksLiveSmoke(input, ctx) {
  await authorize({}, ctx);
  const row = await db.get('SELECT 1 AS ok');
  const escaped = escapeHtml('<probe>&');
  if (row?.ok !== 1 || escaped !== '&lt;probe&gt;&amp;') throw new Error('Live smoke assertion failed');
  return { moduleLoad: true, sqlite: true, nonMoney: true };
}
`
}

function renderMigrationEndpoint(exports) {
  return `import { db, EndpointError } from 'sdk';
import authorize from './gramblocks_live_auth.js';

const expected = ${JSON.stringify(exports.map(({ table }) => table))};

export default async function gramblocksLiveMigration(input, ctx) {
  await authorize({}, ctx);
  const actor = { ':actor_id': ctx.initData.user.id };
  if (input?.action === 'seed') {
    await db.run(
      'INSERT INTO gb_live_migration_probe (actor_id, marker) VALUES (:actor_id, 1) ON CONFLICT(actor_id) DO NOTHING',
      actor,
    );
  } else if (input?.action !== 'check') {
    throw new EndpointError('Choose seed or check', { code: 'BAD_ACTION' });
  }
  const row = await db.get('SELECT marker FROM gb_live_migration_probe WHERE actor_id = :actor_id', actor);
  const tables = await db.all("SELECT name FROM sqlite_schema WHERE type = 'table'");
  const names = new Set(tables.map(({ name }) => name));
  return { sentinelPresent: row?.marker === 1, catalogueTableCount: expected.filter((name) => names.has(name)).length };
}
`
}

function renderMiniAppHtml() {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>GramBlocks live probe</title>
    <script src="https://telegram.org/js/telegram-web-app.js"></script>
    <style>
      :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
      body { margin: 1.25rem; line-height: 1.4; }
      button { margin-right: 0.5rem; margin-bottom: 0.5rem; }
      pre { white-space: pre-wrap; word-break: break-word; }
    </style>
  </head>
  <body>
    <h1>GramBlocks live probe</h1>
    <p>Calls platform Serverless RPC only. Responses must never include user PII.</p>
    <p>
      <button type="button" id="probe-ok">Probe auth</button>
      <button type="button" id="probe-owner">Probe bad owner</button>
    </p>
    <pre id="out">Ready.</pre>
    <script type="module" src="./app.js"></script>
  </body>
</html>
`
}

function renderMiniAppScript() {
  return `/* global Telegram */
const out = document.getElementById('out');

function setOut(value) {
  out.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function callAuth(input) {
  const webApp = globalThis.Telegram?.WebApp;
  if (!webApp?.Serverless || typeof webApp.Serverless.call !== 'function') {
    return Promise.reject(new Error('Telegram.WebApp.Serverless.call is unavailable'));
  }
  return new Promise((resolve, reject) => {
    const args = input === undefined
      ? ['gramblocks_live_auth', (err, result) => (err ? reject(err) : resolve(result))]
      : ['gramblocks_live_auth', input, (err, result) => (err ? reject(err) : resolve(result))];
    webApp.Serverless.call(...args);
  });
}

document.getElementById('probe-ok')?.addEventListener('click', async () => {
  try {
    setOut(await callAuth({}));
  } catch (err) {
    setOut({ error: true, message: String(err?.description || err?.message || err) });
  }
});

document.getElementById('probe-owner')?.addEventListener('click', async () => {
  try {
    // Deliberately mismatched owner claim — server must scope to initData.user.id.
    setOut(await callAuth({ resourceOwnerId: 1 }));
  } catch (err) {
    setOut({ error: true, message: String(err?.description || err?.message || err) });
  }
});

try {
  globalThis.Telegram?.WebApp?.ready?.();
} catch {
  // Outside Telegram the official script may be absent; the page still loads for static checks.
}
`
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {string} flag
 */
function requireValue(argv, index, flag) {
  const value = argv[index]
  if (value == null || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`)
  }
  return value
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const parsed = parsePrepareLiveArgs(process.argv.slice(2))
    if (parsed.help) {
      process.stdout.write(helpText())
      process.exitCode = 0
    } else {
      await prepareLiveProject({
        ...parsed.options,
        stdout: process.stdout,
        stderr: process.stderr,
      })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`error: ${message}\n`)
    process.exitCode = 1
  }
}
