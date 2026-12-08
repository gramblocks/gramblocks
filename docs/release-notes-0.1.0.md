# GramBlocks 0.1.0 — Release notes and draft developer launch copy

**Private release candidate.** Public release requires successful live verification and maintainer approval. [Release runbook](release.md)

---

## Release notes (`@gramblocks/cli@0.1.0`)

GramBlocks is an independent, MIT-licensed source block registry and CLI for **Telegram Serverless** bots and **Mini Apps**. Instead of hiding logic inside a runtime library, `@gramblocks/cli` copies plain ESM `.js` modules directly into your repository (`tgcloud/lib/gramblocks/`, `tgcloud/endpoints/gramblocks_*.js`, and `gramblocks-web/`) so you own, review, edit, and deploy every line with standard Telegram tooling.

### What is included in `0.1.0`

- **CLI (`@gramblocks/cli`, bin `gramblocks`)**: Zero runtime npm dependencies, Node.js `>=22.15.0`, supporting `list`, `view`, `add`, `update`, `status`, `--dry-run`, `--json`, `--cwd`, and `--registry`.
- **Eight installable recipes** for first bots, community groups, support, Stars shops, paid memberships, Mini Apps, publishing, and operations. Browse with `gramblocks recipes` or install with `gramblocks add @starter`.
- **Safe opt-in installation contract**:
  - Deterministic topological dependency resolution across the bundled snapshot (`dist/registry.json`).
  - SHA-256 file digest tracking in `.gramblocks-lock.json` and serialized project writes via `.gramblocks-install.lock`.
  - Symlink segment rejection on destination paths, no overwriting of modified/custom files, drift preservation on `update`, and zero automatic edits to existing `tgcloud/handlers/*` or `tgcloud/schema.js`.
- **104 composable blocks (176 `.js` ESM files) across 6 categories**:
  - **Payments (`12` blocks)**. Includes `stars-catalog-orders`, `stars-checkout-bridge`, `stars-settlement-ledger`, `stars-entitlements`, `stars-subscriptions`, `stars-refunds`, `stars-channel-access`, and `stars-usage-metering` alongside inventory reservations, fulfillment, license keys, and paid media offers.
  - **Bot (`19` blocks)**. Callback and command routing, inline menus, forms, deep links, membership tracking, localization, lead intake, and media handling.
  - **Community (`28` blocks)**. Moderation, join challenges and requests, progressive warnings, support desk, editorial review, referrals, polls, preferences, and leaderboards.
  - **Mini App (`19` blocks)**. Launch context, ownership checks, invoice feedback, RPC, attribution, storage, theme and viewport, and TON Connect wallet sessions.
  - **Operations (`16` blocks)**. Booking, publishing, outbound HTTP, retries, update deduplication, delivery suppression, outbox leases and dead-letter handling, rate limits, and quotas.
  - **Data (`10` blocks)**. An operation journal, optimistic sessions, user-data retention, and an expiring SQLite key-value store.
- **Static catalogue site (`site/build.mjs` -> `dist/site/`)**: Zero-dependency static HTML/CSS/JS site with relative subpath-safe links, embedded `registry.json` parity, lazy per-block source viewer, dependency/file-ownership resolver, and an interactive `callback-router` payload encoder.

### Current verification status and limitations

- **Verified (`local` & `emulation`)**:
  - `npm test` covers manifest/digest reproducibility, CLI install/update/drift/symlink safety, full-catalogue installation and restricted V8 module-boundary import checks (`sdk`, `sdk/db`, `sdk/api`, `sdk/fetch`, no Node globals), SQLite concurrency/CAS/idempotency tests, and adverse Stars payment/refund/usage tests using SDK-shaped substitutes.
  - The snapshot records `local` evidence for 104 blocks and `emulation` evidence for 89.
  - Offline candidate validation (`node scripts/release-check.mjs`): verifies private tarball packing (`gramblocks-cli-0.1.0.tgz`), offline tarball install into an isolated `tgcloud` fixture, snapshot/website parity across `106` generated pages, relative subpath refs, and brand/font assets.
- **Not yet verified (`live`)**:
  - `live` tier coverage is currently **`0/104` blocks**. Live execution against Telegram Serverless (`npm run test:live-smoke` with a dedicated `TGCLOUD_TOKEN`), real Mini App `initData` sessions, and live Telegram Stars checkout/settlement/refund flows have not yet been executed against a dedicated live bot.

---

## Draft launch copy (developer audience)

> Use these drafts only **after** all approval gates in [release.md](release.md) pass and `@gramblocks/cli@0.1.0` + GitHub Pages are actually live. Adjust install commands only if the package is published publicly at that time; keep the verification qualifier accurate to the evidence recorded at release time.

### Short announcement (release post / social / changelog)

> Introducing **GramBlocks 0.1.0** — an independent, MIT-licensed source block registry and zero-dependency CLI (`@gramblocks/cli`) for Telegram Serverless bots, Mini Apps, and Stars payments.
>
> Instead of adding a framework dependency, `gramblocks add <block>` copies plain ESM `.js` modules (`tgcloud/lib/gramblocks/`, `tgcloud/endpoints/`, `gramblocks-web/`) into your project, tracks upstream SHA-256 digests in `.gramblocks-lock.json`, and leaves your existing handlers and `tgcloud/schema.js` untouched.
>
> `0.1.0` includes 104 blocks (176 files) across Bot, Community, Mini App, Data, Operations, and Payments, including Stars settlement, refunds, and fulfillment.
>
> The catalogue passes local checks, and 89 blocks have emulation coverage. Live runtime and Stars checks require a dedicated Telegram bot.

### Technical overview (developer forum / Show-style summary)

> **GramBlocks 0.1.0: Composable plain-ESM source blocks for Telegram Serverless**
>
> We built GramBlocks for developers building on Telegram Serverless (`tgcloud/`), Mini Apps, and Telegram Stars who want inspectable, copy-and-own source modules rather than a monolithic bot framework.
>
> **How it works**
> - **Plain ESM, zero runtime deps:** Every block ships as `.js` ESM modules restricted to Telegram's `sdk` imports and relative intra-block imports. No build step or runtime package is added to your deployed bot.
> - **Opt-in wiring:** `gramblocks add` resolves dependencies deterministically, writes only to owned paths (`tgcloud/lib/gramblocks/**`, `tgcloud/endpoints/gramblocks_*.js`, `gramblocks-web/**`), and refuses to overwrite modified files. You manually wire handlers and re-export `gb_*` table fragments in `tgcloud/schema.js`.
> - **104 blocks across six categories.** Includes callback routing within Telegram's 64-byte UTF-8 `callback_data` limit, moderation/support-desk topic workflows, Mini App `initData` auth & TON Connect session helpers, SQLite concurrency primitives (CAS sessions, outbox/idempotency leases, rate limits), and Telegram Stars payment workflows.
> - **Same-snapshot CLI & static catalogue:** The static web catalogue and CLI consume the exact same SHA-256-indexed `registry.json` snapshot.
>
> **Verification & current limits**
> - `local` (104/104) and `emulation` (89/104) coverage includes SQLite concurrency tests and restricted V8 import-boundary checks.
> - **Important qualifier:** Live Telegram Serverless execution (`TGCLOUD_TOKEN` smoke check) and end-to-end live Stars payments/refunds have not yet been executed against a live Telegram bot (`live` tier: `0/104`). Treat `0.1.0` as locally verified source ready for staging/dedicated test-bot verification before taking live payments.
>
> MIT licensed. Independent open-source project, unaffiliated with Telegram.
