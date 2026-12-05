import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, arch, platform, cpus } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { gzipSync } from 'node:zlib'
import { run } from '../lib/cli/index.js'

const snapshotBytes = await readFile(new URL('../dist/registry.json', import.meta.url))
const ids = JSON.parse(snapshotBytes).blocks.map(({ id }) => id)
if (ids.length === 0) throw new Error('Build the registry before running the benchmark')
const output = { write() {} }
const iterations = 15

async function timed(argv, cwd) {
  const started = performance.now()
  const runResult = await run({ argv, cwd, stdout: output, stderr: output, exit: false })
  if (runResult.exitCode !== 0) throw new Error(JSON.stringify(runResult.result))
  return performance.now() - started
}

function summarize(samples) {
  const ordered = samples.toSorted((a, b) => a - b)
  const percentile = (p) => Number(ordered[Math.ceil(ordered.length * p) - 1].toFixed(2))
  return { medianMs: percentile(0.5), p95Ms: percentile(0.95) }
}

const list = []
const install = []
for (let iteration = -2; iteration < iterations; iteration += 1) {
  const project = await mkdtemp(join(tmpdir(), 'gramblocks-bench-'))
  try {
    await mkdir(join(project, 'tgcloud'))
    const listMs = await timed(['list', '--json'], project)
    const installMs = await timed(['add', ...ids], project)
    if (iteration >= 0) {
      list.push(listMs)
      install.push(installMs)
    }
  } finally {
    await rm(project, { force: true, recursive: true })
  }
}

console.log(JSON.stringify({
  node: process.version,
  platform: platform(),
  arch: arch(),
  cpu: cpus()[0]?.model,
  blocks: ids.length,
  iterations,
  warmups: 2,
  snapshotBytes: snapshotBytes.length,
  gzippedSnapshotBytes: gzipSync(snapshotBytes).length,
  cliListInProcess: summarize(list),
  cliInstallAllOnEmptyTgcloudDir: summarize(install),
}, null, 2))
