#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { indexSnapshot } from '../lib/registry.js'
import { listRecipes } from '../lib/recipes.js'
import { buildRegistry } from './build-registry.mjs'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/

const EXPECTED_TARBALL_ENTRIES = [
  'package/AGENTS.md',
  'package/LICENSE',
  'package/README.md',
  'package/bin/gramblocks.js',
  'package/dist/registry.json',
  'package/fixtures/starter/tgcloud/handlers/callback_query.js',
  'package/fixtures/starter/tgcloud/handlers/message.js',
  'package/fixtures/starter/tgcloud/lib/help-menu.js',
  'package/fixtures/starter/tgcloud/tasks/sync_commands.js',
  'package/lib/cli/index.js',
  'package/lib/registry.js',
  'package/package.json',
]

const EXPECTED_BRAND_ASSETS = [
  { name: 'avatar.png', kind: 'png', width: 512, height: 512 },
  { name: 'social-preview.png', kind: 'png', width: 1200, height: 630 },
  { name: 'favicon.svg', kind: 'svg' },
  { name: 'logo-mark.svg', kind: 'svg' },
  { name: 'logo-wordmark.svg', kind: 'svg' },
]

const EXPECTED_FONT_ASSETS = [
  'OFL.txt',
  'hanken-grotesk-latin.woff2',
  'hanken-grotesk-latin-ext.woff2',
]

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function execText(command, args, { cwd, env } = {}) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: process.platform === 'win32' && command === 'npm',
  })
}

function offlineNpmEnv(extra = {}) {
  const env = {
    ...process.env,
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    ...extra,
  }
  // An outer npm exec may select a package of its own (for example node@22).
  // The rehearsal's nested npx must resolve only the CLI in the fixture.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_package') delete env[key]
  }
  return env
}

export function parsePngDimensions(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length >= 24, 'PNG file is truncated')
  assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), 'Invalid PNG signature')
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR', 'Missing PNG IHDR chunk')
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  }
}

export function validateSvgAsset(bytes, name) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  assert.match(text.trimStart(), /^<svg\b[^>]*>/, `${name} must start with <svg>`)
  assert.match(text, /<\/svg>\s*$/, `${name} must end with </svg>`)
  assert.doesNotMatch(
    text,
    /<(?:image|script|iframe|foreignObject)\b|href\s*=\s*["']https?:|@import\s+url/i,
    `${name} must not reference external resources or active elements`,
  )
}

