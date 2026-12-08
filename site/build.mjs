#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexSnapshot, resolveBlocks } from '../lib/registry.js';
import { listRecipes } from '../lib/recipes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const CATEGORY_ORDER = ['payments', 'bot', 'mini-app', 'data', 'community', 'operations'];
const CATEGORY_LABELS = {
  payments: 'Payments',
  bot: 'Bot',
  'mini-app': 'Mini App',
  data: 'Data',
  community: 'Community',
  operations: 'Operations'
};

const VERIFICATION_META = {
  local: {
    label: 'local',
    summary: 'Verified on Node with input, behavior, or SQLite state tests.'
  },
  emulation: {
    label: 'emulation',
    summary: 'Verified against an SDK or database substitute.'
  },
  live: {
    label: 'live',
    summary: 'Verified with a reproducible check on the Telegram platform.'
  }
};

function normalizeSiteBase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid site base URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error('Site base must be an explicit https:// URL. Omit it for portable relative links.');
  }
  if (url.username || url.password) {
    throw new Error('Site base must not include a username or password.');
  }
  if (url.search || url.hash) {
    throw new Error('Site base must not include a query or hash.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const last = path.split('/').pop();
  if (last && last.includes('.')) {
    throw new Error('Site base must be an https origin or directory, not a file URL.');
  }
  return `${url.origin}${path}`;
}

function parseCliArgs(argv) {
  let registryPath = process.env.GRAMBLOCKS_REGISTRY || resolve(REPO_ROOT, 'dist/registry.json');
  let outDir = process.env.GRAMBLOCKS_SITE_OUT || resolve(REPO_ROOT, 'dist/site');
  let siteBase = process.env.GRAMBLOCKS_SITE_BASE || '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--registry' && argv[i + 1]) {
      registryPath = resolve(argv[++i]);
    } else if (arg.startsWith('--registry=')) {
      registryPath = resolve(arg.slice('--registry='.length));
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (arg.startsWith('--out=')) {
      outDir = resolve(arg.slice('--out='.length));
    } else if (arg === '--site-base') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--site-base requires an https URL');
      siteBase = argv[++i];
    } else if (arg.startsWith('--site-base=')) {
      siteBase = arg.slice('--site-base='.length);
    }
  }
  return {
    registryPath: resolve(registryPath),
    outDir: resolve(outDir),
    siteBase: normalizeSiteBase(siteBase),
  };
}

