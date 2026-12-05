# GramBlocks 0.1.0 — Release notes and draft developer launch copy

Status at baseline commit `336279d`: **pre-release candidate** (`"private": true` preserved in `package.json`, repository `gramblocks/gramblocks` currently private, public npm publish and GitHub Pages deploy pending maintainer approval gates in [release.md](release.md)).

---

## Release notes (`@gramblocks/cli@0.1.0`)

GramBlocks is an independent, MIT-licensed source block registry and CLI for **Telegram Serverless** bots and **Mini Apps**. Instead of hiding logic inside a runtime library, `@gramblocks/cli` copies plain ESM `.js` modules directly into your repository (`tgcloud/lib/gramblocks/`, `tgcloud/endpoints/gramblocks_*.js`, and `gramblocks-web/`) so you own, review, edit, and deploy every line with standard Telegram tooling.

### What is included in `0.1.0`

- **CLI (`@gramblocks/cli`, bin `gramblocks`)**: Zero runtime npm dependencies, Node.js `>=22.15.0`, supporting `list`, `view`, `add`, `update`, `status`, `--dry-run`, `--json`, `--cwd`, and `--registry`.
- **Safe opt-in installation contract**:
  - Deterministic topological dependency resolution across the bundled snapshot (`dist/registry.json`).
  - SHA-256 file digest tracking in `.gramblocks-lock.json` and serialized project writes via `.gramblocks-install.lock`.
  - Symlink segment rejection on destination paths, no overwriting of modified/custom files, drift preservation on `update`, and zero automatic edits to existing `tgcloud/handlers/*` or `tgcloud/schema.js`.
- **44 composable blocks (82 `.js` ESM files) across 6 categories**:
  - **Payments (`8` blocks)**: `stars-catalog-orders`, `stars-checkout-bridge`, `stars-settlement-ledger`, `stars-entitlements`, `stars-subscriptions`, `stars-refunds`, `stars-channel-access`, and `stars-usage-metering` with `gb_*` schema fragments and idempotent/CAS state handling.
  - **Bot (`8` blocks)**: `admin-acl`, `callback-router` (64-byte UTF-8 callback budget), `html-format`, `inline-menu`, `lead-intake`, `locale-catalog`, `media-group-collector`, and `media-intake`.
  - **Community (`10` blocks)**: `editorial-queue`, `game-leaderboard`, `mod-blocklist`, `mod-locks`, `mod-report`, `poll-vote-tracker`, `referral-attribution`, `required-channel-join`, `subscriber-preferences`, and `support-desk`.
  - **Mini App (`7` blocks)**: `mini-app-authz`, `mini-app-invoice`, `mini-app-rpc`, `mini-app-start-param`, `mini-app-storage-queue`, `mini-app-theme-viewport`, and `mini-app-ton-connect`.
  - **Operations (`8` blocks)**: `booking-slots`, `bot-api-retry`, `idempotency-lease`, `operator-publish`, `outbound-json-client`, `outbox-lease`, `persistent-rate-limit`, and `usage-quota`.
  - **Data (`3` blocks)**: `operation-journal`, `optimistic-session`, and `user-data-retention`.
- **Static catalogue site (`site/build.mjs` -> `dist/site/`)**: Zero-dependency static HTML/CSS/JS site with relative subpath-safe links, embedded `registry.json` parity, lazy per-block source viewer, dependency/file-ownership resolver, and an interactive `callback-router` payload encoder.

### Current verification status and limitations

- **Verified (`local` & `emulation`)**:
  - `npm test` passes (`107` tests across `30` suites): manifest/digest reproducibility, CLI install/update/drift/symlink safety, full-catalogue installation and restricted V8 module-boundary import checks (`sdk`, `sdk/db`, `sdk/api`, `sdk/fetch`, no Node globals), SQLite concurrency/CAS/idempotency tests, and adverse Stars payment/refund/usage tests using SDK-shaped substitutes.
  - Evidence coverage in the 44-block snapshot: `local` (`44/44` blocks) and `emulation` (`41/44` blocks).
  - Offline candidate validation (`node scripts/release-check.mjs`): verifies private tarball packing (`gramblocks-cli-0.1.0.tgz`), offline tarball install into an isolated `tgcloud` fixture, snapshot/website parity across `46` generated pages, relative subpath refs, and brand/font assets.