export function extractLocalHtmlRefs(html) {
  const refs = []
  const patterns = [
    /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi,
    /<meta\b[^>]*\bproperty\s*=\s*["']og:image["'][^>]*\bcontent\s*=\s*["']([^"']+)["']/gi,
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bproperty\s*=\s*["']og:image["']/gi,
  ]
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const target = match[1]
      if (!target) continue
      if (/^(?:https?:|mailto:|tel:|data:|javascript:|#)/i.test(target)) continue
      refs.push(target)
    }
  }
  return refs
}

export function validateRelativeSiteRefs(html, pageRelPosix, existingFiles) {
  const pageDir = posix.dirname(pageRelPosix)
  const refs = extractLocalHtmlRefs(html)
  for (const ref of refs) {
    assert.ok(!ref.startsWith('/'), `Root-absolute reference ${ref} in ${pageRelPosix} breaks subpath hosting`)
    const clean = ref.split('#')[0].split('?')[0]
    if (!clean) continue
    const resolved = posix.normalize(posix.join(pageDir === '.' ? '' : pageDir, clean))
    assert.ok(!resolved.startsWith('..'), `Reference ${ref} in ${pageRelPosix} escapes site root`)
    assert.ok(existingFiles.has(resolved), `Broken relative reference ${ref} -> ${resolved} in ${pageRelPosix}`)
  }
  return refs.length
}

function readGitHead(rootDir) {
  try {
    return execText('git', ['rev-parse', '--short', 'HEAD'], { cwd: rootDir }).trim()
  } catch {
    return null
  }
}

async function validatePackageManifest(rootDir) {
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@gramblocks/cli', 'Expected scoped package name @gramblocks/cli')
  assert.match(pkg.version ?? '', SEMVER_PATTERN, 'Expected valid semver version')
  assert.notEqual(pkg.private, true, 'Public package must permit npm publication')
  assert.equal(pkg.publishConfig?.access, 'public', 'Expected public npm scope access')
  assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/', 'Expected the public npm registry')
  assert.equal(pkg.type, 'module', 'Expected ESM package type')
  assert.equal(pkg.license, 'MIT', 'Expected MIT license')
  assert.equal(pkg.repository, 'github:gramblocks/gramblocks', 'Expected github:gramblocks/gramblocks repository')
  assert.equal(pkg.bin?.gramblocks, 'bin/gramblocks.js', 'Expected bin.gramblocks -> bin/gramblocks.js')
  assert.ok(pkg.engines?.node, 'Expected engines.node constraint')
  for (const entry of ['bin/', 'lib/', 'dist/registry.json']) {
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes(entry), `package.json files missing ${entry}`)
  }
  for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const map = pkg[depField]
    assert.ok(!map || Object.keys(map).length === 0, `Expected zero runtime ${depField}`)
  }

  const license = await readFile(join(rootDir, 'LICENSE'), 'utf8')
  assert.match(license, /MIT License/i, 'LICENSE must contain MIT License text')
  const readme = await readFile(join(rootDir, 'README.md'), 'utf8')
  assert.ok(readme.trim().length > 0, 'README.md must be non-empty')

  return {
    name: pkg.name,
    version: pkg.version,
    publishAccess: pkg.publishConfig.access,
    license: pkg.license,
    repository: pkg.repository,
    nodeEngine: pkg.engines.node,
    bin: pkg.bin,
    files: pkg.files,
  }
}

export function parsePackMetadata(rawOutput, expectedName, expectedVersion) {
  const trimmed = String(rawOutput ?? '').trim()
  const jsonStart = trimmed.startsWith('[') ? 0 : trimmed.indexOf('\n[') + 1
  const candidate = jsonStart > 0 || trimmed.startsWith('[') ? trimmed.slice(jsonStart) : trimmed
  const parsed = JSON.parse(candidate)
  const item = Array.isArray(parsed) ? parsed[0] : parsed
  assert.ok(item && item.filename, 'npm pack --json did not return pack metadata')
  assert.equal(item.name, expectedName)
  assert.equal(item.version, expectedVersion)
  return item
}

async function validateTarball({ rootDir, pkg, packDir, snapshotBytes }) {
  const rawPack = execText('npm', ['pack', '--json', '--silent', '--pack-destination', packDir], {
    cwd: rootDir,
    env: offlineNpmEnv(),
  })
  const packMeta = parsePackMetadata(rawPack, pkg.name, pkg.version)
  const tarballPath = join(packDir, packMeta.filename)
  const tarballBytes = await readFile(tarballPath)

  const tarEntries = execText('tar', ['-tf', tarballPath], { cwd: rootDir })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const required of EXPECTED_TARBALL_ENTRIES) {
    assert.ok(tarEntries.includes(required), `Tarball missing required entry ${required}`)
  }
  for (const entry of tarEntries) {
    const sourceFile = /^package\/(?:bin|lib)\/(?:[a-z\d][\w.-]*\/)*[a-z\d][\w.-]*\.js$/i.test(entry)
    assert.ok(sourceFile || EXPECTED_TARBALL_ENTRIES.includes(entry), `Tarball contains unexpected entry ${entry}`)
  }

  const packedPkgRaw = execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], {
    cwd: rootDir,
    encoding: 'utf8',
  })
  const packedPkg = JSON.parse(packedPkgRaw)
  assert.equal(packedPkg.name, pkg.name)
  assert.equal(packedPkg.version, pkg.version)
  assert.notEqual(packedPkg.private, true, 'Packed package must permit npm publication')
  assert.equal(packedPkg.publishConfig?.access, pkg.publishAccess)
  assert.equal(packedPkg.publishConfig?.registry, 'https://registry.npmjs.org/')

  const packedSnapshotBytes = execFileSync('tar', ['-xOf', tarballPath, 'package/dist/registry.json'], {
    cwd: rootDir,
    maxBuffer: snapshotBytes.length + 1,
  })
  assert.ok(packedSnapshotBytes.equals(snapshotBytes), 'Tarball dist/registry.json must match local dist/registry.json')

  return {
    tarballPath,
    filename: packMeta.filename,
    bytes: tarballBytes.length,
    sha256: sha256Hex(tarballBytes),
    integrity: packMeta.integrity ?? null,
    entryCount: tarEntries.length,
  }
}

