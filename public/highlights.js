// Highlights and notes on the PDF — drawn on the page, listed in the
// Highlights tab, and mirrored into the paper's markdown notes file.
import { api, esc, autosize } from './util.js';

const $ = (id) => document.getElementById(id);
let ctx = null;          // { viewerEl, container, viewer(), switchTab(), onExplain(h) }
let paperId = null;
let list = [];
let saveTimer = null;
let flashId = null;
let pop = null;
let flash = [];            // rects briefly flashed (e.g. a reference entry after a jump)
let flashTimer = null;
let flashStart = 0;
const cites = new Map();   // page -> [{ rects, entry }] clickable in-text citations

const NOTE_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" fill="currentColor"/></svg>';

export function hlInit(opts) {
  ctx = opts;
  pop = document.createElement('div');
  pop.id = 'hl-pop';
  pop.hidden = true;
  document.body.append(pop);
  pop.addEventListener('mousedown', (e) => e.preventDefault());
  pop.addEventListener('click', onPopClick);
  ctx.container.addEventListener('click', onPageClick);
  ctx.container.addEventListener('mousedown', (e) => { if (!pop.contains(e.target)) hidePop(); });
  ctx.container.addEventListener('scroll', hidePop, { passive: true });
  $('hl-list').addEventListener('click', onListClick);
  $('hl-list').addEventListener('input', onListInput);
  $('hl-list').addEventListener('keydown', (e) => {
    if (e.target.matches('.hlc-note') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.target.blur(); }
    if (e.key === 'Escape') e.target.blur();
  });
}

export async function hlLoad(id) {
  paperId = id;
  list = (await api(`/api/papers/${id}/highlights`).catch(() => [])) || [];
  drawAll();
  renderList();
}

export function hlUnload() {
  flush();
  hidePop();
  paperId = null;
  list = [];
  cites.clear();
  flash = [];
  renderList();
}

export const hlCount = () => list.length;
export function hlShown() { $('hl-list').querySelectorAll('.hlc-note').forEach(autosize); }

// ------------------------------------------------------------ create

export function hlCreate({ range, text, page }, withNote) {
  const rects = rectsFromRange(range);
  if (!rects.length) return null;
  const h = { id: Math.random().toString(36).slice(2, 10), page: rects[0].page || page, text, note: '', rects, createdAt: Date.now() };
  list.push(h);
  save();
  drawPages(rects);
  renderList();
  if (withNote) openCard(h.id, true);
  return h;
}

export function hlRectsFromRange(range) { return rectsFromRange(range); }

function rectsFromRange(range) {
  const pages = [...ctx.viewerEl.querySelectorAll('.page')].map((el) => ({ el, n: Number(el.dataset.pageNumber), b: el.getBoundingClientRect() }));
  const raw = [];
  for (const r of range.getClientRects()) {
    if (r.width < 1 || r.height < 2) continue;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const p = pages.find((p) => cx >= p.b.left && cx <= p.b.right && cy >= p.b.top && cy <= p.b.bottom);
    if (!p) continue;
    raw.push({ page: p.n, x: (r.left - p.b.left) / p.b.width, y: (r.top - p.b.top) / p.b.height, w: r.width / p.b.width, h: r.height / p.b.height });
  }
  // Drop outliers like the text layer's invisible end-of-content box.
  const hs = raw.map((r) => r.h).sort((a, b) => a - b);
  const med = hs[Math.floor(hs.length / 2)] || 0;
  const rs = raw.filter((r) => r.h <= med * 2.5 && r.w <= 0.98).sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  // Merge fragments that sit on the same line.
  const out = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    const sameLine = last && last.page === r.page && Math.abs(last.y + last.h / 2 - (r.y + r.h / 2)) < Math.min(last.h, r.h) * 0.5;
    if (sameLine && r.x <= last.x + last.w + 0.015) {
      const x1 = Math.min(last.x, r.x), x2 = Math.max(last.x + last.w, r.x + r.w);
      const y1 = Math.min(last.y, r.y), y2 = Math.max(last.y + last.h, r.y + r.h);
      Object.assign(last, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    } else out.push({ ...r });
  }
  const round = (v) => Math.round(v * 1e5) / 1e5;
  return out.map((r) => ({ page: r.page, x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) }));
}

// ------------------------------------------------------------ drawing

