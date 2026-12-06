import { openPdf, renderThumb, guessMeta } from './pdf.js';
import { api, toast, esc, copyBibtex, prefetchBibtex } from './util.js';
import { toggleTheme } from './theme.js';

const $ = (id) => document.getElementById(id);
const treeEl = $('tree');
const crumbsEl = $('crumbs');
const foldersEl = $('folders');
const grid = $('grid');
const search = $('lib-search');
const fileInput = $('file-input');
const overlay = $('drop-overlay');

const store = {
  get(k, d) { try { const v = localStorage.getItem('inline:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('inline:' + k, JSON.stringify(v)); } catch {} },
};

let nodes = [];
let current = 'recent';
let view = null; // last /api/items result
let generation = 0;
const open = new Set(store.get('openNodes', ['local', 'z:1']));

const FOLDER_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2h8.8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
const ICON = {
  special: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  'local-root': '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4 15h4l1.5 2h5L16 15h4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  'zotero-root': '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 5h12L7 19h11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  unfiled: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 4.5h10M5.5 8h13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><rect x="4" y="11" width="16" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  local: FOLDER_SVG,
  collection: FOLDER_SVG,
};

export const lastNode = () => store.get('lastNode', 'recent');

// ------------------------------------------------------------ data

export async function showLibrary(node) {
  current = node || lastNode();
  store.set('lastNode', current);
  const t = await api('/api/tree');
  nodes = t.nodes;
  if (!nodes.some((n) => n.id === current)) current = 'recent';
  // make sure the path to the current node is expanded
  for (let n = nodeById(current); n; n = nodeById(n.parent)) if (n.id !== current) open.add(n.id);
  renderTree();
  await loadItems();
}

const nodeById = (id) => nodes.find((n) => n.id === id);
const childrenOf = (id) => nodes.filter((n) => n.parent === id).sort((a, b) => (a.kind === 'unfiled') - (b.kind === 'unfiled') || a.name.localeCompare(b.name));
const isLocal = (id) => id === 'local' || id?.startsWith('local:');

async function loadItems() {
  const q = search.value.trim();
  const gen = ++generation;
  const data = await api(`/api/items?node=${encodeURIComponent(current)}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  if (gen !== generation) return;
  view = data;
  renderCrumbs();
  renderContent();
  processMissing(gen);
}

// ------------------------------------------------------------ sidebar tree

function renderTree() {
  const row = (n, depth) => {
    const kids = childrenOf(n.id);
    const isOpen = open.has(n.id);
    return `<div class="node${n.id === current ? ' active' : ''}${isLocal(n.id) ? ' droppable' : ''}" data-id="${esc(n.id)}" style="padding-left:${8 + depth * 14}px">
        <span class="caret${kids.length ? '' : ' none'}${isOpen ? ' open' : ''}">${kids.length ? '›' : ''}</span>
        <span class="ico">${ICON[n.kind] || FOLDER_SVG}</span>
        <span class="nm">${esc(n.name)}</span>
        ${n.count ? `<span class="ct">${n.count}</span>` : ''}
      </div>${isOpen ? kids.map((k) => row(k, depth + 1)).join('') : ''}`;
  };
  const roots = nodes.filter((n) => !n.parent);
  const special = roots.filter((n) => n.kind === 'special');
  const local = roots.filter((n) => n.kind === 'local-root');
  const zot = roots.filter((n) => n.kind === 'zotero-root');
  treeEl.innerHTML =
    special.map((n) => row(n, 0)).join('') +
    `<div class="tree-h label">Local files</div>` + local.map((n) => row(n, 0)).join('') +
    (zot.length ? `<div class="tree-h label">Zotero</div>` + zot.map((n) => row(n, 0)).join('') : '');
}

treeEl.addEventListener('click', (e) => {
  const el = e.target.closest('.node');
  if (!el) return;
  const id = el.dataset.id;
  if (e.target.closest('.caret')) {
    open.has(id) ? open.delete(id) : open.add(id);
    store.set('openNodes', [...open]);
    return renderTree();
  }
  if (childrenOf(id).length) { open.add(id); store.set('openNodes', [...open]); }
  search.value = '';
  location.hash = '#/lib/' + encodeURIComponent(id);
});

// ------------------------------------------------------------ main area

function renderCrumbs() {
  crumbsEl.innerHTML = view.crumbs.map((c, i) =>
    i === view.crumbs.length - 1
      ? `<span class="here">${esc(c.name)}</span>`
      : `<a href="#/lib/${encodeURIComponent(c.id)}">${esc(c.name)}</a><span class="sep">/</span>`).join('');
  $('new-folder').hidden = !isLocal(current) || !!search.value.trim();
}

function sortPapers(list) {
  const by = sortBy;
  const t = (p) => (p.title || '').toLowerCase();
  const cmp = {
    recent: (a, b) => (b.lastOpened || 0) - (a.lastOpened || 0) || (b.addedAt || 0) - (a.addedAt || 0),
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    title: (a, b) => t(a).localeCompare(t(b)),
    year: (a, b) => (Number(b.year) || 0) - (Number(a.year) || 0) || t(a).localeCompare(t(b)),
  }[by];
  return [...list].sort(cmp);
}

// Page numbers come from saved data: only ever show them as bounded integers.
const pageNum = (n) => (Number.isSafeInteger(n) && n > 0 && n <= 100000 ? n : 0);

function status(p) {
  if (p.missing) return 'File not found';
  const page = pageNum(p.page) || 1, total = pageNum(p.numPages);
  if (!p.lastOpened) return `Not started${total ? ` · ${total} pages` : ''}`;
  if (!total) return `p. ${page}`;
  return `p. ${page} of ${total} · ${Math.round((Math.min(page, total) / total) * 100)}%`;
}

function renderContent() {
  const mixed = current === 'recent' || !!search.value.trim();
  foldersEl.innerHTML = view.folders.map((f) => `
    <button class="folder${isLocal(f.id) ? ' droppable' : ''}" data-id="${esc(f.id)}">
      <span class="ico">${ICON[f.kind] || FOLDER_SVG}</span><span class="nm">${esc(f.name)}</span><span class="ct">${f.count || ''}</span>
    </button>`).join('');
  foldersEl.hidden = !view.folders.length;

  const papers = sortPapers(view.papers);
  if (!papers.length) {
    const msg = search.value.trim() ? 'Nothing matches that search.'
      : current === 'recent' ? 'Nothing read yet. Pick a paper from Local files or Zotero.'
      : isLocal(current) ? (view.folders.length ? '' : 'Empty folder. Drop PDFs here, or use “Add PDF”.')
      : view.folders.length ? '' : 'No PDFs in this collection.';
    grid.innerHTML = msg ? `<div class="empty">${msg}</div>` : '';
    return;
  }
  grid.innerHTML = papers.map((p) => {
    const pct = pageNum(p.numPages) && p.lastOpened ? Math.min(100, ((pageNum(p.page) || 1) / pageNum(p.numPages)) * 100) : 0;
    const where = mixed ? `<span class="src">${p.source === 'zotero' ? 'Zotero' : 'Local'}</span>` : '';
    return `<div class="card${p.missing ? ' missing' : ''}${pct ? '' : ' nopct'}" data-id="${esc(p.id)}"${p.source === 'local' && !p.missing ? ' draggable="true"' : ''}>
      <div class="cover">
        ${p.hasThumb ? `<img src="/api/papers/${p.id}/thumb" alt="" loading="lazy" draggable="false">` : `<div class="ph">${esc(p.title)}</div>`}
        ${pct ? `<div class="bar-track"></div><div class="bar" style="width:${pct}%"></div>` : ''}
      </div>
      <div class="card-info">
        <div class="t" title="${esc(p.title)}">${esc(p.title)}</div>
        ${p.authors ? `<div class="a">${esc(p.authors)}</div>` : '<div class="a"></div>'}
        <div class="s">${where}${esc(status(p))}${p.noteCount ? ` · ${Number(p.noteCount)} note${p.noteCount > 1 ? 's' : ''}` : ''}</div>
        <div class="pct" aria-hidden="true"><i style="width:${pct}%"></i></div>
      </div>
    </div>`;
  }).join('');
}

// Thumbnails, page counts and (for loose local files) titles — only for what's on screen.
async function processMissing(gen) {
  const todo = view.papers.filter((p) => !p.missing && (!p.hasThumb || !p.numPages));
  for (const p of todo) {
    if (gen !== generation || document.getElementById('library').hidden) return;
    try {
      const doc = await openPdf(p.id);
      const patch = { numPages: doc.numPages };
      if (p.titleSource === 'filename') {
        const meta = await guessMeta(doc);
        if (meta.title) Object.assign(patch, { title: meta.title, titleSource: 'pdf' });
        if (meta.authors && !p.authors) patch.authors = meta.authors;
      }
      if (!p.hasThumb) {
        const blob = await renderThumb(doc, 300);
        await fetch(`/api/papers/${p.id}/thumb`, { method: 'POST', body: blob });
      }
      doc.destroy();
      Object.assign(p, await api(`/api/papers/${p.id}`, { method: 'PATCH', body: patch }), { hasThumb: true });
      if (gen !== generation) return;
      const card = grid.querySelector(`.card[data-id="${p.id}"]`);
      if (card) {
        const cover = card.querySelector('.cover');
        const ph = cover.querySelector('.ph');
        if (ph) ph.outerHTML = `<img src="/api/papers/${p.id}/thumb?v=1" alt="" draggable="false">`;
        if (patch.title) card.querySelector('.t').textContent = patch.title;
      }
    } catch (e) {
      console.warn('could not process', p.file, e);
    }
  }
}

grid.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  // A record whose PDF moved out of the papers folder: say so instead of failing to open.
  if (card.classList.contains('missing')) return toast("Can't find this PDF. Put it back in your papers folder and it opens again with its notes. Right-click to hide it.", 4600);
  location.hash = `#/read/${card.dataset.id}`;
});
// Right-click a paper: Go to Paper ↗ / Copy BibTeX.
const cardMenu = $('card-menu');
let menuPaper = null;
grid.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  e.preventDefault();
  menuPaper = view?.papers.find((p) => p.id === card.dataset.id) || { id: card.dataset.id };
  prefetchBibtex(menuPaper.id, true);
  const src = cardMenu.querySelector('[data-act="source"]');
  src.disabled = !menuPaper.sourceUrl;
  src.title = menuPaper.sourceUrl || 'No DOI, arXiv or source link for this paper';
  cardMenu.querySelector('[data-act="hide"]').hidden = !(menuPaper.missing && menuPaper.source === 'local');
  cardMenu.hidden = false;
  const w = cardMenu.offsetWidth, h = cardMenu.offsetHeight;
  cardMenu.style.left = Math.min(e.clientX, innerWidth - w - 8) + 'px';
  cardMenu.style.top = Math.min(e.clientY, innerHeight - h - 8) + 'px';
});
cardMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b || b.disabled || !menuPaper) return;
  const p = menuPaper;
  closeCardMenu();
  if (b.dataset.act === 'source') window.open(p.sourceUrl, '_blank', 'noopener');
  if (b.dataset.act === 'bibtex') copyBibtex(p.id);
  if (b.dataset.act === 'hide') {
    api(`/api/papers/${p.id}/hide`, { method: 'POST' })
      .then(() => { toast('Hidden. Its notes are kept, and it comes back if the PDF does.', 3600); loadItems(); })
      .catch(() => toast("Couldn't hide this paper"));
  }
});
function closeCardMenu() { cardMenu.hidden = true; menuPaper = null; }
addEventListener('mousedown', (e) => { if (!cardMenu.hidden && !cardMenu.contains(e.target)) closeCardMenu(); }, true);
addEventListener('keydown', (e) => {
  if (cardMenu.hidden) return;
  const items = [...cardMenu.querySelectorAll('.mi:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeCardMenu(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    items[i < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  }
}, true);
addEventListener('blur', closeCardMenu);
addEventListener('hashchange', closeCardMenu);
$('lib-content').addEventListener('scroll', closeCardMenu, { passive: true });

foldersEl.addEventListener('click', (e) => {
  const f = e.target.closest('.folder');
  if (!f || f.classList.contains('new')) return;
  search.value = '';
  location.hash = '#/lib/' + encodeURIComponent(f.dataset.id);
});

let searchTimer;
search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadItems, 180); });
search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; loadItems(); } });
// ---- sort menu (custom, keyboard accessible; same `sort` key as before)
const SORTS = { recent: 'Recently read', added: 'Date added', title: 'Title', year: 'Year' };
let sortBy = store.get('sort', 'recent');
if (!SORTS[sortBy]) sortBy = 'recent';
const sortBtn = $('sort-btn');
const sortMenu = $('sort-menu');
function paintSort() {
  $('sort-label').textContent = SORTS[sortBy];
  sortMenu.querySelectorAll('[data-sort]').forEach((o) => o.setAttribute('aria-selected', o.dataset.sort === sortBy));
}
function toggleSortMenu(show = sortMenu.hidden) {
  sortMenu.hidden = !show;
  sortBtn.setAttribute('aria-expanded', show);
  if (show) (sortMenu.querySelector('[aria-selected="true"]') || sortMenu.firstElementChild).focus();
}
sortBtn.addEventListener('click', () => toggleSortMenu());
sortMenu.addEventListener('click', (e) => {
  const o = e.target.closest('[data-sort]');
  if (!o) return;
  sortBy = o.dataset.sort;
  store.set('sort', sortBy);
  paintSort();
  toggleSortMenu(false);
  sortBtn.focus();
  if (view) renderContent();
});
sortMenu.addEventListener('keydown', (e) => {
  const items = [...sortMenu.querySelectorAll('[data-sort]')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  } else if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation(); toggleSortMenu(false); sortBtn.focus();
  } else if (e.key === 'Tab') toggleSortMenu(false);
});
sortBtn.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && sortMenu.hidden) { e.preventDefault(); toggleSortMenu(true); }
});
addEventListener('mousedown', (e) => { if (!sortMenu.hidden && !$('sort').contains(e.target)) toggleSortMenu(false); }, true);
paintSort();

