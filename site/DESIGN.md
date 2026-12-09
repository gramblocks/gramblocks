# GramBlocks Site Design Decisions

## Direction & Concept

- **Direction**: `The well-kept board` (`design-taste-frontend`, seed `687824035`).
- **Core concept**: A 12-column board of flat, filled rectangular tiles separated by tight gaps (`8px` desktop, `6px` mobile) and square `0px` corners. Rather than generic SaaS feature cards or decorative illustrations, real snapshot metadata, source code, dependency graphs, and local-pack install controls carry the visual hierarchy.
- **Craft floor**:
  - Headlines capped at 2 lines across `1440px`, `768px`, and `390px`.
  - Zero eyebrows/kickers above headings, zero decorative `01 / 02 / 03` numbering, zero gradients, zero box shadows at rest, zero hairline dividers outside real tables, form inputs, and `[data-ui]` interface fragments.
  - Monospace is restricted strictly to `<pre>`, `<code>`, `<kbd>`, and `<samp>`; tabular figures (`font-variant-numeric: tabular-nums`) align counts, versions, and byte sizes in Hanken Grotesk.

## Palette & Proportions

- **Ground (`--bg`)**: `#ffffff`
- **Tile surface (`--surface` / `--surface-strong`)**: `#f3f3f3` / `#e4e4e4`
- **Primary ink (`--ink`)**: `#232323` (`15.8:1` on `#ffffff`, `14.2:1` on `#f3f3f3`)
- **Muted ink (`--muted`)**: `#525252` (`7.0:1` on `#f3f3f3`)
- **Dark field (`--field-dark`)**: `#232323` with `#ffffff` ink and `#c2c2c2` secondary ink (`9.7:1`)
- **Code viewport (`--code-bg`)**: `#1a1a1a` with `#f2f2f2` ink
- **Mint accent (`--accent`)**: `#a1ffcb` paired with `#232323` ink (`13.7:1`), reserved for primary board actions, active explorer/filter states, the first-class `Payments` surface, and `payments` / `live` badges.

## Typography

- **Primary family**: Self-hosted variable **Hanken Grotesk** (`400–800`, SIL Open Font License 1.1 in `site/assets/fonts/OFL.txt`, WOFF2 `latin` and `latin-ext` subsets).
- **Fallback stack**: `"Hanken Grotesk", "Helvetica Neue", Arial, sans-serif`.
- **Scale**: Five steps (`--step-small` 13–14px, `--step-body` 16–18px, `--step-lead` 20–25px, `--step-head` 28–44px, `--step-display` 37.6–76px).

## Brand Identity & Independence

- GramBlocks is an independent open-source project unaffiliated with Telegram.
- **Mark**. A white chat bubble and a mint source block interlock on charcoal. The stepped gap preserves both silhouettes at favicon size. The avatar uses a full-bleed field for circular crops, and the wordmark outlines use Hanken Grotesk.
- **Committed brand assets** (`site/assets/brand/`): `logo-mark.svg`, `logo-wordmark.svg`, `favicon.svg`, `social-preview.png` (`1200×630`), and `avatar.png` (`512×512`).

## Architecture & Progressive Enhancement

- **Build (`site/build.mjs`)**: Zero-dependency Node ESM script reading `dist/registry.json` (or `--registry <path>` / `GRAMBLOCKS_REGISTRY`) and emitting `dist/site/` with:
  - `registry.json`: byte-for-byte identical copy of the input snapshot.
  - `index.html`: static catalogue, source explorer, dependency plan, installation guide, and a callback payload demo that runs the actual block.
  - `blocks/<id>/index.html` & `blocks/index.html`: per-block documentation, dependency closure in the CLI's lexical ID order (`resolveBlocks`), reverse dependents, integration steps, reference links, SHA-256 file inventory table, complete rendered source files, and a per-block source response for the explorer.
- **Subpath hosting**: All links and CSS asset references (`./assets/...`, `../../assets/...`, `./blocks/<id>/index.html`) are strictly relative so the static site works at root, under any URL subpath (e.g. `/gramblocks/`), or over `file://`. Canonical and Open Graph URLs stay omitted unless `--site-base` / `GRAMBLOCKS_SITE_BASE` is an explicit `https://` origin or directory. That flag emits `rel=canonical`, `og:url`, and an absolute `og:image`. The default build stays portable and offline.
- **Progressive enhancement (`site/src/site.js`)**:
  - Works with JavaScript disabled (all catalog blocks, default explorer source, default dependency plan, full per-block source pages, and the mobile section links are in the static HTML). The `Menu` control is only shown when JS can open it.
  - With JavaScript enabled: the server-rendered explorer tabs are hydrated on load, then switch blocks/files with lazy per-block source. Search, category, and verification filters that exist in the snapshot sync to the URL. A tier with no blocks, including `live` when nothing is live-verified, is not offered. Dependency closure and file ownership use the same lexical ID order as the CLI. The mobile `Menu` toggle supports `Escape`. Clipboard copy uses `navigator.clipboard`, then a textarea `execCommand('copy')`, then visible text selection, with `aria-live="polite"` announcements.
  - Catalogue and opening tiles stay visible. There is no scroll-reveal gate and no opacity hold. Opening tiles may ease in with a short move only.
- **Install guidance**: `npm pack` runs in the GramBlocks checkout. `npm install -D` of that tarball runs in the Telegram project directory, with `npm create @tgcloud/bot my-bot` as the reference for a new project. `gramblocks` commands are labeled as requiring the CLI to be installed. Copy does not imply publication on the public npm registry.

## Verification

Headless Chrome checked the built catalogue at 1440, 768, and 390 pixels. The initial explorer tabs hydrate and switch files, including arrow keys, before the block select changes. Phone controls are at least 44px, long reference URLs stay inside the viewport, and the block definition list is a padded three-column grid on desktop. With JavaScript disabled at 390px, section links stay visible and catalogue text is not hidden. The callback demo encodes the fixed `open` action. The inventory and source panels intentionally repeat their rows for scanability.