function readPackFilename() {
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
  const slug = String(pkg.name || '').replace(/^@/, '').replaceAll('/', '-');
  if (!slug || !pkg.version) throw new Error('package.json must include name and version for install examples');
  return `${slug}-${pkg.version}.tgz`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function formatCodeLines(content) {
  const lines = String(content || '').replace(/\n$/, '').split('\n');
  const pad = String(lines.length).length;
  return lines
    .map((line, idx) => `${String(idx + 1).padStart(pad, ' ')} | ${line}`)
    .join('\n');
}

function utf8Bytes(str) {
  return Buffer.byteLength(String(str || ''), 'utf8');
}

function lineCount(str) {
  if (!str) return 0;
  return String(str).replace(/\n$/, '').split('\n').length;
}

function extractSchemaSymbols(files) {
  const out = [];
  for (const file of files || []) {
    const matches = String(file.content || '').matchAll(/export\s+const\s+(gb[A-Za-z0-9_]*)\b/g);
    for (const m of matches) {
      out.push({ symbol: m[1], path: file.path });
    }
  }
  return out;
}

function lexicalDependencies(block) {
  return [...(block?.dependencies || [])].sort();
}

function resolveDependencyClosure(blockId, blockMap) {
  if (!blockMap.has(blockId)) return [];
  return resolveBlocks(blockMap, [blockId]);
}

function verificationCounts(blocks) {
  const counts = { local: 0, emulation: 0, live: 0 };
  for (const block of blocks) {
    for (const tier of new Set(block.verification || [])) {
      if (Object.hasOwn(counts, tier)) counts[tier] += 1;
    }
  }
  return counts;
}

function evidenceSummary(counts, total) {
  const recorded = ['local', 'emulation', 'live'].filter((tier) => counts[tier] > 0);
  const detail = recorded.map((tier) => `${tier} on ${counts[tier]} of ${total}`).join(', ');
  const current = detail
    ? `Current evidence in this snapshot: ${detail}.`
    : 'This snapshot does not record a verification tier.';
  if (counts.live > 0) return current;
  return `${current} Live platform checks are not in this catalogue, so there is no live filter.`;
}

function renderMarkSvg(size = 24, lightVariant = false) {
  const primary = lightVariant ? '#ffffff' : '#232323';
  return `<svg viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true" focusable="false">
    <path d="M4 4H40V20H20V44H40V60H4V4Z" fill="${primary}"/>
    <path d="M24 24H60V60H44V40H24V24Z" fill="#a1ffcb"/>
    <rect x="44" y="4" width="16" height="16" fill="${primary}"/>
  </svg>`;
}

function renderVerificationBadges(tiers) {
  const list = Array.isArray(tiers) && tiers.length ? tiers : ['local'];
  return list
    .map((tier) => {
      const safe = escapeHtml(tier);
      const cls =
        tier === 'live'
          ? 'badge badge-ver-live'
          : tier === 'emulation'
            ? 'badge badge-ver-emulation'
            : 'badge badge-ver-local';
      return `<span class="${cls}">${safe}</span>`;
    })
    .join('');
}

function renderCategoryBadge(category) {
  const label = CATEGORY_LABELS[category] || category;
  const cls = category === 'payments' ? 'badge badge-payments' : 'badge';
  return `<span class="${cls}">${escapeHtml(label)}</span>`;
}

function renderHead({ title, description, prefix, pagePath, siteBase = '' }) {
  const image = siteBase
    ? `${siteBase}/assets/brand/social-preview.png`
    : `${prefix}assets/brand/social-preview.png`;
  const canonical = siteBase
    ? `  <link rel="canonical" href="${escapeHtml(`${siteBase}/${pagePath}`)}">\n  <meta property="og:url" content="${escapeHtml(`${siteBase}/${pagePath}`)}">\n`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#232323">
${canonical}  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${escapeHtml(image)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${escapeHtml(image)}">
  <link rel="icon" type="image/svg+xml" href="${prefix}assets/brand/favicon.svg">
  <link rel="stylesheet" href="${prefix}assets/site.css">
  <script>document.documentElement.classList.add('js');</script>
</head>`;
}

function renderHeader({ prefix, activePage = 'home' }) {
  const catalogHref = activePage === 'home' ? '#catalog' : `${prefix}index.html#catalog`;
  const explorerHref = activePage === 'home' ? '#explorer' : `${prefix}index.html#explorer`;
  const installHref = activePage === 'home' ? '#install' : `${prefix}index.html#install`;
  const recipeHref = activePage === 'home' ? '#recipes' : `${prefix}index.html#recipes`;
  const actionHref = activePage === 'home' ? '#catalog' : `${prefix}index.html#catalog`;
  const actionLabel = activePage === 'home' ? 'Browse catalog' : 'All blocks';

  return `<header class="board-nav" aria-label="Primary">
    <a class="nav-brand" href="${prefix}index.html">
      ${renderMarkSvg(26, true)}
      <span>GramBlocks</span>
    </a>
    <button type="button" class="nav-menu-toggle" aria-expanded="false" aria-controls="primary-nav-links">Menu</button>
    <nav id="primary-nav-links" class="nav-links-tile" aria-label="Sections">
      <a href="${catalogHref}">Catalog</a>
      <a href="${explorerHref}">Explorer</a>
      <a href="${installHref}">Install</a>
      <a href="${recipeHref}">Recipes</a>
      <a href="${prefix}registry.json">registry.json</a>
    </nav>
    <a class="nav-action-tile" href="${actionHref}">
      <span>${actionLabel}</span>
      <span aria-hidden="true">&#8599;</span>
    </a>
  </header>`;
}

function renderFooter({ prefix }) {
  return `<footer class="site-footer">
    <div class="footer-mark-band">
      <div class="footer-wordmark">
        ${renderMarkSvg(68, true)}
        <span>GramBlocks</span>
      </div>
      <nav class="footer-links" aria-label="Footer">
        <a href="${prefix}index.html#catalog">Catalog</a>
        <a href="${prefix}index.html#explorer">Explorer</a>
        <a href="${prefix}index.html#install">Local install</a>
        <a href="${prefix}index.html#brand">Brand</a>
        <a href="${prefix}registry.json">registry.json</a>
      </nav>
    </div>
    <div class="footer-bottom">
      <p>Independent open-source project, unaffiliated with Telegram. MIT License. Typeface: Hanken Grotesk (SIL OFL 1.1).</p>
      <a class="btn btn-mint" href="${prefix}registry.json">Download snapshot JSON</a>
    </div>
  </footer>`;
}

function renderHomePage(snapshot, blockMap, dependentsMap, { siteBase = '', packFile } = {}) {
  const blocks = snapshot.blocks || [];
  const recipes = listRecipes(blockMap);
  const tierCounts = verificationCounts(blocks);
  const packName = packFile || readPackFilename();
  const installTarballCmd = `npm install -D /path/to/${packName}`;
  const categoryCounts = new Map();
  for (const cat of CATEGORY_ORDER) categoryCounts.set(cat, 0);
  for (const b of blocks) {
    categoryCounts.set(b.category, (categoryCounts.get(b.category) || 0) + 1);
  }

  const paymentBlocks = blocks.filter((b) => b.category === 'payments');
  const featuredBlock =
    paymentBlocks.find((b) => (b.files || []).length > 0) ||
    blocks.find((b) => (b.dependencies || []).length > 0 && (b.files || []).length > 0) ||
    blocks[0] ||
    null;

  const resolverDefault =
    blocks.find((b) => b.category === 'payments' && (b.dependencies || []).length > 0) ||
    blocks.find((b) => (b.dependencies || []).length > 0) ||
    featuredBlock;

  const defaultFile = featuredBlock?.files?.[0] || null;
  const featuredDeps = featuredBlock ? lexicalDependencies(featuredBlock) : [];
  const defaultExplorerCmd = featuredBlock ? `npx --no -- gramblocks add ${featuredBlock.id}` : 'npx --no -- gramblocks list';
  const tierOptionsHtml = ['local', 'emulation', 'live']
    .filter((tier) => tierCounts[tier] > 0)
    .map((tier) => `<option value="${escapeHtml(tier)}">${escapeHtml(tier)}</option>`)
    .join('');
  const liveEvidence = tierCounts.live > 0
    ? 'Reproducible check against the actual Telegram platform with the scope recorded.'
    : 'Not recorded in this snapshot. A live tier would require a reproducible check on Telegram, with the scope written down.';

  const resolverPlan = resolverDefault ? resolveDependencyClosure(resolverDefault.id, blockMap) : [];
  const resolverFiles = [];
  const resolverSchemas = [];
  for (const b of resolverPlan) {
    for (const f of b.files || []) {
      resolverFiles.push({ owner: b.id, path: f.path, sha256: f.sha256 });
    }
    for (const sym of extractSchemaSymbols(b.files)) {
      resolverSchemas.push(sym);
    }
  }

  const orderedCatalogBlocks = blocks.slice().sort((a, b) => {
    if (a.category === 'payments' && b.category !== 'payments') return -1;
    if (b.category === 'payments' && a.category !== 'payments') return 1;
    return a.id.localeCompare(b.id);
  });

  const blockOptionsHtml = blocks
    .map(
      (b) =>
        `<option value="${escapeHtml(b.id)}"${featuredBlock && b.id === featuredBlock.id ? ' selected' : ''}>${escapeHtml(b.id)} (${escapeHtml(b.category)})</option>`
    )
    .join('');

  const resolverOptionsHtml = blocks
    .map(
      (b) =>
        `<option value="${escapeHtml(b.id)}"${resolverDefault && b.id === resolverDefault.id ? ' selected' : ''}>${escapeHtml(b.id)} (${escapeHtml(b.category)})</option>`
    )
    .join('');

  const categoryButtonsHtml = [
    `<button type="button" class="filter-btn" data-category-btn="all" aria-pressed="true">All <span class="tnum">(${blocks.length})</span></button>`,
    ...CATEGORY_ORDER.map((cat) => {
      const count = categoryCounts.get(cat) || 0;
      const label = CATEGORY_LABELS[cat] || cat;
      return `<button type="button" class="filter-btn" data-category-btn="${escapeHtml(cat)}" data-category="${escapeHtml(cat)}" aria-pressed="false">${escapeHtml(label)} <span class="tnum">(${count})</span></button>`;
    })
  ].join('');

  const catalogRowsHtml = orderedCatalogBlocks
    .map((block) => {
      const files = block.files || [];
      const deps = lexicalDependencies(block);
      const ver = block.verification || [];
      const fileSummary = files.map((f) => f.path).join(' ');
      const searchText = [
        block.id,
        block.name,
        block.description,
        block.category,
        ...ver,
        ...deps,
        fileSummary
      ].join(' ');
      const blockHref = `./blocks/${encodeURIComponent(block.id)}/index.html`;
      const cmd = `npx --no -- gramblocks add ${block.id}`;
      const rowCls = block.category === 'payments' ? 'block-row is-payments' : 'block-row';
      const depLinks = deps.length
        ? deps
            .map(
              (d) =>
                `<a href="./blocks/${encodeURIComponent(d)}/index.html"><code>${escapeHtml(d)}</code></a>`
            )
            .join(', ')
        : 'None';

      return `<article class="${rowCls}" data-category="${escapeHtml(block.category)}" data-verification="${escapeHtml(ver.join(','))}" data-search="${escapeHtml(searchText)}">
        <div class="block-row-identity">
          <a class="block-row-title" href="${blockHref}">${escapeHtml(block.name)}</a>
          <div class="block-row-sub">
            <code>${escapeHtml(block.id)}</code>
            <span class="tnum">v${escapeHtml(block.version)}</span>
          </div>
          <div class="badge-row">
            ${renderCategoryBadge(block.category)}
            ${renderVerificationBadges(ver)}
          </div>
        </div>
        <div class="block-row-desc">
          <p>${escapeHtml(block.description)}</p>
          <div class="block-row-files">
            <span class="tnum">${files.length} file${files.length === 1 ? '' : 's'}:</span>
            ${files.map((f) => `<code>${escapeHtml(f.path)}</code>`).join(' ')}
          </div>
        </div>
        <div class="block-row-meta">
          <div>
            <strong>Dependencies:</strong> ${depLinks}
          </div>
          <div>
            <strong>Used by:</strong> <span class="tnum">${(dependentsMap.get(block.id) || []).length}</span> block(s)
          </div>
        </div>
        <div class="block-row-actions">
          <a class="btn btn-dark" href="${blockHref}">Docs &amp; source</a>
          <button type="button" class="btn btn-surface" data-inspect-block="${escapeHtml(block.id)}">Load in explorer</button>
          <button type="button" class="btn-copy btn-copy-light" data-copy="${escapeHtml(cmd)}">Copy install</button>
        </div>
      </article>`;
    })
    .join('\n');

  const paymentsHighlightHtml = paymentBlocks.length
    ? `<ul class="payments-list">
        ${paymentBlocks
          .map(
            (b) => `<li class="payments-item">
            <div>
              <a href="./blocks/${encodeURIComponent(b.id)}/index.html">${escapeHtml(b.name)}</a>
              <div class="tnum" style="font-size: var(--step-small);"><code>${escapeHtml(b.id)}</code> v${escapeHtml(b.version)}</div>
            </div>
            <div class="badge-row">${renderVerificationBadges(b.verification)}</div>
          </li>`
          )
          .join('')}
      </ul>`
    : `<p>No payments blocks are present in this snapshot yet. Payments blocks enforce server-verified orders and conditional fulfillment.</p>`;

  const explorerTabsHtml = (featuredBlock?.files || [])
    .map(
      (f, idx) =>
        `<button type="button" class="ui-tab" role="tab" aria-selected="${idx === 0 ? 'true' : 'false'}" title="${escapeHtml(f.path)}">${escapeHtml(f.path.split('/').slice(-1)[0])}</button>`
    )
    .join('');

  return `${renderHead({
    title: 'GramBlocks — Composable source blocks for Telegram Serverless',
    description:
      'Independent open-source registry of bot, Mini App, and payment source blocks for Telegram Serverless.',
    prefix: './',
    pagePath: '',
    siteBase,
  })}
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div id="live-announcer" class="sr-only" aria-live="polite"></div>

  <div class="board-shell">
    ${renderHeader({ prefix: './', activePage: 'home' })}

    <main id="main-content" class="board-grid">
      <!-- Opening Board -->
      <section class="tile hero-identity" aria-labelledby="hero-heading" data-rise style="--i:0">
        <div style="display: grid; gap: 18px;">
          <h1 id="hero-heading">GramBlocks</h1>
          <p class="hero-lead">Composable source files for Telegram Serverless bots, Mini Apps, and Stars payments. Inspect the code, check dependencies, and install locally.</p>
          <div class="hero-actions">
            <a class="btn btn-dark" href="#recipes">Choose a bot recipe</a>
            <a class="text-link" href="./registry.json">Machine snapshot (registry.json)</a>
          </div>
        </div>
        ${blockMap.has('callback-router') ? `<form class="callback-demo" id="callback-demo" data-callback-route="open">
          <h2>Try a callback</h2>
          <p id="callback-fixed" class="callback-fixed">Action is fixed to <code>open</code>. Only the payload is editable (<code>gb:open:&lt;payload&gt;</code>).</p>
          <label for="callback-payload">Payload</label>
          <div class="callback-demo-row">
            <input id="callback-payload" type="text" value="profile" maxlength="128" spellcheck="false" aria-describedby="callback-fixed">
            <button class="btn btn-dark" type="submit">Encode</button>
          </div>
          <output for="callback-payload"><code id="callback-output">gb:open:profile · 15 / 64 bytes</code></output>
        </form>` : ''}
      </section>

      <!-- Operational Live Source & Manifest Explorer -->
      <section id="explorer" class="tile hero-explorer" data-ui aria-labelledby="explorer-heading" data-rise style="--i:1">
        <div class="ui-head">
          <div>
            <h2 id="explorer-heading" style="font-size: var(--step-lead); margin: 0;">Source explorer</h2>
          </div>
          <div class="ui-controls">
            <label for="explorer-block" class="sr-only">Select block to inspect</label>
            <select id="explorer-block" class="ui-select">
              ${blockOptionsHtml || '<option value="">No blocks in snapshot</option>'}
            </select>
            ${
              featuredBlock
                ? `<a id="explorer-docs-link" class="btn btn-mint" href="./blocks/${encodeURIComponent(featuredBlock.id)}/index.html">Open block docs</a>`
                : ''
            }
          </div>
        </div>
        <div id="explorer-tabs" class="ui-tabs" role="tablist" aria-label="Block files">
          ${explorerTabsHtml}
        </div>
        <div class="ui-code-meta">
          <code id="explorer-file-path">${escapeHtml(defaultFile ? defaultFile.path : 'No file selected')}</code>
          <div style="display: flex; align-items: center; gap: 12px;">
            <span id="explorer-file-hash" class="tnum">${
              defaultFile
                ? `sha256:${escapeHtml(defaultFile.sha256.slice(0, 12))} · ${utf8Bytes(defaultFile.content)} B`
                : ''
            }</span>
            <button type="button" id="explorer-copy-file" class="btn-copy" data-copy="${escapeHtml(defaultFile ? defaultFile.content : '')}">Copy file</button>
          </div>
        </div>
        <pre class="ui-pre"><code id="explorer-code">${escapeHtml(defaultFile ? formatCodeLines(defaultFile.content) : '// Empty snapshot')}</code></pre>
        <div class="ui-foot">
          <div class="ui-meta-row">
            <span id="explorer-deps">${
              featuredDeps.length
                ? `Requires: ${escapeHtml(featuredDeps.join(', '))}`
                : 'Requires: none (standalone)'
            }</span>
          </div>
          <div class="ui-cmd-block">
            <p class="cmd-requires">Requires the GramBlocks CLI installed in the project</p>
            <div class="ui-cmd">
              <code id="explorer-cmd">${escapeHtml(defaultExplorerCmd)}</code>
              <button type="button" id="explorer-copy-cmd" class="btn-copy" data-copy="${escapeHtml(defaultExplorerCmd)}">Copy command</button>
            </div>
          </div>
        </div>
      </section>

      <!-- First-class Payments & Monetisation Tile -->
      <section class="tile tile-mint span-6" aria-labelledby="payments-heading" data-rise style="--i:2">
        <div style="display: grid; gap: 12px;">
          <h2 id="payments-heading">Payments first-class</h2>
          <p>Stars invoices, pre-checkout verification, idempotent fulfillment, and recurring passes ship with server-side authority and adverse replay checks.</p>
        </div>
        ${paymentsHighlightHtml}
        <div class="hero-actions">
          <button type="button" class="btn btn-dark" data-jump-category="payments">Filter payments blocks</button>
        </div>
      </section>

      <!-- Quick Local Pack Install Tile -->
      <section class="tile tile-dark span-6" aria-labelledby="quick-pack-heading" data-rise style="--i:3">
        <div style="display: grid; gap: 12px;">
          <h2 id="quick-pack-heading">Local pack install</h2>
          <p class="dark-muted">GramBlocks is not published to the public npm registry. Pack in the GramBlocks checkout, then install that tarball in the Telegram project.</p>
        </div>
        <div class="cmd-step">
          <p class="cmd-requires">GramBlocks checkout</p>
          <div class="cmd-box">
            <code id="quick-pack-cmd">npm pack</code>
            <button type="button" class="btn-copy" data-copy-target="quick-pack-cmd">Copy command</button>
          </div>
        </div>
        <div class="cmd-step">
          <p class="cmd-requires">Telegram project directory. New bot: <code>npm create @tgcloud/bot my-bot</code></p>
          <div class="cmd-box">
            <code id="quick-install-cmd">${escapeHtml(installTarballCmd)}</code>
            <button type="button" class="btn-copy" data-copy-target="quick-install-cmd">Copy command</button>
          </div>
        </div>
        <div class="cmd-step">
          <p class="cmd-requires">Requires the GramBlocks CLI installed in that project</p>
          <div class="cmd-box">
            <code id="quick-add-cmd">${escapeHtml(defaultExplorerCmd)}</code>
            <button type="button" class="btn-copy" data-copy-target="quick-add-cmd">Copy add</button>
          </div>
        </div>
      </section>

      <section id="recipes" class="tile span-12" aria-labelledby="recipes-heading">
        <div>
          <h2 id="recipes-heading">Bot recipes</h2>
          <p>Install a set of compatible blocks for the bot you’re building. Start with a dry run to review the files.</p>
        </div>
        ${recipes.length ? `<ul>
          ${recipes.map(recipe => `<li><details>
            <summary><strong>${escapeHtml(recipe.name)}</strong> · ${escapeHtml(recipe.description)}</summary>
            <p>${recipe.plan.length} blocks including dependencies.</p>
            <p><code>npx --no -- gramblocks add @${escapeHtml(recipe.id)} --dry-run</code></p>
            <ul>${recipe.steps.map(step => `<li>${escapeHtml(step)}</li>`).join('')}</ul>
            <p>${recipe.roots.map(id => `<a href="./blocks/${escapeHtml(id)}/index.html">${escapeHtml(blockMap.get(id).name)}</a>`).join(', ')}</p>
          </details></li>`).join('')}
        </ul>` : '<p>This registry snapshot has no complete recipe. Browse individual blocks below.</p>'}
        <div class="hero-actions">
          <a class="text-link" href="./recipes.json">Recipe JSON</a>
          <a class="text-link" href="./llms.txt">Coding agent guide</a>
        </div>
      </section>

      <!-- Catalog & Discovery Board -->
      <section id="catalog" class="tile span-12 catalog-header" aria-labelledby="catalog-heading">
        <div class="catalog-head-top">
          <div>
            <h2 id="catalog-heading">Block registry</h2>
            <p class="light-muted" style="margin-top: 8px;">Every entry maps directly to <code>registry.json</code>, including file paths, SHA-256 digests, dependencies, and verification tiers.</p>
          </div>
          <p id="catalog-count" class="tnum" aria-live="polite" style="font-weight: 600;">Showing ${blocks.length} of ${blocks.length} blocks</p>
        </div>

        <form class="filter-bar" role="search" onsubmit="return false;">
          <div class="field-group">
            <label for="catalog-search">Search blocks, paths, or dependencies</label>
            <input id="catalog-search" class="search-input" type="search" placeholder="Filter by id, stars, initData, path..." autocomplete="off">
          </div>
          <div class="field-group">
            <label id="category-filter-label">Category</label>
            <div class="filter-pills" role="group" aria-labelledby="category-filter-label">
              ${categoryButtonsHtml}
            </div>
          </div>
          <div class="field-group">
            <label for="catalog-tier">Verification tier</label>
            <select id="catalog-tier" class="tier-select">
              <option value="all">All tiers</option>
              ${tierOptionsHtml}
            </select>
          </div>
        </form>
      </section>

      <div class="span-12 catalog-board">
        ${
          blocks.length
            ? catalogRowsHtml
            : `<div class="empty-state"><p>No blocks found in this registry snapshot. Run <code>npm run build:registry</code> and rebuild.</p></div>`
        }
        <div id="catalog-empty" class="empty-state" hidden>
          <p>No blocks match the active search and filter criteria.</p>
          <button type="button" id="catalog-reset" class="btn btn-dark">Reset filters</button>
        </div>
      </div>

      <!-- Second Operational Control: Real Snapshot Dependency & File Ownership Resolver -->
      <section id="resolver" class="tile span-12" style="padding: 0; background: var(--field-dark); color: var(--field-dark-ink);" data-ui aria-labelledby="resolver-heading">
        <div class="ui-head">
          <div>
            <h2 id="resolver-heading" style="font-size: var(--step-lead); margin: 0;">Dependency &amp; file install plan</h2>
          </div>
          <div class="ui-controls">
            <label for="resolver-block" class="sr-only">Target block for dependency plan</label>
            <select id="resolver-block" class="ui-select">
              ${resolverOptionsHtml || '<option value="">No blocks</option>'}
            </select>
          </div>
        </div>
        <div class="resolver-body">
          <div style="display: grid; gap: 12px; align-content: start;">
            <h3 style="font-size: var(--step-body); color: var(--field-dark-ink);">Ordered install closure</h3>
            <ol id="resolver-steps" class="resolver-list">
              ${resolverPlan
                .map(
                  (b) => `<li>
                <span><a href="./blocks/${encodeURIComponent(b.id)}/index.html">${escapeHtml(b.id)}</a><span class="dark-muted"> · ${resolverDefault && b.id === resolverDefault.id ? 'requested' : 'dependency'}</span></span>
                <span class="tnum dark-muted">v${escapeHtml(b.version)} · ${(b.files || []).length} file${(b.files || []).length === 1 ? '' : 's'}</span>
              </li>`
                )
                .join('')}
            </ol>
            <p id="resolver-schemas" style="font-size: var(--step-small); color: var(--field-dark-muted);">${
              resolverSchemas.length
                ? `Schema exports to re-export in tgcloud/schema.js: ${escapeHtml(resolverSchemas.map((s) => s.symbol).join(', '))}`
                : 'Schema exports: none required for this install plan.'
            }</p>
          </div>
          <div style="display: grid; gap: 12px; align-content: start;">
            <h3 style="font-size: var(--step-body); color: var(--field-dark-ink);">Owned project destination files</h3>
            <ul id="resolver-files" class="resolver-list">
              ${resolverFiles
                .map(
                  (f) => `<li>
                <code>${escapeHtml(f.path)}</code>
                <span class="tnum dark-muted">${escapeHtml(f.owner)} · ${escapeHtml(f.sha256.slice(0, 8))}</span>
              </li>`
                )
                .join('')}
            </ul>
          </div>
        </div>
        <div class="ui-foot">
          <span class="dark-muted" style="font-size: var(--step-small);">Lexical install order, the same closure the CLI uses, from snapshot dependencies and file digests.</span>
          <div class="ui-cmd-block">
            <p class="cmd-requires">Requires the GramBlocks CLI installed in the project</p>
            <div class="ui-cmd">
              <code id="resolver-cmd">${escapeHtml(resolverDefault ? `npx --no -- gramblocks add ${resolverDefault.id}` : 'npx --no -- gramblocks list')}</code>
              <button type="button" id="resolver-copy" class="btn-copy" data-copy="${escapeHtml(resolverDefault ? `npx --no -- gramblocks add ${resolverDefault.id}` : 'npx --no -- gramblocks list')}">Copy plan command</button>
            </div>
          </div>
        </div>
      </section>

      <!-- Install Guidance & Contract Verification -->
      <section id="install" class="tile span-7" aria-labelledby="install-heading">
        <h2 id="install-heading">Install via local pack</h2>
        <p>GramBlocks is not published to the public npm registry. Pack the CLI in the GramBlocks checkout, then install that tarball in your Telegram Serverless project. Installed source stays in the project for you to edit.</p>
        <ol class="step-list">
          <li>
            <strong>Pack in the GramBlocks checkout</strong>
            <p style="margin-top: 6px;">Run this in the GramBlocks repository. It writes a local tarball and does not publish.</p>
            <div class="cmd-box-light" style="margin-top: 8px;">
              <code id="step-pack-cmd">npm pack</code>
              <button type="button" class="btn-copy btn-copy-light" data-copy-target="step-pack-cmd">Copy</button>
            </div>
          </li>
          <li>
            <strong>Install the tarball in the Telegram project</strong>
            <p style="margin-top: 6px;">Run this in the project directory. Start a new bot with <code>npm create @tgcloud/bot my-bot</code> if you need one, then install the tarball from the checkout.</p>
            <div class="cmd-box-light" style="margin-top: 8px;">
              <code id="step-install-cmd">${escapeHtml(installTarballCmd)}</code>
              <button type="button" class="btn-copy btn-copy-light" data-copy-target="step-install-cmd">Copy</button>
            </div>
          </li>
          <li>
            <strong>Add a block and its dependencies</strong>
            <p class="cmd-requires" style="margin-top: 6px;">Requires the GramBlocks CLI installed in that project.</p>
            <div class="cmd-box-light" style="margin-top: 8px;">
              <code id="step-add-cmd">npx --no -- gramblocks add ${escapeHtml(featuredBlock ? featuredBlock.id : 'example-block')}</code>
              <button type="button" class="btn-copy btn-copy-light" data-copy-target="step-add-cmd">Copy</button>
            </div>
          </li>
          <li>
            <strong>Wire opt-in exports and schema fragments</strong>
            <p style="margin-top: 6px;">Installer runs preserve existing update handlers, project config, and <code>tgcloud/schema.js</code>. Re-export any <code>gb_*</code> table definitions manually, review the migration, and verify locally with <code>npm test</code> before deploying.</p>
          </li>
        </ol>
      </section>

      <section class="tile tile-dark span-5" aria-labelledby="verification-heading">
        <h2 id="verification-heading">Verification tiers</h2>
        <p class="dark-muted">Badges on each block record only what reproducible tests in this snapshot actually support.</p>
        <p class="dark-muted">${escapeHtml(evidenceSummary(tierCounts, blocks.length))}</p>
        <table class="tier-table">
          <thead>
            <tr>
              <th>Tier</th>
              <th>Evidence standard</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><span class="badge badge-ver-local">local</span></td>
              <td>Node tests covering inputs, behavior, SQLite constraints, or adverse replay cases.</td>
            </tr>
            <tr>
              <td><span class="badge badge-ver-emulation">emulation</span></td>
              <td>Tests against a substitute Bot API client, WebApp launch payload, or database.</td>
            </tr>
            <tr>
              <td><span class="badge badge-ver-live">live</span></td>
              <td>${escapeHtml(liveEvidence)}</td>
            </tr>
          </tbody>
        </table>
        <div class="hero-actions">
          <a class="btn btn-mint" href="./registry.json">Inspect raw registry.json</a>
        </div>
      </section>

      <!-- Brand Guidance & Real Raster/SVG Assets -->
      <section id="brand" class="tile span-6" aria-labelledby="brand-heading">
        <h2 id="brand-heading">Brand &amp; independence</h2>
        <p>GramBlocks is an independent open-source project unaffiliated with Telegram. Use interlocking rectangular block geometry and avoid Telegram’s paper-plane mark or brand blue.</p>
        <div class="brand-swatches" aria-label="Color palette">
          <div class="swatch" style="background: #ffffff; color: #232323;">
            <strong>White</strong>
            <code>#ffffff</code>
          </div>
          <div class="swatch" style="background: #e4e4e4; color: #232323;">
            <strong>Board</strong>
            <code>#f3f3f3</code>
          </div>
          <div class="swatch" style="background: #232323; color: #ffffff;">
            <strong>Ink</strong>
            <code>#232323</code>
          </div>
          <div class="swatch" style="background: #a1ffcb; color: #232323;">
            <strong>Mint</strong>
            <code>#a1ffcb</code>
          </div>
        </div>
        <div class="asset-links">
          <a href="./assets/brand/logo-mark.svg">logo-mark.svg</a>
          <a href="./assets/brand/logo-wordmark.svg">logo-wordmark.svg</a>
          <a href="./assets/brand/favicon.svg">favicon.svg</a>
          <a href="./assets/brand/social-preview.png">social-preview.png</a>
          <a href="./assets/brand/avatar.png">avatar.png</a>
          <a href="./assets/fonts/OFL.txt">Hanken Grotesk OFL</a>
        </div>
      </section>

      <section class="tile span-6" aria-labelledby="brand-assets-heading">
        <h2 id="brand-assets-heading">Brand assets</h2>
        <div class="brand-specimens">
          <figure class="specimen-frame">
            <img src="./assets/brand/social-preview.png" width="1200" height="630" alt="GramBlocks social preview card showing interlocking block mark and Hanken Grotesk typography">
            <figcaption>
              <span>Social preview</span>
              <span class="tnum">1200 × 630 PNG</span>
            </figcaption>
          </figure>
          <figure class="specimen-frame">
            <img src="./assets/brand/avatar.png" width="512" height="512" alt="GramBlocks square avatar with interlocking white and mint geometric blocks on dark charcoal">
            <figcaption>
              <span>Square avatar</span>
              <span class="tnum">512 × 512 PNG</span>
            </figcaption>
          </figure>
        </div>
      </section>
    </main>

    ${renderFooter({ prefix: './' })}
  </div>

  <script id="registry-snapshot" type="application/json">${safeJsonForScript({
    schemaVersion: snapshot.schemaVersion,
    blocks: snapshot.blocks.map(({ id, version, dependencies, files }) => ({
      id, version, dependencies: [...dependencies].sort(), files: files.map((file) => ({
        path: file.path, sha256: file.sha256, bytes: utf8Bytes(file.content),
        schemas: extractSchemaSymbols([file]).map(({ symbol }) => symbol),
        ...(id === featuredBlock?.id ? { content: file.content } : {}),
      })),
    })),
  })}</script>
  <script src="./assets/site.js" defer></script>
</body>
</html>
`;
}

function renderBlockPage(block, index, snapshot, blockMap, dependentsMap, { siteBase = '' } = {}) {
  const blocks = snapshot.blocks || [];
  const prevBlock = index > 0 ? blocks[index - 1] : null;
  const nextBlock = index < blocks.length - 1 ? blocks[index + 1] : null;

  const files = block.files || [];
  const deps = lexicalDependencies(block);
  const dependents = dependentsMap.get(block.id) || [];
  const closure = resolveDependencyClosure(block.id, blockMap);
  const schemas = extractSchemaSymbols(files);
  const installCmd = `npx --no -- gramblocks add ${block.id}`;

  const filesTableRows = files
    .map((f, idx) => {
      const anchor = `file-${idx + 1}`;
      return `<tr>
        <td><a href="#${anchor}"><code>${escapeHtml(f.path)}</code></a></td>
        <td class="tnum">${lineCount(f.content)} lines</td>
        <td class="tnum">${utf8Bytes(f.content)} B</td>
        <td><code>${escapeHtml(f.sha256)}</code></td>
      </tr>`;
    })
    .join('\n');

  const sourceCardsHtml = files
    .map((f, idx) => {
      const anchor = `file-${idx + 1}`;
      return `<article id="${anchor}" class="tile span-12 block-source-card" data-ui>
        <div class="ui-head">
          <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 12px;">
            <code style="font-size: var(--step-body); color: var(--accent);">${escapeHtml(f.path)}</code>
            <span class="tnum dark-muted" style="font-size: var(--step-small);">${lineCount(f.content)} lines · ${utf8Bytes(f.content)} B</span>
          </div>
          <button type="button" class="btn-copy" data-copy="${escapeHtml(f.content)}">Copy file</button>
        </div>
        <div class="ui-code-meta">
          <span>SHA-256: <code>${escapeHtml(f.sha256)}</code></span>
          <span>Target: <code>${escapeHtml(f.path)}</code></span>
        </div>
        <pre class="ui-pre"><code>${escapeHtml(formatCodeLines(f.content))}</code></pre>
      </article>`;
    })
    .join('\n');

  const sourcesHtml = (block.sources || [])
    .map(
      (url) =>
        `<li><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></li>`
    )
    .join('');

  return `${renderHead({
    title: `${block.name} (${block.id}) — GramBlocks`,
    description: block.description,
    prefix: '../../',
    pagePath: `blocks/${block.id}/`,
    siteBase,
  })}
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div id="live-announcer" class="sr-only" aria-live="polite"></div>

  <div class="board-shell">
    ${renderHeader({ prefix: '../../', activePage: 'block' })}

    <main id="main-content" class="board-grid">
      <!-- Block Hero Header -->
      <section class="tile span-7 ${block.category === 'payments' ? 'tile-mint' : ''}" aria-labelledby="block-heading" data-rise style="--i:0">
        <div style="display: grid; gap: 14px;">
          <h1 id="block-heading" style="font-size: clamp(2rem, 1.3rem + 3.4vw, 4.1rem);">${escapeHtml(block.name)}</h1>
          <div class="badge-row">
            ${renderCategoryBadge(block.category)}
            ${renderVerificationBadges(block.verification)}
          </div>
          <p class="hero-lead">${escapeHtml(block.description)}</p>
        </div>
        <div class="hero-actions">
          <a class="btn btn-dark" href="#files">Inspect source (${files.length})</a>
          <a class="text-link" href="../../index.html#catalog">Back to catalog</a>
        </div>
      </section>

      <!-- Install & Closure Tile -->
      <section class="tile tile-dark span-5" aria-labelledby="install-block-heading" data-rise style="--i:1">
        <div style="display: grid; gap: 10px;">
          <h2 id="install-block-heading" style="font-size: var(--step-lead);">Install command</h2>
          <p class="cmd-requires">Requires the GramBlocks CLI installed in the project. Pack it with <code>npm pack</code> in the GramBlocks checkout, then install the tarball in the Telegram project. See the <a href="../../index.html#install">install guide</a>.</p>
          <div class="cmd-box">
            <code id="block-install-cmd">${escapeHtml(installCmd)}</code>
            <button type="button" class="btn-copy" data-copy-target="block-install-cmd">Copy command</button>
          </div>
        </div>
        <dl class="snapshot-dl block-meta-dl">
          <div>
            <dt>Block ID</dt>
            <dd><code>${escapeHtml(block.id)}</code></dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd class="tnum">v${escapeHtml(block.version)}</dd>
          </div>
          <div>
            <dt>Files</dt>
            <dd class="tnum">${files.length}</dd>
          </div>
        </dl>
      </section>

      <!-- Dependencies & Reverse Dependents -->
      <section class="tile span-6" aria-labelledby="deps-heading">
        <h2 id="deps-heading">Dependencies &amp; install order</h2>
        <p>Ordered install closure from <code>registry.json</code>, using the CLI's lexical dependency order:</p>
        <ol class="step-list">
          ${closure
            .map((b) => {
              const isSelf = b.id === block.id;
              return `<li>
                <a href="${isSelf ? '#block-heading' : `../${encodeURIComponent(b.id)}/index.html`}"><strong>${escapeHtml(b.name)}</strong></a>
                (<code>${escapeHtml(b.id)}</code>, v${escapeHtml(b.version)})
                ${isSelf ? '— target block' : '— required dependency'}
              </li>`;
            })
            .join('')}
        </ol>
        <p style="font-size: var(--step-small); color: var(--muted);">
          Direct dependencies: ${
            deps.length
              ? deps
                  .map(
                    (d) =>
                      `<a href="../${encodeURIComponent(d)}/index.html"><code>${escapeHtml(d)}</code></a>`
                  )
                  .join(', ')
              : 'None'
          }.
          Required by: ${
            dependents.length
              ? dependents
                  .map(
                    (d) =>
                      `<a href="../${encodeURIComponent(d)}/index.html"><code>${escapeHtml(d)}</code></a>`
                  )
                  .join(', ')
              : 'No other blocks in snapshot'
          }.
        </p>
      </section>

      <!-- Integration Instructions & Sources -->
      <section class="tile span-6" aria-labelledby="integration-heading">
        <h2 id="integration-heading">Integration steps</h2>
        <ol class="step-list">
          ${(block.integration || []).map((step) => `<li>${escapeHtml(step)}</li>`).join('') || '<li>Wire exported functions into your Telegram Serverless project.</li>'}
        </ol>
        ${
          schemas.length
            ? `<p style="font-size: var(--step-small);">Schema exports detected in source: ${schemas.map((s) => `<code>${escapeHtml(s.symbol)}</code>`).join(', ')}</p>`
            : ''
        }
        ${
          sourcesHtml
            ? `<div class="reference-block">
                <strong>Reference documentation</strong>
                <ul class="reference-links">
                  ${sourcesHtml}
                </ul>
              </div>`
            : ''
        }
      </section>

      <!-- File Inventory Table -->
      <section id="files" class="tile span-12" aria-labelledby="files-heading">
        <h2 id="files-heading">Owned files &amp; SHA-256 digests</h2>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>Destination path</th>
                <th>Lines</th>
                <th>Size</th>
                <th>SHA-256</th>
              </tr>
            </thead>
            <tbody>
              ${filesTableRows || '<tr><td colspan="4">No files declared.</td></tr>'}
            </tbody>
          </table>
        </div>
      </section>

      <!-- Full Rendered Source Files -->
      ${sourceCardsHtml}

      <!-- Prev / Next Pager -->
      <nav class="span-12 block-pager" aria-label="Adjacent blocks">
        ${
          prevBlock
            ? `<a class="pager-tile" href="../${encodeURIComponent(prevBlock.id)}/index.html">
                <span style="font-size: var(--step-small); color: var(--muted);">Previous block</span>
                <strong>${escapeHtml(prevBlock.name)}</strong>
              </a>`
            : `<a class="pager-tile" href="../../index.html#catalog">
                <span style="font-size: var(--step-small); color: var(--muted);">Registry index</span>
                <strong>All blocks</strong>
              </a>`
        }
        ${
          nextBlock
            ? `<a class="pager-tile" href="../${encodeURIComponent(nextBlock.id)}/index.html">
                <span style="font-size: var(--step-small); color: var(--muted);">Next block</span>
                <strong>${escapeHtml(nextBlock.name)}</strong>
              </a>`
            : `<a class="pager-tile" href="../../index.html#catalog">
                <span style="font-size: var(--step-small); color: var(--muted);">Registry index</span>
                <strong>All blocks</strong>
              </a>`
        }
      </nav>
    </main>

    ${renderFooter({ prefix: '../../' })}
  </div>

  <script src="../../assets/site.js" defer></script>
</body>
</html>
`;
}

function renderBlocksIndexPage(snapshot, { siteBase = '' } = {}) {
  const blocks = snapshot.blocks || [];
  const items = blocks
    .map(
      (b) => `<li>
        <a href="./${encodeURIComponent(b.id)}/index.html"><strong>${escapeHtml(b.name)}</strong></a>
        (<code>${escapeHtml(b.id)}</code> · v${escapeHtml(b.version)})
      </li>`
    )
    .join('\n');

  return `${renderHead({
    title: 'Blocks Index — GramBlocks',
    description: 'Index of all source blocks in the GramBlocks registry snapshot.',
    prefix: '../',
    pagePath: 'blocks/',
    siteBase,
  })}
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div class="board-shell">
    ${renderHeader({ prefix: '../', activePage: 'block' })}
    <main id="main-content" class="board-grid">
      <section class="tile span-12">
        <h1>All blocks</h1>
        <p>Static directory of every block documentation page in this snapshot.</p>
        <ul class="step-list" style="list-style: none; padding: 0;">
          ${items || '<li>No blocks in snapshot.</li>'}
        </ul>
      </section>
    </main>
    ${renderFooter({ prefix: '../' })}
  </div>
  <script src="../assets/site.js" defer></script>
</body>
</html>
`;
}

function main() {
  const { registryPath, outDir, siteBase } = parseCliArgs(process.argv.slice(2));
  const siteOptions = { siteBase, packFile: readPackFilename() };
  if (!existsSync(registryPath)) {
    console.error(`Registry snapshot not found: ${registryPath}`);
    console.error('Run `npm run build:registry` first or pass --registry <path>.');
    process.exit(1);
  }

  const rawRegistry = readFileSync(registryPath, 'utf8');
  let snapshot;
  try {
    snapshot = JSON.parse(rawRegistry);
  } catch (err) {
    console.error(`Invalid JSON in ${registryPath}: ${err.message}`);
    process.exit(1);
  }

  const blockMap = indexSnapshot(snapshot);
  const blocks = snapshot.blocks;
  const dependentsMap = new Map(blocks.map((b) => [b.id, []]));
  for (const b of blocks) {
    for (const dep of b.dependencies || []) {
      if (dependentsMap.has(dep)) {
        dependentsMap.get(dep).push(b.id);
      }
    }
  }

  // A custom output path may point at existing work. Only rebuild directories we own.
  const marker = resolve(outDir, '.gramblocks-site');
  if (existsSync(outDir)) {
    if (!lstatSync(outDir).isDirectory()) throw new Error('Site output must be a real directory.');
    const entries = readdirSync(outDir);
    const oldBuild = outDir === resolve(REPO_ROOT, 'dist/site') &&
      entries.every((name) => ['index.html', 'registry.json', 'blocks', 'assets'].includes(name)) &&
      existsSync(resolve(outDir, 'assets/site.js'));
    if (entries.length && !existsSync(marker) && !oldBuild) {
      throw new Error(`Site output contains existing files: ${outDir}. Choose a new or empty directory.`);
    }
    for (const name of ['index.html', 'registry.json', 'recipes.json', 'llms.txt', 'blocks', 'assets']) {
      rmSync(resolve(outDir, name), { recursive: true, force: true });
    }
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(marker, 'GramBlocks generated site output\n');
  mkdirSync(resolve(outDir, 'assets'), { recursive: true });
  mkdirSync(resolve(outDir, 'blocks'), { recursive: true });

  // Copy identical snapshot to /registry.json
  writeFileSync(resolve(outDir, 'registry.json'), rawRegistry, 'utf8');
  writeFileSync(resolve(outDir, 'recipes.json'), JSON.stringify({ recipes: listRecipes(blockMap) }, null, 2) + '\n', 'utf8');
  const agentGuide = readFileSync(resolve(REPO_ROOT, 'AGENTS.md'), 'utf8').replace(/^# [^\n]+\n+/, '');
  writeFileSync(resolve(outDir, 'llms.txt'), '# GramBlocks\n\n> Editable Telegram Serverless source blocks and bot recipes.\n\n' +
    '## Discovery\n\n- [Bot recipes](./recipes.json)\n- [Source registry](./registry.json)\n\n' + agentGuide, 'utf8');

  // Copy static brand, font, CSS, and JS assets
  cpSync(resolve(HERE, 'assets'), resolve(outDir, 'assets'), { recursive: true });
  cpSync(resolve(HERE, 'src/site.css'), resolve(outDir, 'assets/site.css'));
  cpSync(resolve(HERE, 'src/site.js'), resolve(outDir, 'assets/site.js'));
  const callbackSource = blockMap.get('callback-router')?.files.find(({ path }) =>
    path === 'tgcloud/lib/gramblocks/callback-router.js');
  if (callbackSource) writeFileSync(resolve(outDir, 'assets/callback-router.js'), callbackSource.content, 'utf8');

  // Build homepage & blocks index
  writeFileSync(resolve(outDir, 'index.html'), renderHomePage(snapshot, blockMap, dependentsMap, siteOptions), 'utf8');
  writeFileSync(resolve(outDir, 'blocks/index.html'), renderBlocksIndexPage(snapshot, siteOptions), 'utf8');

  // Build per-block documentation and source pages
  blocks.forEach((block, idx) => {
    const dir = resolve(outDir, 'blocks', block.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'source.json'), JSON.stringify(block.files.map(({ content }) => content)));
    writeFileSync(
      resolve(dir, 'index.html'),
      renderBlockPage(block, idx, snapshot, blockMap, dependentsMap, siteOptions),
      'utf8'
    );
  });

  console.log(
    `Built GramBlocks static site (${blocks.length} blocks) -> ${outDir}${siteBase ? ` (canonical ${siteBase})` : ' (portable relative URLs)'}`
  );
}

main();
