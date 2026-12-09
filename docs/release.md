# Release runbook

`gramblocks/gramblocks` hosts the public source. The CLI is distributed through npm as `@gramblocks/cli`. Record the candidate commit and verification results before each release.

## Package and repository identity

| Surface | Exact identifier | Rehearsal status |
| --- | --- | --- |
| npm scope | `@gramblocks` | Verified owned by `sea-deep` ([foundation.md](foundation.md)) |
| Scoped npm package | `@gramblocks/cli` (`0.1.0`, bin `gramblocks` -> `bin/gramblocks.js`) | Public npm access, zero runtime npm dependencies, Node `>=22.15.0`, MIT |
| GitHub repository | `gramblocks/gramblocks` (`github:gramblocks/gramblocks`) | Public source |
| Static site artifact | `dist/site/` (built by `npm run build`) | Offline build only; not deployed |

Only `@gramblocks/cli` is planned under the `@gramblocks` scope. Do not invent or publish additional `@gramblocks/*` packages without a separate scope decision.

## Offline release rehearsal

Run the offline candidate verification locally before requesting any visibility or publication approval:

```bash
npm test
npm run build
npm run bench
npm run check:release
```

Pass `--json` to `node scripts/release-check.mjs --json` for a machine-readable report. Every check runs locally with `npm_config_offline=true` and writes no external state:

1. **Manifest check.** Verifies `@gramblocks/cli` metadata, MIT `LICENSE`, `README.md`, zero runtime dependencies, and public access on the intended npm registry.
2. **Snapshot reproducibility**. Rebuilds `registry/` via `scripts/build-registry.mjs` and checks byte-for-byte parity with `dist/registry.json`. The report derives the block and file counts from the snapshot.
3. **Tarball validation.** Runs `npm pack --json --silent --pack-destination <tmp>`, inspects `tar -tf` entries against the allowlist, and compares the packed registry with `dist/registry.json` byte for byte.
4. **Isolated `tgcloud` fixture install**: Installs the packed `.tgz` via `npm install --offline --no-audit --no-fund --save-dev` into a temporary `tgcloud` project containing existing `tgcloud/handlers/message.js` and `tgcloud/schema.js`, runs `npx --no -- gramblocks --version`, `list --json`, `view`, `add --dry-run`, full-catalogue `add`, `status --json`, and idempotent repeat `add`.
5. **Website and subpath consistency**. Builds the site into an isolated directory, checks the registry, embedded discovery data and source assets, and resolves relative links on every generated page. A second build verifies canonical URLs and social preview metadata with an HTTPS subpath.
6. **Brand and social asset bytes**: Validates byte equality, PNG IHDR dimensions (`social-preview.png` `1200x630`, `avatar.png` `512x512`), static SVG structure (`favicon.svg`, `logo-mark.svg`, `logo-wordmark.svg`), and self-hosted Hanken Grotesk font files + `OFL.txt`.

Use the [live verification runbook](live-verification.md) before claiming live runtime or payment verification. Keep `TGCLOUD_TOKEN` in the test environment, outside the repository and release configuration.

## Approval gates before launch

Do not change repository visibility, enable release workflows, publish to npm, or deploy Pages until each gate is explicitly approved by the maintainer.

### 1. Candidate CI and verification gate

- Confirm `.github/workflows/check.yml` passes on the Node `22.15.0` minimum and the latest Node `22` and `24` releases (`npm ci --ignore-scripts`, `npm test`, `npm run build:site`, `npm pack --dry-run`).
- Confirm `node scripts/release-check.mjs` exits `0`.
- Confirm launch notes and site copy match the recorded live workflow results for this candidate, including the native Mini App and Stars paths.

### 2. Repository visibility gate (`private` -> `public`)

- Audit commit history and working tree for stray secrets, tokens, or local artifacts (`.env*`, `.tgcloud/`, `*.tgz`).
- Confirm `LICENSE` (MIT) and `site/assets/fonts/OFL.txt` (SIL OFL 1.1) are intact.
- Confirm the public default branch points at the verified source. Approve GitHub Pages and npm publication through their own gates.

### 3. npm Trusted Publishing bootstrap and key approval gate

Primary references:
- [npm Trusted Publishers documentation](https://docs.npmjs.com/trusted-publishers)
- [npm Generating Provenance Statements documentation](https://docs.npmjs.com/generating-provenance-statements)

Bootstrap sequence and key controls:

1. **Account and 2FA approval**: Confirm 2FA is active on `sea-deep` (or the publishing `@gramblocks` org maintainer) and confirm `@gramblocks` organization publish permissions.
2. **Review the package.** Run `npm pack`, verify the artifact, and confirm the target version is available with `npm view @gramblocks/cli@<version> version`.
3. **Initial package bootstrap.** Use `npm publish ./gramblocks-cli-0.1.0.tgz --access public` with maintainer authentication. Confirm installation from npm in a clean Telegram project. Set up Trusted Publishing separately for future releases.
4. **Configure Trusted Publisher on npmjs.com**: In `npmjs.com` package settings (`Trusted Publisher`, or via `npm trust` with `npm >= 11.15.0`), register GitHub Actions with owner `gramblocks`, repository `gramblocks`, exact workflow filename (for example `publish.yml`), and an optional GitHub Environment protected by required maintainer reviewers. Note that newly created trusted publisher configs expire after 2 days if no publish uses them.
5. **Release workflow requirements**: Require `permissions: { id-token: write, contents: read }`, `npm >= 11.5.1` (Node `24`, or upgrade npm on Node `22`), and **omit** `NPM_TOKEN` / `NODE_AUTH_TOKEN` so npm CLI authenticates via OIDC and attaches provenance against the public repository.

### 4. GitHub Pages subpath and static artifact gate

Primary references:
- [Using custom workflows with GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
- [Configuring a publishing source for your GitHub Pages site](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

Deployment requirements:

- Set repository **Settings -> Pages -> Source** to **GitHub Actions**.
- Build with `GRAMBLOCKS_SITE_BASE=https://gramblocks.github.io/gramblocks/ npm run build` for the planned Pages project URL. Upload `dist/site` with `actions/upload-pages-artifact` and deploy with `actions/deploy-pages` (`permissions: { pages: write, id-token: write, contents: read }`). The base provides absolute canonical and social-preview URLs. Navigation and assets continue to use relative links.

### 5. Tag and public announcement gate

- After Gates 1–4 succeed, tag `v0.1.0` on the approved commit and publish the GitHub Release from [release-notes-0.1.0.md](release-notes-0.1.0.md).
- Verify `npx @gramblocks/cli@0.1.0 --version` and the deployed Pages URL (`registry.json` and `/blocks/stars-checkout-bridge/index.html`) before posting external developer launch copy.
