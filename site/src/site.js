(() => {
  const announcer = document.getElementById('live-announcer');
  const announce = (msg) => {
    if (!announcer) return;
    announcer.textContent = '';
    requestAnimationFrame(() => {
      announcer.textContent = msg;
    });
  };

  // Mobile menu toggle
  const nav = document.querySelector('.board-nav');
  const menuBtn = document.querySelector('.nav-menu-toggle');
  if (nav && menuBtn) {
    const closeMenu = () => {
      nav.classList.remove('is-open');
      menuBtn.setAttribute('aria-expanded', 'false');
    };
    menuBtn.addEventListener('click', () => {
      const open = nav.classList.toggle('is-open');
      menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav.querySelectorAll('.nav-links-tile a').forEach((link) => {
      link.addEventListener('click', closeMenu);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && nav.classList.contains('is-open')) {
        closeMenu();
        menuBtn.focus();
      }
    });
  }

  // Clipboard with textarea fallback + manual selection fallback
  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fallback below
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '2px';
    ta.style.height = '2px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function selectFallbackNode(btn) {
    const targetId = btn.getAttribute('data-copy-target');
    const el =
      (targetId ? document.getElementById(targetId) : null) ||
      btn.parentElement?.querySelector('code');
    if (!el || !window.getSelection) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function bindCopyButtons(root = document) {
    root.querySelectorAll('[data-copy], [data-copy-target]').forEach((btn) => {
      if (btn.dataset.copyBound === '1') return;
      btn.dataset.copyBound = '1';
      const defaultLabel = btn.textContent;
      let timer = null;
      btn.addEventListener('click', async () => {
        let text = btn.getAttribute('data-copy');
        if (text == null) {
          const targetId = btn.getAttribute('data-copy-target');
          const el = targetId ? document.getElementById(targetId) : null;
          text = el ? el.textContent : '';
        }
        if (!text) return;
        const ok = await copyText(text);
        clearTimeout(timer);
        if (ok) {
          btn.textContent = 'Copied';
          btn.classList.add('is-copied');
          announce(`Copied to clipboard: ${text.slice(0, 60)}`);
        } else {
          selectFallbackNode(btn);
          btn.textContent = 'Selected';
          announce('Clipboard access blocked. Text is selected for manual copy.');
        }
        timer = setTimeout(() => {
          btn.textContent = defaultLabel;
          btn.classList.remove('is-copied');
        }, 1800);
      });
    });
  }
  bindCopyButtons();

  // Scroll reveal (one-shot, no-JS safe)
  const revealEls = [...document.querySelectorAll('[data-reveal]')];
  if (revealEls.length && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-in');
            io.unobserve(entry.target);
          }
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.05 }
    );
    revealEls.forEach((el) => io.observe(el));
    // Ensure elements already near top reveal promptly
    setTimeout(() => {
      const vh = window.innerHeight || 900;
      revealEls.forEach((el) => {
        if (el.getBoundingClientRect().top < vh * 1.05) {
          el.classList.add('is-in');
          io.unobserve(el);
        }
      });
    }, 120);
  } else {
    revealEls.forEach((el) => el.classList.add('is-in'));
  }

  const callbackDemo = document.getElementById('callback-demo');
  if (callbackDemo && window.location.protocol !== 'file:') {
    const payload = document.getElementById('callback-payload');
    const output = document.getElementById('callback-output');
    let request = 0;
    callbackDemo.addEventListener('submit', async (event) => {
      event.preventDefault();
      const current = ++request;
      try {
        const { encodeCallbackData, utf8ByteLength } = await import('./callback-router.js');
        if (current !== request) return;
        const encoded = encodeCallbackData('open', payload.value);
        output.textContent = `${encoded} · ${utf8ByteLength(encoded)} / 64 bytes`;
      } catch (error) {
        if (current === request) output.textContent = error.message;
      }
    });
  } else if (callbackDemo) {
    callbackDemo.querySelector('button').disabled = true;
    callbackDemo.querySelector('input').readOnly = true;
  }

  // Snapshot data for progressive-enhancement Explorer, Search/Filter, and Resolver
  const snapEl = document.getElementById('registry-snapshot');
  if (!snapEl) return;

  let snapshot;
  try {
    snapshot = JSON.parse(snapEl.textContent || '{}');
  } catch {
    return;
  }
  const blocks = Array.isArray(snapshot.blocks) ? snapshot.blocks : [];
  const blockMap = new Map(blocks.map((b) => [b.id, b]));

  const formatCodeLines = (content) => {
    const lines = String(content || '').replace(/\n$/, '').split('\n');
    const pad = String(lines.length).length;
    return lines
      .map((line, idx) => `${String(idx + 1).padStart(pad, ' ')} | ${line}`)
      .join('\n');
  };

  // 1. Live Source & Manifest Explorer
  const explorerRoot = document.getElementById('explorer');
  const explorerSelect = document.getElementById('explorer-block');
  const explorerTabs = document.getElementById('explorer-tabs');
  const explorerPath = document.getElementById('explorer-file-path');
  const explorerHash = document.getElementById('explorer-file-hash');
  const explorerCode = document.getElementById('explorer-code');
  const explorerCopyFile = document.getElementById('explorer-copy-file');
  const explorerCmd = document.getElementById('explorer-cmd');
  const explorerCopyCmd = document.getElementById('explorer-copy-cmd');
  const explorerDeps = document.getElementById('explorer-deps');
  const explorerDocsLink = document.getElementById('explorer-docs-link');

  let activeBlockId = explorerSelect ? explorerSelect.value : blocks[0]?.id || '';
  let activeFileIdx = 0;
  const pendingSources = new Map();

  function renderExplorer(blockId, fileIdx = 0, focusTab = false) {
    const block = blockMap.get(blockId);
    if (!block || !explorerRoot) return;
    activeBlockId = block.id;
    const files = Array.isArray(block.files) ? block.files : [];
    activeFileIdx = Math.max(0, Math.min(fileIdx, Math.max(0, files.length - 1)));
    const file = files[activeFileIdx] || null;

    if (explorerSelect && explorerSelect.value !== block.id) {
      explorerSelect.value = block.id;
    }

    if (explorerTabs) {
      explorerTabs.innerHTML = '';
      files.forEach((f, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ui-tab';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', idx === activeFileIdx ? 'true' : 'false');
        btn.tabIndex = idx === activeFileIdx ? 0 : -1;
        btn.textContent = f.path.split('/').at(-1);
        btn.title = f.path;
        btn.addEventListener('click', () => renderExplorer(block.id, idx, true));
        btn.addEventListener('keydown', (event) => {
          const tabs = { ArrowLeft: (idx + files.length - 1) % files.length,
            ArrowRight: (idx + 1) % files.length, Home: 0, End: files.length - 1 };
          if (!(event.key in tabs)) return;
          event.preventDefault();
          renderExplorer(block.id, tabs[event.key], true);
        });
        explorerTabs.appendChild(btn);
      });
      if (focusTab) explorerTabs.children[activeFileIdx]?.focus();
    }

    if (file) {
      if (explorerPath) explorerPath.textContent = file.path;
      if (explorerHash) {
        explorerHash.textContent = `sha256:${file.sha256.slice(0, 12)} · ${file.bytes} B`;
      }
      showSource(block, file, activeFileIdx);
    } else {
      if (explorerPath) explorerPath.textContent = 'No source files in snapshot';
      if (explorerHash) explorerHash.textContent = '';
      if (explorerCode) explorerCode.textContent = '';
      if (explorerCopyFile) explorerCopyFile.setAttribute('data-copy', '');
    }

    const cmd = `npx --no -- gramblocks add ${block.id}`;
    if (explorerCmd) explorerCmd.textContent = cmd;
    if (explorerCopyCmd) explorerCopyCmd.setAttribute('data-copy', cmd);

    if (explorerDeps) {
      explorerDeps.textContent =
        block.dependencies && block.dependencies.length
          ? `Requires: ${block.dependencies.join(', ')}`
          : 'Requires: none (standalone)';
    }

    if (explorerDocsLink) {
      explorerDocsLink.setAttribute('href', `./blocks/${encodeURIComponent(block.id)}/index.html`);
    }
  }

  function showSource(block, file, index) {
    const update = (content, message = '') => {
      if (activeBlockId !== block.id || activeFileIdx !== index) return;
      if (explorerCode) explorerCode.textContent = content == null ? message : formatCodeLines(content);
      if (explorerCopyFile) {
        explorerCopyFile.disabled = content == null;
        explorerCopyFile.setAttribute('data-copy', content ?? '');
      }
    };
    if (typeof file.content === 'string') {
      update(file.content);
      return;
    }
    if (window.location.protocol === 'file:') {
      update(null, 'Open block docs to read the source.');
      return;
    }
    update(null, 'Loading source…');
    let pending = pendingSources.get(block.id);
    if (!pending) {
      pending = fetch(`./blocks/${encodeURIComponent(block.id)}/source.json`).then(async (response) => {
        if (!response.ok) throw new Error('Source download failed');
        const contents = await response.json();
        if (!Array.isArray(contents) || contents.length !== block.files.length ||
          contents.some((content) => typeof content !== 'string')) throw new Error('Invalid source data');
        block.files.forEach((entry, idx) => { entry.content = contents[idx]; });
      }).finally(() => pendingSources.delete(block.id));
      pendingSources.set(block.id, pending);
    }
    pending.then(() => update(file.content), () => update(null, 'Source could not load. Open block docs to read it.'));
  }

  if (explorerSelect) {
    explorerSelect.addEventListener('change', () => {
      renderExplorer(explorerSelect.value, 0);
      announce(`Loaded ${explorerSelect.value} in source explorer`);
    });
  }

  document.querySelectorAll('[data-inspect-block]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-inspect-block');
      if (!id || !blockMap.has(id)) return;
      renderExplorer(id, 0);
      if (explorerRoot) {
        explorerRoot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        if (explorerSelect) explorerSelect.focus({ preventScroll: true });
      }
      announce(`Inspecting ${id} in source explorer`);
    });
  });

  // 2. Catalog Search & Filter (progressive enhancement)
  const searchInput = document.getElementById('catalog-search');
  const tierSelect = document.getElementById('catalog-tier');
  const catButtons = [...document.querySelectorAll('[data-category-btn]')];
  const rows = [...document.querySelectorAll('.block-row')];
  const countEl = document.getElementById('catalog-count');
  const emptyEl = document.getElementById('catalog-empty');
  const resetBtn = document.getElementById('catalog-reset');

  let selectedCategory = 'all';

  function applyCatalogFilter({ syncUrl = true } = {}) {
    const q = (searchInput ? searchInput.value : '').trim().toLowerCase();
    const tier = tierSelect ? tierSelect.value : 'all';
    let visible = 0;

    rows.forEach((row) => {
      const rowCat = row.getAttribute('data-category') || '';
      const rowTiers = (row.getAttribute('data-verification') || '').split(',').filter(Boolean);
      const hay = (row.getAttribute('data-search') || '').toLowerCase();

      const matchCat = selectedCategory === 'all' || rowCat === selectedCategory;
      const matchTier = tier === 'all' || rowTiers.includes(tier);
      const matchQuery = !q || hay.includes(q);

      const show = matchCat && matchTier && matchQuery;
      row.hidden = !show;
      if (show) visible++;
    });

    if (countEl) {
      countEl.textContent = `Showing ${visible} of ${rows.length} blocks`;
    }
    if (emptyEl) {
      emptyEl.hidden = visible > 0 || rows.length === 0;
    }

    if (syncUrl && window.history && window.history.replaceState) {
      const params = new URLSearchParams(window.location.search);
      if (q) params.set('q', q);
      else params.delete('q');
      if (selectedCategory !== 'all') params.set('category', selectedCategory);
      else params.delete('category');
      if (tier !== 'all') params.set('tier', tier);
      else params.delete('tier');
      const qs = params.toString();
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
      window.history.replaceState(null, '', nextUrl);
    }
  }

  function setCategory(cat, syncUrl = true) {
    selectedCategory = cat;
    catButtons.forEach((btn) => {
      const active = btn.getAttribute('data-category-btn') === cat;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    applyCatalogFilter({ syncUrl });
  }

  if (rows.length) {
    const initialParams = new URLSearchParams(window.location.search);
    const initQ = initialParams.get('q') || '';
    const initCat = initialParams.get('category') || 'all';
    const initTier = initialParams.get('tier') || 'all';
    if (searchInput && initQ) searchInput.value = initQ;
    if (tierSelect && ['all', 'local', 'emulation', 'live'].includes(initTier)) tierSelect.value = initTier;
    const validCats = new Set(catButtons.map((b) => b.getAttribute('data-category-btn')));
    setCategory(validCats.has(initCat) ? initCat : 'all', false);

    if (searchInput) {
      searchInput.addEventListener('input', () => applyCatalogFilter());
    }
    if (tierSelect) {
      tierSelect.addEventListener('change', () => applyCatalogFilter());
    }
    catButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.getAttribute('data-category-btn') || 'all';
        setCategory(cat);
      });
    });
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        if (searchInput) searchInput.value = '';
        if (tierSelect) tierSelect.value = 'all';
        setCategory('all');
        if (searchInput) searchInput.focus();
      });
    }
    document.querySelectorAll('[data-jump-category]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.getAttribute('data-jump-category') || 'all';
        setCategory(cat);
        const catSec = document.getElementById('catalog');
        if (catSec) catSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  // 3. Real Dependency & File Ownership Resolver
  const resolverSelect = document.getElementById('resolver-block');
  const resolverSteps = document.getElementById('resolver-steps');
  const resolverFiles = document.getElementById('resolver-files');
  const resolverCmd = document.getElementById('resolver-cmd');
  const resolverCopy = document.getElementById('resolver-copy');
  const resolverSchemas = document.getElementById('resolver-schemas');

  function resolveClosure(rootId) {
    const ordered = [];
    const visited = new Set();
    const visiting = new Set();

    function visit(id) {
      if (visited.has(id) || visiting.has(id)) return;
      const b = blockMap.get(id);
      if (!b) return;
      visiting.add(id);
      for (const dep of b.dependencies || []) {
        visit(dep);
      }
      visiting.delete(id);
      visited.add(id);
      ordered.push(b);
    }

    visit(rootId);
    return ordered;
  }

  function renderResolver(rootId) {
    if (!resolverSteps || !resolverFiles || !blockMap.has(rootId)) return;
    const plan = resolveClosure(rootId);
    const files = [];
    const schemas = [];

    resolverSteps.innerHTML = '';
    plan.forEach((b) => {
      const li = document.createElement('li');
      const left = document.createElement('span');
      const a = document.createElement('a');
      a.href = `./blocks/${encodeURIComponent(b.id)}/index.html`;
      a.textContent = b.id;
      left.appendChild(a);
      const role = document.createElement('span');
      role.className = 'dark-muted';
      role.textContent = b.id === rootId ? ' · requested' : ' · dependency';
      left.appendChild(role);

      const right = document.createElement('span');
      right.className = 'tnum dark-muted';
      right.textContent = `v${b.version} · ${(b.files || []).length} file${(b.files || []).length === 1 ? '' : 's'}`;

      li.appendChild(left);
      li.appendChild(right);
      resolverSteps.appendChild(li);

      for (const f of b.files || []) {
        files.push({ owner: b.id, path: f.path, sha256: f.sha256 });
        for (const sym of f.schemas) {
          schemas.push({ owner: b.id, symbol: sym });
        }
      }
    });

    resolverFiles.innerHTML = '';
    files.forEach((f) => {
      const li = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = f.path;
      const meta = document.createElement('span');
      meta.className = 'tnum dark-muted';
      meta.textContent = `${f.owner} · ${f.sha256.slice(0, 8)}`;
      li.appendChild(code);
      li.appendChild(meta);
      resolverFiles.appendChild(li);
    });

    if (resolverSchemas) {
      resolverSchemas.textContent = schemas.length
        ? `Schema exports to re-export in tgcloud/schema.js: ${schemas.map((s) => s.symbol).join(', ')}`
        : 'Schema exports: none required for this install plan.';
    }

    const cmd = `npx --no -- gramblocks add ${rootId}`;
    if (resolverCmd) resolverCmd.textContent = cmd;
    if (resolverCopy) resolverCopy.setAttribute('data-copy', cmd);
  }

  if (resolverSelect) {
    resolverSelect.addEventListener('change', () => {
      renderResolver(resolverSelect.value);
    });
  }
})();
