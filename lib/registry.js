import { createHash } from 'node:crypto'

export const schemaVersion = 1
export const categories = new Set(['bot', 'mini-app', 'payments', 'data', 'community', 'operations'])
const levels = new Set(['local', 'emulation', 'live'])
const idPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const segmentPattern = /^[a-z\d][a-z\d_-]*$/i
const reserved = /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])$/i
const manifestFields = [
  'id', 'name', 'description', 'category', 'version', 'dependencies', 'integration', 'sources', 'verification',
]

export function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

export function validId(value) {
  return typeof value === 'string' && value.length <= 80 && idPattern.test(value)
}

export function validVersion(value) {
  return typeof value === 'string' && value.length <= 40 && versionPattern.test(value)
}

export function validDestination(path) {
  if (typeof path !== 'string' || path.length > 200 || !path.endsWith('.js')) return false
  const parts = path.slice(0, -3).split('/')
  const basename = parts.at(-1).split('.')
  if (reserved.test(basename[0]) || !basename.every(part => segmentPattern.test(part))
    || !parts.slice(0, -1).every(part => segmentPattern.test(part) && !reserved.test(part))) return false
  if (parts[0] === 'gramblocks-web') return parts.length >= 2
  if (parts[0] !== 'tgcloud') return false
  if (parts[1] === 'lib') return parts[2] === 'gramblocks' && parts.length >= 4
  return parts[1] === 'endpoints' && parts.length === 3 && /^gramblocks_[a-z0-9_]+$/.test(parts[2])
}

function nonemptyString(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim() === value && value.length > 0
}

function httpsSource(value) {
  if (!nonemptyString(value, 2_000)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

function arrayOf(value, check, { min = 0, max = 100 } = {}) {
  return Array.isArray(value) && value.length >= min && value.length <= max
    && value.every(check) && new Set(value).size === value.length
}

export function validateManifest(block, directoryId, { snapshot = false } = {}) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) throw new Error('Expected a block object')
  const fields = snapshot ? [...manifestFields, 'files'] : manifestFields
  for (const key of Object.keys(block)) {
    if (!fields.includes(key)) throw new Error(`Unexpected field ${key}`)
  }
  const checks = {
    id: validId(block.id) && block.id === directoryId,
    name: nonemptyString(block.name, 120),
    description: nonemptyString(block.description, 500),
    category: categories.has(block.category),
    version: validVersion(block.version),
    dependencies: arrayOf(block.dependencies, validId),
    integration: arrayOf(block.integration, value => nonemptyString(value, 4_000), { min: 1 }),
    sources: arrayOf(block.sources, httpsSource, { min: 1 }),
    verification: arrayOf(block.verification, value => levels.has(value), { min: 1, max: 3 }),
  }
  for (const [field, valid] of Object.entries(checks)) {
    if (!valid) throw new Error(`Invalid ${field} for block ${directoryId}`)
  }
  return Object.fromEntries(manifestFields.map(field => [field, block[field]]))
}

export function indexSnapshot(snapshot) {
  if (!snapshot || snapshot.schemaVersion !== schemaVersion || !Array.isArray(snapshot.blocks)) {
    throw new Error('Unsupported registry snapshot format')
  }
  const blocks = new Map()
  const paths = new Map()
  for (const block of snapshot.blocks) {
    const id = block?.id
    validateManifest(block, id, { snapshot: true })
    if (blocks.has(id)) throw new Error(`Duplicate block ${id}`)
    if (!Array.isArray(block.files) || block.files.length === 0) throw new Error(`No files for ${id}`)
    for (const file of block.files) {
      if (!file || !validDestination(file.path) || typeof file.content !== 'string'
        || !file.content.trim() || file.content.includes('\0')) {
        throw new Error(`Invalid source file for ${id}: ${file?.path ?? '(missing path)'}`)
      }
      if (file.sha256 !== sha256(file.content)) {
        throw Object.assign(new Error(`Digest mismatch for ${file.path}`), { code: 'BAD_DIGEST' })
      }
      const key = file.path.toLowerCase()
      if (paths.has(key)) throw new Error(`Destination ${file.path} is owned by ${paths.get(key)} and ${id}`)
      paths.set(key, id)
    }
    blocks.set(id, block)
  }
  resolveBlocks(blocks, blocks.keys())
  return blocks
}

export function resolveBlocks(blocks, ids) {
  const resolved = new Map()
  const active = new Set()
  function visit(id) {
    if (resolved.has(id)) return
    if (active.has(id)) throw new Error(`Circular dependency: ${[...active, id].join(' -> ')}`)
    const block = blocks.get(id)
    if (!block) throw new Error(`Unknown block ${id}`)
    active.add(id)
    for (const dependency of [...block.dependencies].sort()) visit(dependency)
    active.delete(id)
    resolved.set(id, block)
  }
  for (const id of ids) visit(id)
  return [...resolved.values()]
}
