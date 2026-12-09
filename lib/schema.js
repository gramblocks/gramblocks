import { posix } from 'node:path'

const schemaFilename = /(?:[._-]schema)\.js$/
const tableDeclaration = /^export\s+const\s+(gb[A-Za-z0-9_]+)\s*=\s*table\s*\(\s*['"](gb_[a-z0-9_]+)['"]/gm

export function isSchemaModulePath(path) {
  return path.startsWith('tgcloud/lib/gramblocks/') && schemaFilename.test(path)
}

/** List the registry's direct table declarations as imports from tgcloud/schema.js. */
export function collectSchemaTableExports(files) {
  const exports = []
  const symbols = new Set()
  const tables = new Set()

  for (const file of files) {
    if (!isSchemaModulePath(file.path)) continue
    const from = './' + posix.relative('tgcloud', file.path)
    for (const [, symbol, table] of file.content.matchAll(tableDeclaration)) {
      if (symbols.has(symbol)) throw new Error(`Duplicate schema export ${symbol} in ${file.path}`)
      if (tables.has(table)) throw new Error(`Duplicate table ${table} in ${file.path}`)
      symbols.add(symbol)
      tables.add(table)
      exports.push({ symbol, table, from })
    }
  }

  return exports.sort((a, b) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
}
