# <img src="site/assets/brand/logo-mark.svg" width="36" height="36" alt=""> GramBlocks

**Editable JavaScript blocks for Telegram Serverless.**

Add an inline menu, a moderation workflow, a Mini App endpoint, or a Stars checkout to your bot. GramBlocks copies the source into your project so you can review it, change it, and deploy it with Telegram's tooling.

[Quick start](#quick-start) · [Browse blocks](#browse-blocks) · [Stars checkout](docs/stars-checkout.md) · [Verification](docs/verification.md)

## Quick start

Use Node.js 22.15 or newer. Run `npm pack` from the GramBlocks checkout to create the CLI tarball. For a new Telegram project, run `npm create @tgcloud/bot my-bot` and open that directory.

In your Telegram project:

```bash
npm install -D /path/to/gramblocks-cli-0.1.0.tgz
npx --no -- gramblocks view inline-menu
npx --no -- gramblocks add inline-menu --dry-run
npx --no -- gramblocks add inline-menu
```

![Inspect file and dependency plans, install editable JavaScript, then wire it into native Telegram handlers.](docs/assets/source-install.svg)

Use the integration notes from `view` to import the block from your own handlers. If the block has tables, re-export the needed definitions from `tgcloud/schema.js` and review the migration.

## What lands in your project

```text
my-bot/
├── tgcloud/
│   ├── handlers/          # App-owned message and callback handlers
│   ├── schema.js          # App-owned table exports
│   └── lib/gramblocks/    # Editable block source
├── gramblocks-web/        # Browser source for Mini App blocks, when selected
└── .gramblocks-lock.json  # Installed versions and upstream file hashes
```

The dry run shows every proposed write. Keep the installed files and lockfile in version control. When upstream changes, `gramblocks update` replaces unmodified files and reports any conflicts with your edits.

## Browse blocks

```bash
npx --no -- gramblocks list
npx --no -- gramblocks list --category payments --json
npx --no -- gramblocks view support-desk --json
```

Find bot interactions such as callback routing, inline menus, and HTML formatting, then add workflow-specific blocks for moderation, support, Mini Apps, payments, persistent state, and operations. The [Stars checkout guide](docs/stars-checkout.md) shows how to compose checkout, settlement, entitlements, and refunds.

For a coding agent, describe the job and ask it to inspect `list --json` and `view <block> --json`, show the install plan, and test one success and failure path after wiring the source.

## Develop and verify

```bash
npm ci
npm test
npm run build
npm run check:release
```

Serve `dist/site/` to browse the catalogue and inspect block source. Live Telegram Serverless execution and real Stars transactions await access to a dedicated bot. The CLI is available as a local tarball during this stage.

- [Block contract and contribution guide](docs/block-contract.md)
- [Verification record](docs/verification.md)
- [Telegram Serverless documentation](https://core.telegram.org/bots/serverless/)

GramBlocks is an independent project unaffiliated with Telegram. [MIT license](LICENSE)