async function validateFixtureInstall({ fixtureDir, tarballPath, pkg, snapshot }) {
  await mkdir(join(fixtureDir, 'tgcloud/handlers'), { recursive: true })
  const sentinelHandler = 'export default async function message() { return { ok: true } }\n'
  const sentinelSchema = 'export const existingAppTable = { table: "app_state" }\n'
  await writeFile(
    join(fixtureDir, 'package.json'),
    JSON.stringify({ name: 'tgcloud-release-fixture', private: true, type: 'module' }, null, 2) + '\n',
  )
  await writeFile(join(fixtureDir, 'tgcloud.jsonc'), '{}\n')
  await writeFile(join(fixtureDir, 'tgcloud/handlers/message.js'), sentinelHandler)
  await writeFile(join(fixtureDir, 'tgcloud/schema.js'), sentinelSchema)

  execText('npm', ['install', '--offline', '--no-audit', '--no-fund', '--save-dev', tarballPath], {
    cwd: fixtureDir,
    env: offlineNpmEnv(),
  })

  const installedPkg = JSON.parse(
    await readFile(join(fixtureDir, 'node_modules/@gramblocks/cli/package.json'), 'utf8'),
  )
  assert.equal(installedPkg.name, pkg.name)
  assert.equal(installedPkg.version, pkg.version)
  assert.ok(lstatSync(join(fixtureDir, 'node_modules/.bin/gramblocks')), 'Installed CLI binary link missing')

  const runInstalled = (args) =>
    execText('npx', ['--no', '--', 'gramblocks', ...args], {
      cwd: fixtureDir,
      env: offlineNpmEnv(),
    })

  const versionOut = runInstalled(['--version']).trim()
  assert.equal(versionOut, pkg.version, `Installed CLI --version mismatch: ${versionOut}`)

  const listed = JSON.parse(runInstalled(['list', '--json']))
  assert.equal(listed.blocks.length, snapshot.blocks.length, 'Installed CLI list count mismatch')

  const recipes = JSON.parse(runInstalled(['recipes', '--json'])).recipes
  assert.deepEqual(recipes, listRecipes(indexSnapshot(snapshot)))
  const starter = recipes.find(recipe => recipe.id === 'starter')
  assert.ok(starter)
  const recipePreview = JSON.parse(runInstalled(['add', '@starter', '--dry-run', '--json']))
  assert.deepEqual(recipePreview.plan, starter.plan)
  assert.deepEqual(recipePreview.schemaExports, starter.schemaExports)
  const support = recipes.find(recipe => recipe.id === 'support')
  const supportPreview = JSON.parse(runInstalled(['add', '@support', '--dry-run', '--json']))
  assert.ok(support.schemaExports.length > 0)
  assert.deepEqual(supportPreview.schemaExports, support.schemaExports)

  const viewed = JSON.parse(runInstalled(['view', 'stars-checkout-bridge', '--json']))
  assert.equal(viewed.id, 'stars-checkout-bridge')
  assert.ok(Array.isArray(viewed.files) && viewed.files.length > 0)
  assert.ok(viewed.files.every(file => !file.path.startsWith('tgcloud/endpoints/')))
  assert.ok(viewed.schemaExports.some(item => item.symbol === 'gbStarsOrders'))

  const dryRun = JSON.parse(runInstalled(['add', 'inline-menu', '--dry-run', '--json']))
  assert.equal(dryRun.ok, true)
  assert.equal(dryRun.dryRun, true)
  await assert.rejects(readFile(join(fixtureDir, '.gramblocks-lock.json')), { code: 'ENOENT' })

  const allIds = snapshot.blocks.map((block) => block.id)
  const installedAll = JSON.parse(runInstalled(['add', ...allIds, '--json']))
  assert.equal(installedAll.ok, true, 'Failed to install full snapshot from packed tarball')
  assert.equal(installedAll.plan.length, snapshot.blocks.length)

  const totalFiles = snapshot.blocks.reduce((sum, block) => sum + block.files.length, 0)
  assert.equal(installedAll.wrote.length, totalFiles, 'Installed file count mismatch')

  for (const block of snapshot.blocks) {
    for (const file of block.files) {
      const actual = await readFile(join(fixtureDir, file.path), 'utf8')
      assert.equal(actual, file.content, `Installed file mismatch for ${file.path}`)
    }
  }

  assert.equal(await readFile(join(fixtureDir, 'tgcloud/handlers/message.js'), 'utf8'), sentinelHandler)
  assert.equal(await readFile(join(fixtureDir, 'tgcloud/schema.js'), 'utf8'), sentinelSchema)

  const lock = JSON.parse(await readFile(join(fixtureDir, '.gramblocks-lock.json'), 'utf8'))
  assert.equal(Object.keys(lock.blocks).length, snapshot.blocks.length)

  const status = JSON.parse(runInstalled(['status', '--json']))
  assert.equal(status.blocks.length, snapshot.blocks.length)
  assert.ok(status.blocks.every((block) => block.status === 'ok'), 'Expected all installed blocks status=ok')

  const repeatAdd = JSON.parse(runInstalled(['add', ...allIds, '--json']))
  assert.equal(repeatAdd.ok, true)
  assert.equal(repeatAdd.wrote.length, 0, 'Repeat add must be idempotent')

  return {
    installedCliVersion: versionOut,
    blocksInstalled: allIds.length,
    filesWritten: installedAll.wrote.length,
    idempotentSecondPass: repeatAdd.wrote.length === 0,
    preservedExistingFiles: ['tgcloud/handlers/message.js', 'tgcloud/schema.js'],
  }
}