- **Not yet verified (`live`)**:
  - `live` tier coverage is currently **`0/44` blocks**. Live execution against Telegram Serverless (`npm run test:live-smoke` with a dedicated `TGCLOUD_TOKEN`), real Mini App `initData` sessions, and live Telegram Stars checkout/settlement/refund flows have not yet been executed against a dedicated live bot.

---

## Draft launch copy (developer audience)

> Use these drafts only **after** all approval gates in [release.md](release.md) pass and `@gramblocks/cli@0.1.0` + GitHub Pages are actually live. Adjust install commands only if the package is published publicly at that time; keep the verification qualifier accurate to the evidence recorded at release time.

### Short announcement (release post / social / changelog)

> Introducing **GramBlocks 0.1.0** — an independent, MIT-licensed source block registry and zero-dependency CLI (`@gramblocks/cli`) for Telegram Serverless bots, Mini Apps, and Stars payments.
>
> Instead of adding a framework dependency, `gramblocks add <block>` copies plain ESM `.js` modules (`tgcloud/lib/gramblocks/`, `tgcloud/endpoints/`, `gramblocks-web/`) into your project, tracks upstream SHA-256 digests in `.gramblocks-lock.json`, and leaves your existing handlers and `tgcloud/schema.js` untouched.
>
> `0.1.0` includes 44 blocks (82 files) across Bot, Community, Mini App, Data, Operations, and 8 first-class Telegram Stars payment blocks (orders, checkout bridge, settlement ledger, entitlements, subscriptions, refunds, channel access, and atomic usage metering).
>
> **Verification scope:** All 44 blocks pass local Node/SQLite behavior and restricted V8 module-boundary checks (41 also exercised against SDK/Bot API emulation); live Telegram Serverless runtime execution and real Stars transactions are not yet live-verified in `0.1.0`—run `npm run test:live-smoke` and test on a dedicated bot before production use.

### Technical overview (developer forum / Show-style summary)

> **GramBlocks 0.1.0: Composable plain-ESM source blocks for Telegram Serverless**
>
> We built GramBlocks for developers building on Telegram Serverless (`tgcloud/`), Mini Apps, and Telegram Stars who want inspectable, copy-and-own source modules rather than a monolithic bot framework.
>
> **How it works**
> - **Plain ESM, zero runtime deps:** Every block ships as `.js` ESM modules restricted to Telegram's `sdk` imports and relative intra-block imports. No build step or runtime package is added to your deployed bot.
> - **Opt-in wiring:** `gramblocks add` resolves dependencies deterministically, writes only to owned paths (`tgcloud/lib/gramblocks/**`, `tgcloud/endpoints/gramblocks_*.js`, `gramblocks-web/**`), and refuses to overwrite modified files. You manually wire handlers and re-export `gb_*` table fragments in `tgcloud/schema.js`.
> - **44 blocks across 6 categories:** Includes callback routing within Telegram's 64-byte UTF-8 `callback_data` limit, moderation/support-desk topic workflows, Mini App `initData` auth & TON Connect session helpers, SQLite concurrency primitives (CAS sessions, outbox/idempotency leases, rate limits), and 8 Telegram Stars payment blocks.
> - **Same-snapshot CLI & static catalogue:** The static web catalogue and CLI consume the exact same SHA-256-indexed `registry.json` snapshot.
>
> **Verification & current limits**
> - `local` (44/44) and `emulation` (41/44) suites pass offline on Node (`107` tests across `30` suites), including SQLite concurrency tests and restricted V8 import-boundary checks.
> - **Important qualifier:** Live Telegram Serverless execution (`TGCLOUD_TOKEN` smoke check) and end-to-end live Stars payments/refunds have not yet been executed against a live Telegram bot (`live` tier: `0/44`). Treat `0.1.0` as locally verified source ready for staging/dedicated test-bot verification before taking live payments.
>
> MIT licensed. Independent open-source project, unaffiliated with Telegram.
