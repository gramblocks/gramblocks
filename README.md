# GramBlocks

GramBlocks is an independent, MIT-licensed source registry for Telegram Serverless bots and Mini Apps. Install a block into an existing project and edit the JavaScript in your repository. The catalogue covers bot interactions, moderation and support, Mini App integration, payments, persistent state, and operations.

## Install from this checkout

Use Node.js 22.15 or newer. In the GramBlocks checkout, run `npm pack`. In your Telegram Serverless project, install the resulting tarball as a dev dependency.

```bash
npm install -D /path/to/gramblocks-cli-0.1.0.tgz
npx --no -- gramblocks list
npx --no -- gramblocks view inline-menu
npx --no -- gramblocks add inline-menu --dry-run
npx --no -- gramblocks add inline-menu
```

Start a new bot with `npm create @tgcloud/bot my-bot` if needed. GramBlocks uses the modern `tgcloud/` layout. It installs source and a `.gramblocks-lock.json` with upstream file hashes. Wire the block into your own handlers and schema using `gramblocks view`, then test with the official Telegram tooling. [Telegram Serverless documentation](https://core.telegram.org/bots/serverless/)

Pass `--json` to `list`, `view`, `add`, `update`, or `status` for automation. `list --category payments --json` shows payment entries. `update` writes upstream changes into unmodified files and surfaces any local edits you need to merge. Include the lockfile in version control. Use `--registry` only with a trusted local snapshot.

## Build and verify

```bash
npm ci
npm test
npm run build
npm run check:release
npm run bench
```

Serve `dist/site/` on a static host to use the source explorer, dependency resolver, and interactive callback demo. The same build produces `dist/registry.json` and the site's `registry.json`. The browser can read documentation and inspect the initial source directly from local files.

- [Block contract and contributing](docs/block-contract.md)
- [Compose a Stars checkout](docs/stars-checkout.md)
- [Verification and release](docs/verification.md)
- [Disposable live Telegram verification](docs/live-verification.md)
- [Market research and architecture decisions](docs/foundation.md)

GramBlocks is unaffiliated with Telegram.