// ---- Cards / List and the sidebar toggle (inline:libView, inline:libSidebarCollapsed)
let libView = store.get('libView', 'cards') === 'list' ? 'list' : 'cards';
function paintView() {
  grid.classList.toggle('list', libView === 'list');
  document.querySelectorAll('.view-toggle [data-view]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === libView));
}
document.querySelector('.view-toggle').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (!b) return;
  libView = b.dataset.view;
  store.set('libView', libView);
  paintView();
});
paintView();
const libMain = document.querySelector('.lib-main');
function paintSide() {
  const c = !!store.get('libSidebarCollapsed', false);
  libMain.classList.toggle('side-collapsed', c);
  const t = $('lib-toggle');
  t.setAttribute('aria-expanded', !c);
  t.title = c ? 'Show sidebar' : 'Collapse sidebar';
  t.setAttribute('aria-label', t.title);
}
$('lib-toggle').addEventListener('click', () => { store.set('libSidebarCollapsed', !store.get('libSidebarCollapsed', false)); paintSide(); });
paintSide();
$('lib-theme').addEventListener('click', toggleTheme);

// ------------------------------------------------------------ new folder

$('new-folder').addEventListener('click', () => {
  foldersEl.hidden = false;
  const tile = document.createElement('div');
  tile.className = 'folder new';
  tile.innerHTML = `<span class="ico">${FOLDER_SVG}</span><input class="nm-input" placeholder="Folder name" maxlength="80">`;
  foldersEl.prepend(tile);
  const input = tile.querySelector('input');
  input.focus();
  let finished = false;
  const done = async (commit) => {
    if (finished) return; // Enter, then the blur caused by removing the tile
    finished = true;
    const name = input.value.trim();
    tile.remove();
    if (!commit || !name) return renderContent();
    await api('/api/folders', { method: 'POST', body: { parent: current, name } });
    open.add(current);
    store.set('openNodes', [...open]);
    showLibrary(current);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true), { once: true });
});

