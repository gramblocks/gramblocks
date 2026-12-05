import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../lib/cli/index.js'

const token = process.env.TGCLOUD_TOKEN?.trim() ?? ''
if (!/^app\d+:[A-Za-z0-9_-]+$/.test(token)) {
  throw new Error('Set TGCLOUD_TOKEN to the CLI Access token for a dedicated Serverless test bot.')
}
const snapshot = JSON.parse(await readFile(new URL('../dist/registry.json', import.meta.url), 'utf8'))
const smoke = await mkdtemp(join(tmpdir(), 'gramblocks-live-'))
try {
  await mkdir(join(smoke, 'tgcloud/endpoints'), { recursive: true })
  await writeFile(join(smoke, 'tgcloud.jsonc'), '{}\n')
  const result = await run({ argv: ['add', ...snapshot.blocks.map((block) => block.id)], cwd: smoke,
    registry: snapshot, stdout: { write() {} }, exit: false })
  if (result.exitCode !== 0) throw new Error('Could not assemble the live smoke fixture')
  const imports = snapshot.blocks.flatMap((block) => block.files)
    .filter((file) => file.path.startsWith('tgcloud/lib/'))
    .map((file) => `import ${JSON.stringify('../' + file.path.slice('tgcloud/'.length))}`)
  await writeFile(join(smoke, 'tgcloud/endpoints/gramblocks_smoke.js'), [
    `import { db } from 'sdk'`, ...imports,
    `export default async function () {
      const row = await db.get('SELECT 1 AS ok')
      if (row?.ok !== 1) throw new Error('SQLite smoke assertion failed')
      return { moduleLoad: true, sqlite: true }
    }`,
  ].join('\n'))
  const env = { ...process.env, TGCLOUD_TOKEN: token }
  delete env.TG_CLOUD_API_URL
  delete env.TGCLOUD_BETA
  const execution = spawnSync('npm', ['exec', '--yes', '--package=@tgcloud/cli@0.2.0', '--',
    'tgcloud', 'run', 'endpoints/gramblocks_smoke'], { cwd: smoke, env, stdio: 'inherit', shell: process.platform === 'win32' })
  if (execution.error) throw execution.error
  process.exitCode = execution.status ?? 1
} finally {
  await rm(smoke, { recursive: true, force: true })
}