export function hlDrawPage(n) {
  if (!ctx || !paperId) return;
  const pageEl = ctx.viewerEl.querySelector(`.page[data-page-number="${n}"]`);
  if (!pageEl) return;
  let layer = pageEl.querySelector(':scope > .hl-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'hl-layer';
    pageEl.append(layer);
  }
  const parts = [];
  for (const h of list) {
    const rs = h.rects.filter((r) => r.page === n);
    if (!rs.length) continue;
    const cls = `hl${h.note?.trim() ? ' has-note' : ''}${h.id === flashId ? ' flash' : ''}`;
    for (const r of rs) parts.push(`<div class="${cls}" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></div>`);
    if (h.note?.trim() && h.rects[0].page === n) {
      parts.push(`<button class="hl-marker" data-id="${h.id}" style="top:${h.rects[0].y * 100}%" title="${esc(h.note.slice(0, 140))}">${NOTE_SVG}</button>`);
    }
  }
  for (const c of cites.get(n) || []) {
    for (const r of c.rects) parts.push(`<div class="cite-link" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></div>`);
  }
  for (const r of flash) {
    // Negative delay keeps the fade in step if the page redraws mid-flash.
    if (r.page === n) parts.push(`<div class="ref-flash" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;animation-delay:-${Date.now() - flashStart}ms"></div>`);
  }
  layer.innerHTML = parts.join('');
}

// Briefly flash some rects on the page (used after jumping to a reference).
export function hlFlash(rects, ms = 3200) {
  const old = flash;
  flash = rects;
  flashStart = Date.now();
  drawPages([...old, ...rects]);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { const prev = flash; flash = []; drawPages(prev); }, ms);
}

// Clickable in-text citations for a page.
export function hlSetCites(page, links) { cites.set(page, links); hlDrawPage(page); }

function pagePoint(e) {
  const pageEl = e.target.closest?.('.page') || document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.classList?.contains('page'));
  if (!pageEl) return null;
  const b = pageEl.getBoundingClientRect();
  return { n: Number(pageEl.dataset.pageNumber), x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
}

export function hlCiteAt(e) {
  const pt = pagePoint(e);
  if (!pt) return null;
  const pad = 0.002;
  return (cites.get(pt.n) || []).find((c) => c.rects.some((r) => pt.x >= r.x - pad && pt.x <= r.x + r.w + pad && pt.y >= r.y - pad && pt.y <= r.y + r.h + pad)) || null;
}

function drawPages(rects) { for (const n of new Set(rects.map((r) => r.page))) hlDrawPage(n); }
function drawAll() { ctx?.viewerEl.querySelectorAll('.page').forEach((p) => hlDrawPage(Number(p.dataset.pageNumber))); }

// ------------------------------------------------------------ clicking highlights

function hitTest(e) {
  const pageEl = e.target.closest?.('.page') || document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.classList?.contains('page'));
  if (!pageEl) return null;
  const n = Number(pageEl.dataset.pageNumber);
  const b = pageEl.getBoundingClientRect();
  const x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
  const pad = 0.002;
  return [...list].reverse().find((h) => h.rects.some((r) => r.page === n && x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad)) || null;
}

function onPageClick(e) {
  const marker = e.target.closest('.hl-marker');
  if (marker) { e.preventDefault(); return openCard(marker.dataset.id, false); }
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (e.target.closest('.annotationLayer a')) return; // let PDF links work
  const h = hitTest(e);
  if (!h) return hidePop();
  showPop(h, e.clientX, e.clientY);
}