async function validateSiteConsistency({ rootDir, siteOutDir, snapshotPath, snapshotBytes, snapshot }) {
  const args = [join(rootDir, 'site/build.mjs'), '--registry', snapshotPath, '--out', siteOutDir]
  execText(process.execPath, [...args, '--site-base='], {
    cwd: rootDir,
  })

  const siteRegistryBytes = await readFile(join(siteOutDir, 'registry.json'))
  assert.ok(siteRegistryBytes.equals(snapshotBytes), 'Site registry.json must match dist/registry.json byte-for-byte')
  const siteRecipes = JSON.parse(await readFile(join(siteOutDir, 'recipes.json'), 'utf8'))
  assert.deepEqual(siteRecipes.recipes, listRecipes(indexSnapshot(snapshot)))
  const agentGuide = await readFile(join(siteOutDir, 'llms.txt'), 'utf8')
  assert.match(agentGuide, /recipes\.json/)
  assert.match(agentGuide, /recipes --json/)

  const existingFiles = new Set([
    'index.html',
    'registry.json',
    'recipes.json',
    'llms.txt',
    'blocks/index.html',
    'assets/site.css',
    'assets/site.js',
    'assets/callback-router.js',
    ...EXPECTED_BRAND_ASSETS.map((a) => `assets/brand/${a.name}`),
    ...EXPECTED_FONT_ASSETS.map((f) => `assets/fonts/${f}`),
  ])
  for (const block of snapshot.blocks) {
    existingFiles.add(`blocks/${block.id}/index.html`)
    existingFiles.add(`blocks/${block.id}/source.json`)
  }

  for (const rel of existingFiles) {
    assert.ok(lstatSync(join(siteOutDir, rel)).isFile(), `Missing site artifact ${rel}`)
  }

  const indexHtml = await readFile(join(siteOutDir, 'index.html'), 'utf8')
  const embeddedMatch = indexHtml.match(/<script id="registry-snapshot" type="application\/json">([\s\S]*?)<\/script>/)
  assert.ok(embeddedMatch, 'index.html missing embedded #registry-snapshot payload')
  const embedded = JSON.parse(embeddedMatch[1])
  assert.equal(embedded.schemaVersion, snapshot.schemaVersion)
  assert.equal(embedded.blocks.length, snapshot.blocks.length)
  for (let i = 0; i < snapshot.blocks.length; i += 1) {
    const expected = snapshot.blocks[i]
    const actual = embedded.blocks[i]
    assert.equal(actual.id, expected.id)
    assert.equal(actual.version, expected.version)
    assert.deepEqual(actual.dependencies, [...expected.dependencies].sort())
    assert.deepEqual(
      actual.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
      expected.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
    )
  }

  assert.ok(indexHtml.includes('npm install -D @gramblocks/cli'), 'Site must document the public npm install command')
  assert.match(indexHtml, /<meta property="og:image" content="\.\/assets\/brand\/social-preview\.png">/)

  const callbackSource = snapshot.blocks
    .find((block) => block.id === 'callback-router')
    ?.files.find((file) => file.path === 'tgcloud/lib/gramblocks/callback-router.js')?.content
  assert.ok(callbackSource, 'callback-router block source missing')
  assert.equal(await readFile(join(siteOutDir, 'assets/callback-router.js'), 'utf8'), callbackSource)

  let checkedLinks = validateRelativeSiteRefs(indexHtml, 'index.html', existingFiles)
  const blocksIndexHtml = await readFile(join(siteOutDir, 'blocks/index.html'), 'utf8')
  checkedLinks += validateRelativeSiteRefs(blocksIndexHtml, 'blocks/index.html', existingFiles)

  for (const block of snapshot.blocks) {
    const pageRel = `blocks/${block.id}/index.html`
    const pageHtml = await readFile(join(siteOutDir, pageRel), 'utf8')
    assert.match(pageHtml, new RegExp(`<code>${block.id}</code>`))
    assert.match(pageHtml, /<meta property="og:image" content="\.\.\/\.\.\/assets\/brand\/social-preview\.png">/)
    for (const file of block.files) {
      assert.ok(pageHtml.includes(file.sha256), `Block page ${pageRel} missing file digest ${file.sha256}`)
    }
    checkedLinks += validateRelativeSiteRefs(pageHtml, pageRel, existingFiles)

    const sourceJson = JSON.parse(await readFile(join(siteOutDir, `blocks/${block.id}/source.json`), 'utf8'))
    assert.deepEqual(sourceJson, block.files.map((f) => f.content), `source.json mismatch for ${block.id}`)
  }

  const base = 'https://gramblocks.example/project'
  execText(process.execPath, [...args, '--site-base', base], { cwd: rootDir })
  const canonical = await readFile(join(siteOutDir, 'blocks', snapshot.blocks[0].id, 'index.html'), 'utf8')
  assert.ok(canonical.includes(`<link rel="canonical" href="${base}/blocks/${snapshot.blocks[0].id}/">`))
  assert.ok(canonical.includes(`<meta property="og:image" content="${base}/assets/brand/social-preview.png">`))
  assert.ok(canonical.includes('href="../../assets/site.css"'), 'Canonical metadata must preserve relative navigation')

  return {
    pagesChecked: snapshot.blocks.length + 2,
    relativeRefsChecked: checkedLinks,
    registryBytesMatched: true,
    subpathSafe: true,
  }
}

