import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { indexSnapshot, schemaVersion, sha256, validDestination, validId, validateManifest } from '../lib/registry.js'
import { collectSchemaTableExports } from '../lib/schema.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

async function collectFiles(directory, prefix = '') {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name
    const sourceFile = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectFiles(sourceFile, path + '/'))
    } else {
      if (!entry.isFile() || !validDestination(path)) throw new Error(`Unsupported source file ${path}`)
      const bytes = await readFile(sourceFile)
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      files.push({ path, content, sha256: sha256(bytes) })
    }
  }
  return files
}

export async function buildRegistry(directory) {
  const blocks = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validId(entry.name)) throw new Error(`Invalid registry directory entry ${entry.name}`)
    const manifestPath = join(directory, entry.name, 'block.json')
    if (!(await lstat(manifestPath)).isFile()) throw new Error(`Not a regular manifest file: ${manifestPath}`)
    const manifest = validateManifest(JSON.parse(await readFile(manifestPath, 'utf8')), entry.name)
    const filesPath = join(directory, entry.name, 'files')
    if (!(await lstat(filesPath)).isDirectory()) throw new Error(`Not a regular source directory: ${filesPath}`)
    const files = await collectFiles(filesPath)
    files.sort((left, right) => compare(left.path, right.path))
    blocks.push({ ...manifest, files })
  }
  blocks.sort((left, right) => compare(left.id, right.id))
  const snapshot = { schemaVersion, blocks }
  indexSnapshot(snapshot)
  collectSchemaTableExports(blocks.flatMap(block => block.files))
  return snapshot
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const snapshot = await buildRegistry(join(root, 'registry'))
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist', 'registry.json'), JSON.stringify(snapshot, null, 2) + '\n')
  console.log(`Built registry with ${snapshot.blocks.length} blocks.`)
}
