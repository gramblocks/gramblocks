# <img src="site/assets/brand/logo-mark.svg" width="36" height="36" alt=""> GramBlocks

**Editable JavaScript blocks and recipes for Telegram Serverless.**

Add an inline menu, a moderation workflow, a Mini App endpoint, or a Stars checkout to your bot. GramBlocks copies the source into your project so you can review it, change it, and deploy it with Telegram's tooling.

[Quick start](#quick-start) · [Bot recipes](#bot-recipes) · [Stars checkout](docs/stars-checkout.md) · [Verification](docs/verification.md)

## Quick start

Use Node.js 22.15 or newer. Clone GramBlocks and build the CLI tarball.

```bash
git clone https://github.com/gramblocks/gramblocks.git
cd gramblocks
npm pack
```

For a new Telegram project, run `npm create @tgcloud/bot my-bot` and open that directory.

In your Telegram project:

```bash
npm install -D /path/to/gramblocks-cli-0.1.0.tgz
npx --no -- gramblocks recipes
npx --no -- gramblocks add @starter --dry-run
npx --no -- gramblocks add @starter
npx --no -- gramblocks view inline-menu
```

![Inspect file and dependency plans, install editable JavaScript, then wire it into native Telegram handlers.](docs/assets/source-install.svg)

The [starter example](fixtures/starter/) wires `/start` and `/help` to a reply keyboard and inline buttons. On a fresh scaffold, copy the example's `tgcloud/` files from `node_modules/@gramblocks/cli/fixtures/starter/`. If you already have handlers, merge the example branches into them. The optional `sync_commands` task registers the bot's command menu when you invoke it through Telegram's CLI.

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

## Bot recipes

Recipes group blocks by the work your bot needs to do. Run `gramblocks recipes <name>` for wiring notes and `gramblocks list --category payments` to browse individual payment blocks.

| If you’re building… | Install | What you get |
| :--- | :--- | :--- |
| A first bot | `@starter` | A welcome, reply keyboard, and inline help menu |
| A community group | `@community` | Welcomes, join requests, warnings, moderation, and saved answers |
| A support desk | `@support` | Intake, staff triage, application roles, and log redaction |
| A Stars shop | `@stars-shop` | Catalogue, checkout, settlement, refunds, and fulfillment |
| A paid membership bot | `@membership` | Subscriptions, paid channels, and membership checks |
| A Mini App | `@mini-app` | Launch context, server auth, RPC, navigation, and preferences |
| A publishing bot | `@creator` | Editorial review, posts, media, and subscriber preferences |
| An operations worker | `@operations` | Delivery, deduplication, retries, metrics, and retention |

## Working with a coding agent

Start with [AGENTS.md](AGENTS.md) and tell the agent the workflow you want. Ask it to run `gramblocks recipes --json`, show the dry-run plan for the smallest matching recipe, then wire the selected blocks into your existing handlers and test a success and failure path.

Install plans and `view --json` include `schemaExports` with table names and import paths. Use the integration notes to choose which tables to re-export from `tgcloud/schema.js`. The built site also exposes `recipes.json`, `registry.json`, and `llms.txt`.

## Develop and verify

```bash
npm ci
npm test
npm run build
npm run check:release
```

Serve `dist/site/` to browse the catalogue and inspect source for all 104 blocks. The CLI is available as a tarball you build from the checkout. The verification record covers local and emulated checks. Live Telegram Serverless execution and real Stars transactions await access to a dedicated bot.

- [Block contract and contribution guide](docs/block-contract.md)
- [Verification record](docs/verification.md)
- [GramBlocks brand assets](site/assets/brand/)
- [Telegram Serverless documentation](https://core.telegram.org/bots/serverless/)

GramBlocks is an independent project unaffiliated with Telegram. [MIT license](LICENSE)
