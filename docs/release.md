# Release runbook

Baseline commit: `336279d`. Current repository state: `gramblocks/gramblocks` is private and `package.json` preserves `"private": true` until all approval gates below are satisfied.

## Package and repository identity

| Surface | Exact identifier | Status at `336279d` |
| --- | --- | --- |
| npm scope | `@gramblocks` | Verified owned by `sea-deep` ([foundation.md](foundation.md)) |
| Scoped npm package | `@gramblocks/cli` (`0.1.0`, bin `gramblocks` -> `bin/gramblocks.js`) | `"private": true`, zero runtime npm dependencies, Node `>=22.15.0`, MIT |
| GitHub repository | `gramblocks/gramblocks` (`github:gramblocks/gramblocks`) | Private repository |
| Static site artifact | `dist/site/` (built by `npm run build`) | Offline build only; not deployed |

Only `@gramblocks/cli` is planned under the `@gramblocks` scope. Do not invent or publish additional `@gramblocks/*` packages without a separate scope decision.

## Offline release rehearsal

Run the offline candidate verification locally before requesting any visibility or publication approval:

```bash
npm test
npm run build
npm run bench
node scripts/release-check.mjs
```

Pass `--json` to `node scripts/release-check.mjs --json` for a machine-readable report. Every check runs locally with `npm_config_offline=true` and writes no external state:

1. **Manifest and privacy guard**: Verifies `@gramblocks/cli` metadata, MIT `LICENSE`, `README.md`, zero runtime dependencies, and preserved `"private": true` in `package.json`.
2. **Snapshot reproducibility**: Rebuilds `registry/` via `scripts/build-registry.mjs` and checks byte-for-byte parity with `dist/registry.json` (`44` blocks, `82` files).
3. **Private tarball validation**: Runs `npm pack --json --silent --pack-destination <tmp>`, inspects `tar -tf` entries against the allowlist (`bin/`, `lib/`, `dist/registry.json`, `LICENSE`, `README.md`, `package.json`), rejects leaked source/test/config paths, and verifies `package/dist/registry.json` inside the `.tgz` matches `dist/registry.json` byte-for-byte.
4. **Isolated `tgcloud` fixture install**: Installs the packed `.tgz` via `npm install --offline --no-audit --no-fund --save-dev` into a temporary `tgcloud` project containing existing `tgcloud/handlers/message.js` and `tgcloud/schema.js`, runs `npx --no -- gramblocks --version`, `list --json`, `view`, `add --dry-run`, full-catalogue `add`, `status --json`, and idempotent repeat `add`.
5. **Website and subpath consistency**: Builds `site/build.mjs` into an isolated temporary directory, confirms `registry.json` and `assets/callback-router.js` byte equality, checks embedded `#registry-snapshot` and per-block `source.json` parity across all `44` blocks, and validates every relative HTML/asset reference (`1,157` refs across `46` pages) with zero root-absolute `/` paths.
6. **Brand and social asset bytes**: Validates byte equality, PNG IHDR dimensions (`social-preview.png` `1200x630`, `avatar.png` `512x512`), static SVG structure (`favicon.svg`, `logo-mark.svg`, `logo-wordmark.svg`), and self-hosted Hanken Grotesk font files + `OFL.txt`.

Live execution remains separate: run `TGCLOUD_TOKEN=<dedicated_test_bot_token> npm run test:live-smoke` locally on a dedicated test bot before claiming `live` compatibility ([verification.md](verification.md)). Never store `TGCLOUD_TOKEN` in the repository or CI deploy configuration.

## Approval gates before launch

Do not change repository visibility, enable release workflows, publish to npm, or deploy Pages until each gate is explicitly approved by the maintainer.

### 1. Candidate CI and verification gate

- Confirm `.github/workflows/check.yml` passes on Node `22` and `24` (`npm ci --ignore-scripts`, `npm test`, `npm run build:site`, `npm pack --dry-run`).
- Confirm `node scripts/release-check.mjs` exits `0`.
- Confirm launch notes and site copy match verified evidence (`local` 44/44, `emulation` 41/44, `live` unverified until a dedicated live run is recorded).

### 2. Repository visibility gate (`private` -> `public`)

- Audit commit history and working tree for stray secrets, tokens, or local artifacts (`.env*`, `.tgcloud/`, `*.tgz`).
- Confirm `LICENSE` (MIT) and `site/assets/fonts/OFL.txt` (SIL OFL 1.1) are intact.
- Flip `github.com/gramblocks/gramblocks` from **Private** to **Public** only when ready for source inspection, public GitHub Pages hosting, and npm provenance attestations.

### 3. npm Trusted Publishing bootstrap and key approval gate

Primary references:
- [npm Trusted Publishers documentation](https://docs.npmjs.com/trusted-publishers)
- [npm Generating Provenance Statements documentation](https://docs.npmjs.com/generating-provenance-statements)

Bootstrap sequence and key controls:

1. **Account and 2FA approval**: Confirm 2FA is active on `sea-deep` (or the publishing `@gramblocks` org maintainer) and confirm `@gramblocks` organization publish permissions.
2. **Unprivate and install-copy update**: In the approved release commit, remove `"private": true` from `package.json` and update local-only install copy in `README.md` and `site/build.mjs` only after publication is authorized.
3. **Initial package bootstrap**: npm Trusted Publishing binds OIDC trust to an existing package on `npmjs.com`. Perform the initial `@gramblocks/cli@0.1.0` publish manually with maintainer 2FA (never commit a long-lived `NPM_TOKEN` to GitHub Secrets), or confirm org trusted-publisher creation rules before relying on CI.
4. **Configure Trusted Publisher on npmjs.com**: In `npmjs.com` package settings (`Trusted Publisher`, or via `npm trust` with `npm >= 11.15.0`), register GitHub Actions with owner `gramblocks`, repository `gramblocks`, exact workflow filename (for example `publish.yml`), and an optional GitHub Environment protected by required maintainer reviewers. Note that newly created trusted publisher configs expire after 2 days if no publish uses them.
5. **Release workflow requirements**: Require `permissions: { id-token: write, contents: read }`, `npm >= 11.5.1` (Node `24`, or upgrade npm on Node `22`), and **omit** `NPM_TOKEN` / `NODE_AUTH_TOKEN` so npm CLI authenticates via OIDC and attaches provenance against the public repository.

### 4. GitHub Pages subpath and static artifact gate

Primary references:
- [Using custom workflows with GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
- [Configuring a publishing source for your GitHub Pages site](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

Deployment requirements:

- Set repository **Settings -> Pages -> Source** to **GitHub Actions**.
- Build `dist/site/` cleanly via `npm run build`, upload `dist/site` with `actions/upload-pages-artifact`, and deploy with `actions/deploy-pages` (`permissions: { pages: write, id-token: write, contents: read }`).
- Subpath hosting: `site/build.mjs` emits strictly relative links (`./`, `../`, `../../`) so the site works at `https://gramblocks.github.io/gramblocks/` without a base-path rewrite. Note that `og:image` also uses a relative path (`./assets/brand/social-preview.png` on `index.html`) for subpath portability; if a canonical origin is later fixed for strict Open Graph crawlers, update `renderHead` then.

### 5. Tag and public announcement gate

- After Gates 1–4 succeed, tag `v0.1.0` on the approved commit and publish the GitHub Release from [release-notes-0.1.0.md](release-notes-0.1.0.md).
- Verify `npx @gramblocks/cli@0.1.0 --version` and the deployed Pages URL (`registry.json` and `/blocks/stars-checkout-bridge/index.html`) before posting external developer launch copy.
