# Verification and release

## Evidence labels

| Label | What it establishes |
| --- | --- |
| `local` | Checked on Node with deterministic inputs, behavior tests, or end-to-end source installation. |
| `emulation` | Exercised with SDK-shaped fakes, SQLite on the test machine, or a restricted V8 context. |
| `live` | Independently reproduced against a dedicated bot on Telegram Serverless, with the documented scope of the check. |

`npm test` builds the complete snapshot, checks the CLI, tests block behavior, installs all blocks into the same project, and imports their backend code in a restricted V8 context. SQLite tests validate SQL and local concurrency behavior. The SDK aliases and module context are test adapters.

`npm run bench` reports the snapshot size and timings for CLI discovery and installation on the current host. Report hardware, operating system, Node version, sample count, and wire compression together when quoting its output. It measures in-process local CLI operations with output discarded. Telegram execution latency needs separate platform instrumentation.

## Dedicated live smoke

With a **CLI Access** token for a dedicated test bot supplied in `TGCLOUD_TOKEN`, run `npm run test:live-smoke`. It assembles the registry in a temporary project and uses `@tgcloud/cli@0.3.0` to load the library modules on Telegram, then reads `SELECT 1` from that bot's database. The test submits local source modules to Telegram for execution. Keep the token out of source, logs, and Git. [Telegram CLI authentication and run](https://core.telegram.org/bots/serverless/#authentication)

The smoke covers module resolution and a read-only SDK call. Test migrations, real Mini App authentication, and the actual Stars payment lifecycle on separate dedicated accounts or test infrastructure before claiming live compatibility for those workflows.

The [live verification runbook](live-verification.md) lists the exact access and manual steps. The offline fixture builds a dedicated test app, composes the schema, and prepares a migration sentinel and an allowlisted Mini App auth probe.

## Release controls

The repository and local npm tarball use the same source. The package is marked `private` until publication is explicitly decided. `npm pack` creates a testable artifact without publishing. Check `npm pack --dry-run`, the CI jobs for Node 22.15.0 and the latest Node 22 and 24 releases, and the generated site before changing visibility or publishing a package. Set the package provenance and credentials in the release environment after the npm scope is confirmed. Keep test credentials out of deploy configuration.

Project source is MIT. Reused visual material is limited to Hanken Grotesk, distributed with the OFL notice in `site/assets/fonts/OFL.txt`. The SVG mark, wordmark, favicon, avatar, and social preview are original GramBlocks assets.

## Current candidate

The registry contains 104 blocks and 175 source files. All 104 have `local` evidence, and 89 have `emulation` evidence. The offline release rehearsal installs the packed catalogue twice, checks 106 generated pages, and verifies subpath hosting. The additive fixture has 38 active block table exports and 37 staged exports, plus a migration sentinel. The packed CLI and website publish the same recipe plans. The starter fixture installs the three-block recipe and exercises native message, callback and command-menu task wiring with an SDK substitute. Live Telegram execution, native Mini App authentication, migrations, and real Stars transactions require a dedicated bot. [Live verification runbook](live-verification.md)

The architecture audit ran all 355 tests on Node 22.15.0, 22.23.5, 24.23.0, and 26.14.0. A separate SQLite rehearsal added the nullable session revision column to the old table and verified that its existing state survived. A fresh official scaffold accepted the packed starter, and the official CLI recognized its two update handlers, library modules, and command-menu task offline. [Architecture audit](foundation.md#template-comparison-and-architecture-audit)

## Founding build results

- The 44-block snapshot installed and composed in a temporary project. The packed CLI also installed into an official `@tgcloud/create-bot@0.1.1` project, where `@tgcloud/cli@0.2.0 status` recognized the new backend files. This inspection ran offline.
- The browser check used Chrome at desktop, tablet and mobile widths. It exercised the hosted catalogue under a nested URL, including source changes, keyboard controls, dependency resolution, the real callback encoder, and the static registry copy.
- A local benchmark on an Apple M5, macOS arm64, and Node 26.14.0 recorded a median of 1.38 ms for `list --json` and 42.52 ms to install the full catalogue into a fresh project. Fifteen timed iterations followed two warmups. The snapshot occupied 575,429 bytes before compression and 125,656 bytes with gzip in that run.
- Telegram Serverless live execution and real Stars transactions remain unverified. The implementation and checks are available for pre-release review.