function showPop(h, x, y) {
  pop.dataset.id = h.id;
  pop.innerHTML = `
    <button data-act="note">${h.note?.trim() ? 'Edit note' : 'Add note'}</button>
    <button data-act="explain">Explain</button>
    <span class="pop-sep"></span>
    <button data-act="remove" class="danger">Remove</button>`;
  pop.hidden = false;
  const w = pop.offsetWidth, hh = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(x - w / 2, innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(54, Math.min(y + 12, innerHeight - hh - 8)) + 'px';
}
function hidePop() { if (pop) pop.hidden = true; }

function onPopClick(e) {
  const act = e.target.closest('button')?.dataset.act;
  const h = list.find((x) => x.id === pop.dataset.id);
  hidePop();
  if (!act || !h) return;
  if (act === 'note') openCard(h.id, true);
  if (act === 'explain') ctx.onExplain(h);
  if (act === 'remove') remove(h.id);
}

// ------------------------------------------------------------ panel list

function renderList() {
  const el = $('hl-list');
  const badge = $('hl-count');
  if (badge) badge.textContent = list.length ? String(list.length) : '';
  if (!el) return;
  if (!list.length) {
    el.innerHTML = `<div class="empty-hint"><p>No highlights yet.</p><p class="muted">Select text, then <kbd>H</kbd> to highlight or <kbd>N</kbd> to add a note.</p></div>`;
    return;
  }
  const sorted = [...list].sort((a, b) => a.page - b.page || a.rects[0].y - b.rects[0].y || a.rects[0].x - b.rects[0].x);
  el.innerHTML = sorted.map((h) => `
    <div class="hlc" data-id="${h.id}">
      <div class="th-head">
        <button class="th-page" data-act="jump" title="Go to this passage">p. ${h.page}</button>
        <span class="hlc-date">${new Date(h.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
        <div class="th-actions">
          <button data-act="explain" title="Ask Claude to explain this passage">Explain</button>
          <button data-act="remove" title="Remove highlight">✕</button>
        </div>
      </div>
      <div class="hlc-quote" data-act="jump" title="Go to this passage">${esc(h.text)}</div>
      <textarea class="hlc-note" rows="1" placeholder="Add a note…">${esc(h.note || '')}</textarea>
    </div>`).join('');
  el.querySelectorAll('.hlc-note').forEach(autosize);
}

function onListClick(e) {
  const card = e.target.closest('.hlc');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!card || !act) return;
  const h = list.find((x) => x.id === card.dataset.id);
  if (!h) return;
  if (act === 'jump') jumpTo(h);
  if (act === 'explain') ctx.onExplain(h);
  if (act === 'remove') remove(h.id);
}

function onListInput(e) {
  if (!e.target.matches('.hlc-note')) return;
  autosize(e.target);
  const h = list.find((x) => x.id === e.target.closest('.hlc').dataset.id);
  if (!h) return;
  const hadNote = !!h.note?.trim();
  h.note = e.target.value;
  if (hadNote !== !!h.note.trim()) drawPages(h.rects); // marker appears / disappears
  save();
}

function openCard(id, focus) {
  ctx.switchTab('highlights');
  $('hl-list').querySelectorAll('.hlc-note').forEach(autosize);
  const card = $('hl-list').querySelector(`.hlc[data-id="${id}"]`);
  if (!card) return;
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  card.classList.remove('fresh');
  void card.offsetWidth;
  card.classList.add('fresh');
  if (focus) {
    const ta = card.querySelector('.hlc-note');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function jumpTo(h) {
  const pageEl = ctx.viewerEl.querySelector(`.page[data-page-number="${h.page}"]`);
  if (!pageEl) return;
  const c = ctx.container;
  const pb = pageEl.getBoundingClientRect(), cb = c.getBoundingClientRect();
  c.scrollTop += pb.top - cb.top + h.rects[0].y * pb.height - c.clientHeight * 0.3;
  flashId = h.id;
  drawPages(h.rects);
  setTimeout(() => { flashId = null; drawPages(h.rects); }, 1400);
}

function remove(id) {
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [h] = list.splice(idx, 1);
  save();
  drawPages(h.rects);
  renderList();
  const t = $('toast');
  t.innerHTML = `Highlight removed <button class="toast-undo">Undo</button>`;
  t.hidden = false;
  const timer = setTimeout(() => (t.hidden = true), 5000);
  t.querySelector('.toast-undo').onclick = () => {
    clearTimeout(timer);
    t.hidden = true;
    if (!paperId) return;
    list.splice(idx, 0, h);
    save();
    drawPages(h.rects);
    renderList();
  };
}

// ------------------------------------------------------------ persistence

function save() {
  clearTimeout(saveTimer);
  const id = paperId;
  saveTimer = setTimeout(() => put(id, list), 400);
}
function flush() {
  if (!saveTimer || !paperId) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  put(paperId, list, true);
}
function put(id, data, keepalive = false) {
  if (!id) return;
  fetch(`/api/papers/${id}/highlights`, { method: 'PUT', body: JSON.stringify(data), keepalive }).catch(() => {});
}
addEventListener('pagehide', flush);