// ------------------------------------------------------------ uploads + moves

async function upload(files, folder = current) {
  const target = isLocal(folder) ? folder : 'local';
  const failed = [];
  let added = 0;
  for (const f of [...files]) {
    if (f.type !== 'application/pdf' && !f.name.toLowerCase().endsWith('.pdf')) {
      failed.push(`${f.name} (only PDFs can be added)`);
      continue;
    }
    toast(`Adding ${f.name}…`);
    try {
      const r = await fetch('/api/upload', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(f.name), 'X-Folder': encodeURIComponent(target) }, body: f });
      if (r.ok) added++;
      else failed.push(f.name);
    } catch {
      failed.push(f.name);
    }
  }
  const where = nodeById(target)?.name || 'Local files';
  const summary = [];
  if (added) summary.push(`Added ${added} PDF${added === 1 ? '' : 's'} to ${where}.`);
  if (failed.length) summary.push(`Couldn't add ${failed.join(', ')}.`);
  if (summary.length) toast(summary.join(' '), failed.length ? 6500 : 4200);
  if (!added) return;
  if (target !== current) location.hash = '#/lib/' + encodeURIComponent(target);
  else showLibrary(current);
}

$('add-pdf').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { upload(fileInput.files); fileInput.value = ''; });

grid.addEventListener('dragstart', (e) => {
  const card = e.target.closest('.card[draggable]');
  if (!card) return;
  e.dataTransfer.setData('text/x-mg-paper', card.dataset.id);
  e.dataTransfer.effectAllowed = 'move';
  document.body.classList.add('dragging-paper');
});
grid.addEventListener('dragend', () => document.body.classList.remove('dragging-paper'));

