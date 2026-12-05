import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

test('browser modules compose without backend imports or Node globals', async () => {
  const context = createContext({ TextEncoder, TextDecoder, URL, URLSearchParams }, {
    name: 'Mini App source modules', codeGeneration: { strings: false, wasm: false },
  })
  const modules = new Map()
  const allowed = new Map()
  for (const block of blocks.values()) {
    const dependencies = resolveBlocks(blocks, [block.id]).flatMap((item) => item.files.map((file) => file.path))
    for (const file of block.files) {
      if (!file.path.startsWith('gramblocks-web/')) continue
      modules.set(file.path, new SourceTextModule(file.content, { context, identifier: file.path }))
      allowed.set(file.path, new Set(dependencies))
    }
  }
  assert.ok(modules.size > 0)
  const entry = new SourceTextModule(
    [...modules.keys()].map((path) => `import ${JSON.stringify(path)}`).join('\n'),
    { context, identifier: 'browser-entry' },
  )
  await entry.link((specifier, importer) => {
    if (importer === entry) return modules.get(specifier)
    assert.match(specifier, /^\.{1,2}\/.*\.js$/)
    const path = posix.normalize(posix.join(posix.dirname(importer.identifier), specifier))
    assert.ok(modules.has(path) && allowed.get(importer.identifier).has(path), `Undeclared browser import ${path}`)
    return modules.get(path)
  })
  await entry.evaluate({ timeout: 2_000 })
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
  const schemaLocations = new Map()
  for (const id of files.keys()) {
    for (const [name, value] of Object.entries(modules.get(id).namespace)) {
      if (!value?.__table) continue
      assert.match(value.__table, /^gb_/)
      assert.ok(!tables.has(value.__table) || tables.get(value.__table) === value, `Duplicate table ${value.__table}`)
      assert.ok(!schemaExports.has(name) || schemaExports.get(name) === value, `Duplicate schema export ${name}`)
      tables.set(value.__table, value)
      schemaExports.set(name, value)
      if (/(?:[._-]schema)\.js$/.test(id)) schemaLocations.set(name, id)
    }
  }
  assert.ok(tables.size > 0, 'expected a populated composed schema')
  assert.equal(schemaLocations.size, schemaExports.size)
  const schema = new SourceTextModule(
    [...schemaLocations].map(([name, id]) => `export { ${name} } from ${JSON.stringify(id)}`).join('\n'),
    { context, identifier: 'tgcloud/schema.js' },
  )
  await schema.link((id) => modules.get(id))
  await schema.evaluate()
  assert.deepEqual(Object.keys(schema.namespace).sort(), [...schemaExports.keys()].sort())

  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    for (const table of Object.values(schema.namespace)) applyDeclaredSchema(db, table)
    const installed = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    assert.deepEqual(installed.map(({ name }) => name).sort(), [...tables.keys()].sort())
    db.exec('CREATE TABLE gb_migration_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare('INSERT INTO gb_migration_probe VALUES (?, ?)').run(1, 'preserve')
    db.exec('ALTER TABLE gb_migration_probe ADD COLUMN revised INTEGER DEFAULT 0 NOT NULL')
    assert.equal(db.prepare('SELECT value FROM gb_migration_probe WHERE id = 1').get().value, 'preserve')
    assert.equal(db.prepare('SELECT revised FROM gb_migration_probe WHERE id = 1').get().revised, 0)
  } finally {
    db.close()
  }

})

// Execute the declarations on local SQLite to catch duplicate names, illegal
// column combinations and malformed indexes. Telegram's migrator is exercised separately.
function applyDeclaredSchema(db, table) {
  const quote = (identifier) => {
    assert.match(identifier, /^[a-z][a-z0-9_]*$/i)
    return `"${identifier}"`
  }
  const types = { integer: 'INTEGER', text: 'TEXT', real: 'REAL', blob: 'BLOB', boolean: 'INTEGER', json: 'TEXT' }
  const fields = Object.values(table.__columns).map((column) => {
    const type = types[column.type]
    assert.ok(type)
    const parts = [quote(column.name), type]
    if (column.pk) parts.push('PRIMARY KEY')
    if (column.pk?.autoIncrement) parts.push('AUTOINCREMENT')
    if (column.notNullable) parts.push('NOT NULL')
    if (column.isUnique) parts.push('UNIQUE')
    if (column.defaultValue !== undefined) {
      const value = column.defaultValue
      assert.ok(typeof value === 'string' || Number.isSafeInteger(value), `unsupported default on ${column.name}`)
      parts.push('DEFAULT', typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value))
    }
    return parts.join(' ')
  })
  const indexes = []
  for (const extra of Object.values(table.__extras)) {
    if (extra.primaryKey) fields.push(`PRIMARY KEY (${extra.primaryKey.map(({ name }) => quote(name)).join(', ')})`)
    else {
      assert.ok(extra.name && extra.columns?.length, `unsupported extra on ${table.__table}`)
      indexes.push(extra)
    }
  }
  const name = quote(table.__table)
  db.exec(`CREATE TABLE ${name} (${fields.join(', ')})`)
  for (const index of indexes) {
    const columns = index.columns.map(({ name }) => quote(name)).join(', ')
    db.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${name} (${columns})`)
  }
}