async function validateBrandAssets({ rootDir, siteOutDir }) {
  const brandReport = {}
  for (const asset of EXPECTED_BRAND_ASSETS) {
    const srcBytes = await readFile(join(rootDir, 'site/assets/brand', asset.name))
    const builtBytes = await readFile(join(siteOutDir, 'assets/brand', asset.name))
    assert.ok(srcBytes.length > 0, `Empty brand asset ${asset.name}`)
    assert.ok(builtBytes.equals(srcBytes), `Built brand asset ${asset.name} drifted from source`)

    const entry = { bytes: srcBytes.length, sha256: sha256Hex(srcBytes) }
    if (asset.kind === 'png') {
      const dims = parsePngDimensions(srcBytes)
      assert.equal(dims.width, asset.width, `${asset.name} width expected ${asset.width}, got ${dims.width}`)
      assert.equal(dims.height, asset.height, `${asset.name} height expected ${asset.height}, got ${dims.height}`)
      entry.width = dims.width
      entry.height = dims.height
    } else {
      validateSvgAsset(srcBytes, asset.name)
    }
    brandReport[asset.name] = entry
  }

  const fontReport = {}
  for (const font of EXPECTED_FONT_ASSETS) {
    const srcBytes = await readFile(join(rootDir, 'site/assets/fonts', font))
    const builtBytes = await readFile(join(siteOutDir, 'assets/fonts', font))
    assert.ok(srcBytes.length > 0, `Empty font asset ${font}`)
    assert.ok(builtBytes.equals(srcBytes), `Built font asset ${font} drifted from source`)
    fontReport[font] = { bytes: srcBytes.length, sha256: sha256Hex(srcBytes) }
  }

  return { brand: brandReport, fonts: fontReport }
}

