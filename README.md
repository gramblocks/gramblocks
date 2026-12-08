# GramBlocks

**Build Telegram Serverless bots from tested JavaScript blocks.**

Start with a recipe for a common bot, inspect the install plan, and wire the pieces into your own project. GramBlocks includes **104 blocks** across bot interactions, communities, Mini Apps, data, operations, and payments.

## Pick what you’re building

| I want to build | Recipe | What it covers |
| --- | --- | --- |
| A first bot | `@starter` | Commands, menus, reply keyboards, forms and deep links |
| A community group | `@community` | Welcomes, join requests, warnings, moderation, saved answers and reactions |
| A support desk | `@support` | Intake, staff triage, application roles and log redaction |
| A Stars shop | `@stars-shop` | Catalogue, checkout, settlement, refunds, inventory and fulfillment |
| A paid membership bot | `@membership` | Subscriptions, paid channels and membership checks |
| A Mini App | `@mini-app` | Launch, server auth, RPC, navigation and preferences |
| A publishing bot | `@creator` | Editorial review, posts, media and subscriber preferences |
| An operations worker | `@operations` | Delivery, deduplication, retries, metrics, flags and retention |

## Install from this checkout

Use Node.js 22.15 or newer. Run `npm pack` in the GramBlocks checkout. In your Telegram project, install the resulting tarball as a dev dependency. New projects can start with `npm create @tgcloud/bot my-bot`.

```bash
npm install -D /path/to/gramblocks-cli-0.1.0.tgz
npx --no -- gramblocks recipes
npx --no -- gramblocks add @starter --dry-run
npx --no -- gramblocks add @starter
npx --no -- gramblocks view reply-keyboard
```

The CLI installs source and a `.gramblocks-lock.json` with upstream file hashes. Wire the selected blocks into your handlers and schema. Use `update` to merge upstream versions into unmodified files and surface conflicts in locally edited files.

Want a concrete starting point? The reference handler in [fixtures/starter](fixtures/starter/) implements a private-chat `/start` menu. Install `@starter` in a copy of that fixture to try the same handler the offline test exercises.

## Using a coding agent

Point it to [AGENTS.md](AGENTS.md). Start with this prompt and replace the bot description.

> Build a Telegram Serverless bot for **[your workflow]**. Read `AGENTS.md` and run `gramblocks recipes --json`. Pick the smallest recipe that fits. Show the dry-run plan, install the blocks, wire the existing handlers and any required schema, then test one happy path and one failure path offline.

The CLI exposes machine-readable output with `--json` for recipes, discovery, install plans and status. The built site provides `recipes.json`, `registry.json` and `llms.txt`.

## Verify and contribute

Run `npm ci`, `npm test` and `npm run check:release`. Build the static catalogue with `npm run build` and serve `dist/site/`. Live Telegram Serverless and Stars checks await access to a disposable bot.

- [Block contract and contributing](docs/block-contract.md)
- [Stars checkout walkthrough](docs/stars-checkout.md)
- [Verification record](docs/verification.md)
- [Telegram Serverless documentation](https://core.telegram.org/bots/serverless/)

GramBlocks is an independent MIT-licensed project unaffiliated with Telegram.