// Folder targets (sidebar rows and folder tiles) accept papers and files.
for (const zone of [treeEl, foldersEl]) {
  zone.addEventListener('dragover', (e) => {
    const t = e.target.closest('.droppable');
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    zone.querySelectorAll('.drop-hover').forEach((x) => x !== t && x.classList.remove('drop-hover'));
    t.classList.add('drop-hover');
  });
  zone.addEventListener('dragleave', (e) => e.target.closest('.droppable')?.classList.remove('drop-hover'));
  zone.addEventListener('drop', async (e) => {
    const t = e.target.closest('.droppable');
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    t.classList.remove('drop-hover');
    overlay.hidden = true;
    dragDepth = 0;
    document.body.classList.remove('dragging-paper');
    const id = e.dataTransfer.getData('text/x-mg-paper');
    if (id) {
      try {
        await api('/api/move', { method: 'POST', body: { id, to: t.dataset.id } });
        toast(`Moved to ${nodeById(t.dataset.id)?.name}`);
        showLibrary(current);
      } catch { toast("Couldn't move that file"); }
    } else if (e.dataTransfer.files?.length) {
      upload(e.dataTransfer.files, t.dataset.id);
    }
  });
}

let dragDepth = 0;
const libVisible = () => !document.getElementById('library').hidden;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (libVisible() && hasFiles(e)) { dragDepth++; overlay.hidden = false; } });
window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; overlay.hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  if (libVisible() && e.dataTransfer?.files?.length) upload(e.dataTransfer.files);
});

// ------------------------------------------------------------ quit

export async function quitInline() {
  window.inlineStopped = true;
  try { await fetch('/api/quit', { method: 'POST' }); } catch {}
  document.getElementById('stopped').hidden = false;
  // Come back automatically once it's started again (Dock, link, or terminal).
  const check = async () => {
    try { if ((await fetch('/api/ping', { cache: 'no-store' })).ok) return location.reload(); } catch {}
    setTimeout(check, 1000);
  };
  setTimeout(check, 1500);
}
$('quit').addEventListener('click', quitInline);