export async function runReleaseCheck({ rootDir = DEFAULT_ROOT } = {}) {
  const resolvedRoot = resolve(rootDir)
  const pkg = await validatePackageManifest(resolvedRoot)

  const scratch = await mkdtemp(join(tmpdir(), 'gramblocks-release-check-'))
  const packDir = join(scratch, 'pack')
  const fixtureDir = join(scratch, 'fixture')
  const siteOutDir = join(scratch, 'site')

  try {
    await mkdir(packDir, { recursive: true })
    await mkdir(fixtureDir, { recursive: true })

    // Run deterministic registry build first so dist/registry.json exists, then verify tarball matches it.
    const expectedSnapshot = await buildRegistry(join(resolvedRoot, 'registry'))
    const snapshotPath = join(resolvedRoot, 'dist/registry.json')
    await mkdir(dirname(snapshotPath), { recursive: true })
    const expectedText = JSON.stringify(expectedSnapshot, null, 2) + '\n'
    await writeFile(snapshotPath, expectedText)

    const tarball = await validateTarball({
      rootDir: resolvedRoot,
      pkg,
      packDir,
      snapshotBytes: Buffer.from(expectedText, 'utf8'),
    })

    const snapshotBytes = await readFile(snapshotPath)
    const snapshot = JSON.parse(snapshotBytes.toString('utf8'))
    assert.deepEqual(snapshot, expectedSnapshot, 'dist/registry.json must match buildRegistry() output')
    indexSnapshot(snapshot)

    const categories = {}
    const verification = {}
    let fileCount = 0
    for (const block of snapshot.blocks) {
      categories[block.category] = (categories[block.category] ?? 0) + 1
      fileCount += block.files.length
      for (const tier of block.verification) {
        verification[tier] = (verification[tier] ?? 0) + 1
      }
    }

    const fixtureInstall = await validateFixtureInstall({
      fixtureDir,
      tarballPath: tarball.tarballPath,
      pkg,
      snapshot,
    })

    const site = await validateSiteConsistency({
      rootDir: resolvedRoot,
      siteOutDir,
      snapshotPath,
      snapshotBytes,
      snapshot,
    })

    const assets = await validateBrandAssets({
      rootDir: resolvedRoot,
      siteOutDir,
    })

    return {
      ok: true,
      offlineOnly: true,
      commit: readGitHead(resolvedRoot),
      package: pkg,
      registry: {
        schemaVersion: snapshot.schemaVersion,
        blocks: snapshot.blocks.length,
        files: fileCount,
        bytes: snapshotBytes.length,
        gzipBytes: gzipSync(snapshotBytes).length,
        sha256: sha256Hex(snapshotBytes),
        categories,
        verification,
      },
      tarball: {
        filename: tarball.filename,
        bytes: tarball.bytes,
        sha256: tarball.sha256,
        integrity: tarball.integrity,
        entryCount: tarball.entryCount,
      },
      fixtureInstall,
      site,
      assets,
      limitations: [
        'Offline rehearsal only: no npm publish, no network dry run, no visibility change, and no Pages deploy performed.',
        'Telegram Serverless live execution and real Stars transactions remain unverified (live tier count: 0).',
      ],
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function formatHumanSummary(report) {
  const lines = [
    `GramBlocks offline release check: PASS`,
    `commit: ${report.commit ?? 'unknown'}`,
    `package: ${report.package.name}@${report.package.version} (access=${report.package.publishAccess}, license=${report.package.license})`,
    `registry: ${report.registry.blocks} blocks, ${report.registry.files} files, ${report.registry.bytes} B (${report.registry.gzipBytes} B gzip), sha256:${report.registry.sha256.slice(0, 12)}`,
    `tarball: ${report.tarball.filename} (${report.tarball.bytes} B, ${report.tarball.entryCount} entries, sha256:${report.tarball.sha256.slice(0, 12)})`,
    `fixture: installed ${report.fixtureInstall.blocksInstalled} blocks (${report.fixtureInstall.filesWritten} files), idempotent=${report.fixtureInstall.idempotentSecondPass}`,
    `site: ${report.site.pagesChecked} pages, ${report.site.relativeRefsChecked} relative refs verified, subpathSafe=${report.site.subpathSafe}`,
    `brand: social-preview.png=${report.assets.brand['social-preview.png'].bytes} B (${report.assets.brand['social-preview.png'].width}x${report.assets.brand['social-preview.png'].height}), avatar.png=${report.assets.brand['avatar.png'].bytes} B (${report.assets.brand['avatar.png'].width}x${report.assets.brand['avatar.png'].height})`,
    `limitations:`,
    ...report.limitations.map((item) => `  - ${item}`),
  ]
  return lines.join('\n') + '\n'
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const wantsJson = args.includes('--json')
  try {
    const report = await runReleaseCheck()
    if (wantsJson) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    } else {
      process.stdout.write(formatHumanSummary(report))
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (wantsJson) {
      process.stdout.write(JSON.stringify({ ok: false, error: message }, null, 2) + '\n')
    } else {
      process.stderr.write(`GramBlocks offline release check: FAIL\n${message}\n`)
    }
    process.exitCode = 1
  }
}
