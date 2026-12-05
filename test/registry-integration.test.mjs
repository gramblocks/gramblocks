import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm'
import { run } from '../lib/cli/index.js'
import { indexSnapshot, resolveBlocks } from '../lib/registry.js'
import { buildRegistry } from '../scripts/build-registry.mjs'
import * as sdkDb from './helpers/sdk-db-mock.mjs'

const snapshot = JSON.parse(await readFile(new URL('../dist/registry.json', import.meta.url), 'utf8'))
const blocks = indexSnapshot(snapshot)
const quiet = { write() {} }

function runCli(project, ...argv) {
  return run({ argv, cwd: project, registry: snapshot, stdout: quiet, stderr: quiet, exit: false })
}

test('registry is reproducible and installs beside existing project files', async (t) => {
  const generated = await buildRegistry(fileURLToPath(new URL('../registry/', import.meta.url)))
  assert.deepEqual(generated, snapshot)
  assert.ok(blocks.size > 0)
  const project = await mkdtemp(join(tmpdir(), 'gramblocks-compose-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  await mkdir(join(project, 'tgcloud/handlers'), { recursive: true })
  const existing = {
    'tgcloud/handlers/message.js': 'export default () => ({ handled: true })\n',
    'tgcloud/schema.js': 'export const existing = {}\n',
    'tgcloud.jsonc': '{}\n',
  }
  for (const [file, content] of Object.entries(existing)) await writeFile(join(project, file), content)

  const planned = await runCli(project, 'add', ...blocks.keys(), '--dry-run')
  assert.equal(planned.exitCode, 0)
  assert.equal(planned.result.wrote.length, 0)
  await assert.rejects(readFile(join(project, '.gramblocks-lock.json')), { code: 'ENOENT' })

  const added = await runCli(project, 'add', ...blocks.keys())
  assert.equal(added.exitCode, 0, JSON.stringify(added.result))
  for (const block of blocks.values()) {
    for (const { path, content } of block.files) assert.equal(await readFile(join(project, path), 'utf8'), content)
  }
  for (const [file, content] of Object.entries(existing)) assert.equal(await readFile(join(project, file), 'utf8'), content)
  const second = await runCli(project, 'add', ...blocks.keys())
  assert.equal(second.exitCode, 0)
  assert.equal(second.result.wrote.length, 0)
  const status = await runCli(project, 'status')
  assert.equal(status.result.blocks.length, blocks.size)
  assert.ok(status.result.blocks.every((block) => block.status === 'ok'))
})

test('deployed modules load together with the Telegram import boundary and no Node globals', async () => {
  const files = new Map()
  const allowedImports = new Map()
  for (const block of blocks.values()) {
    const dependencyFiles = resolveBlocks(blocks, [block.id]).flatMap((item) => item.files.map((file) => file.path))
    const allowed = new Set(dependencyFiles.filter((file) => file.startsWith('tgcloud/')))
    for (const file of block.files) {
      if (!file.path.startsWith('tgcloud/')) continue
      files.set(file.path, file.content)
      allowedImports.set(file.path, allowed)
    }
  }

  const context = createContext({ TextEncoder, TextDecoder }, {
    name: 'Telegram-like module test', codeGeneration: { strings: false, wasm: false },
  })
  const io = () => { throw new Error('SDK I/O during module initialization') }
  const neverIo = new Proxy({}, { get: io })
  class EndpointError extends Error {}
  class BotApiError extends Error {}
  class InputFile {}
  class FormData {}
  const sdk = { db: neverIo, api: neverIo, fetch: io, EndpointError, BotApiError, InputFile, FormData }
  const dbExports = { ...sdkDb }
  for (const op of ['and', 'eq', 'inArray', 'or', 'ne', 'lte', 'gte', 'isNull', 'isNotNull', 'asc', 'desc']) dbExports[op] = io
  const modules = new Map()
  for (const [id, exports] of Object.entries({ 'sdk': sdk, 'sdk/db': dbExports, 'sdk/api': { api: neverIo }, 'sdk/fetch': { fetch: io } })) {
    modules.set(id, new SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value)
    }, { context, identifier: id }))
  }
  for (const [id, source] of files) modules.set(id, new SourceTextModule(source, { context, identifier: id }))
  const main = new SourceTextModule([...files.keys()].map((file) => `import ${JSON.stringify(file)}`).join('\n'), {
    context, identifier: 'compose',
  })
  await main.link((name, from) => {
    if (from.identifier === 'compose') return modules.get(name)
    if (name === 'sdk' || /^sdk\/(?:db|api|fetch)$/.test(name)) return modules.get(name)
    assert.match(name, /^\.{1,2}\/.*\.js$/, `${from.identifier} imports unsupported ${name}`)
    const file = posix.normalize(posix.join(posix.dirname(from.identifier), name))
    assert.ok(allowedImports.get(from.identifier).has(file), `${from.identifier} needs an undeclared dependency on ${file}`)
    return modules.get(file)
  })
  await main.evaluate({ timeout: 2_000 })

  const tables = new Map()
  const schemaExports = new Map()
  for (const id of files.keys()) {
    for (const [name, value] of Object.entries(modules.get(id).namespace)) {
      if (!value?.__table) continue
      assert.match(value.__table, /^gb_/)
      assert.ok(!tables.has(value.__table) || tables.get(value.__table) === value, `Duplicate table ${value.__table}`)
      assert.ok(!schemaExports.has(name) || schemaExports.get(name) === value, `Duplicate schema export ${name}`)
      tables.set(value.__table, value)
      schemaExports.set(name, value)
    }
  }
})
