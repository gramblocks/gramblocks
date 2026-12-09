import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parsePackMetadata,
  parsePngDimensions,
  runReleaseCheck,
  validateRelativeSiteRefs,
  validateSvgAsset,
} from '../scripts/release-check.mjs'

describe('release-check helpers', () => {
  it('parses PNG IHDR dimensions and rejects malformed PNG bytes', () => {
    const valid = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(valid, 0)
    Buffer.from('IHDR', 'ascii').copy(valid, 12)
    valid.writeUInt32BE(1200, 16)
    valid.writeUInt32BE(630, 20)
    assert.deepEqual(parsePngDimensions(valid), { width: 1200, height: 630 })

    assert.throws(() => parsePngDimensions(Buffer.from('not-a-png')), /truncated|signature/)
  })

  it('validates static SVG assets and rejects external or active content', () => {
    const okSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64"/></svg>')
    validateSvgAsset(okSvg, 'ok.svg')

    const scriptSvg = Buffer.from('<svg><script>alert(1)</script></svg>')
    assert.throws(() => validateSvgAsset(scriptSvg, 'bad.svg'), /external resources|active elements/)

    const extSvg = Buffer.from('<svg><image href="https://example.invalid/x.png"/></svg>')
    assert.throws(() => validateSvgAsset(extSvg, 'ext.svg'), /external resources|active elements/)
  })

  it('enforces subpath-safe relative HTML references', () => {
    const files = new Set(['index.html', 'assets/site.css', 'assets/brand/social-preview.png', 'blocks/demo/index.html'])
    const okHtml = `
      <meta property="og:image" content="./assets/brand/social-preview.png">
      <link rel="stylesheet" href="./assets/site.css">
      <a href="./blocks/demo/index.html#files">Demo</a>
      <a href="https://core.telegram.org/bots/serverless/">External</a>
    `
    assert.equal(validateRelativeSiteRefs(okHtml, 'index.html', files), 3)

    const rootAbsHtml = '<link rel="stylesheet" href="/assets/site.css">'
    assert.throws(() => validateRelativeSiteRefs(rootAbsHtml, 'index.html', files), /subpath hosting/)

    const brokenHtml = '<a href="./blocks/missing/index.html">Missing</a>'
    assert.throws(() => validateRelativeSiteRefs(brokenHtml, 'index.html', files), /Broken relative reference/)
  })

  it('parses npm pack --json output even when prepack logs precede JSON', () => {
    const raw = `> @gramblocks/cli@0.1.0 prepack\nBuilt registry with 44 blocks.\n[\n  {\n    "name": "@gramblocks/cli",\n    "version": "0.1.0",\n    "filename": "gramblocks-cli-0.1.0.tgz"\n  }\n]\n`
    const parsed = parsePackMetadata(raw, '@gramblocks/cli', '0.1.0')
    assert.equal(parsed.filename, 'gramblocks-cli-0.1.0.tgz')
  })
})

describe('offline release candidate rehearsal', () => {
  it('validates package, tarball, offline tgcloud install, site parity, and brand assets', async () => {
    const report = await runReleaseCheck()
    assert.equal(report.ok, true)
    assert.equal(report.offlineOnly, true)
    assert.equal(report.package.name, '@gramblocks/cli')
    assert.equal(report.package.publishAccess, 'public')
    assert.ok(report.registry.blocks >= 56, `Expected at least 56 blocks, got ${report.registry.blocks}`)
    assert.ok(report.registry.files >= 103, `Expected at least 103 files, got ${report.registry.files}`)
    assert.ok(report.fixtureInstall.blocksInstalled >= 56, `Expected at least 56 blocks installed, got ${report.fixtureInstall.blocksInstalled}`)
    assert.equal(report.fixtureInstall.idempotentSecondPass, true)
    assert.equal(report.site.registryBytesMatched, true)
    assert.equal(report.site.subpathSafe, true)
    assert.equal(report.assets.brand['social-preview.png'].width, 1200)
    assert.equal(report.assets.brand['social-preview.png'].height, 630)
    assert.equal(report.assets.brand['avatar.png'].width, 512)
    assert.equal(report.assets.brand['avatar.png'].height, 512)
  })
})
