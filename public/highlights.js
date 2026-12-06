// Highlights and notes on the PDF — drawn on the page, listed in the
// Highlights tab, and mirrored into the paper's markdown notes file.
import { api, esc, autosize } from './util.js';
import { loadPaperList, trackPaperList } from './paper-list.js';

const $ = (id) => document.getElementById(id);
let ctx = null;          // { viewerEl, container, viewer(), switchTab(), onExplain(h) }
let paperId = null;
let list = [];
let session = null;
let flashId = null;
let pop = null;
let flash = [];            // rects briefly flashed (e.g. a reference entry after a jump)
let flashTimer = null;
let flashStart = 0;
const cites = new Map();   // page -> [{ rects, entry }] clickable in-text citations
// Annotations made in Zotero on this PDF. Read-only: drawn in their Zotero
// colors and listed after Inline's own, but edited and deleted in Zotero.
// { id: 'z:KEY', key, type: highlight|underline|note, color, text, comment, page, rects (page fractions) }
let zlist = [];
let zSeq = 0;
let zSig = '';
let zLoadedAt = 0;
let tip = null;
let tipPinned = false;

const NOTE_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" fill="currentColor"/></svg>';
// Zotero's sticky note: a square with a folded corner.
const ZNOTE_SVG = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 3.5h13v8.5l-4.5 4.5H3.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M16.5 12H12v4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
const ZKIND = { highlight: 'Zotero', underline: 'Zotero · underline', note: 'Zotero · note' };
const isZoteroPaper = (id) => /^z\d+-/.test(id || '');
function zColors(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '') || [0, 'ff', 'd4', '00'];
  const [r, g, b] = m.slice(1, 4).map((x) => parseInt(x, 16));
  return `--zc:rgba(${r},${g},${b},0.4);--zcs:rgb(${r},${g},${b})`;
}

export function hlInit(opts) {
  ctx = opts;
  pop = document.createElement('div');
  pop.id = 'hl-pop';
  pop.hidden = true;
  document.body.append(pop);
  pop.addEventListener('mousedown', (e) => e.preventDefault());
  pop.addEventListener('click', onPopClick);
  ctx.container.addEventListener('click', onPageClick);
  ctx.container.addEventListener('mousedown', (e) => {
    if (!pop.contains(e.target)) hidePop();
    if (!e.target.closest('.zn-marker')) hideTip();
  });
  ctx.container.addEventListener('scroll', () => { hidePop(); hideTip(); }, { passive: true });
  tip = document.createElement('div');
  tip.id = 'z-tip';
  tip.hidden = true;
  document.body.append(tip);
  let hoverRaf = 0;
  ctx.container.addEventListener('mousemove', (e) => {
    if (hoverRaf || !zlist.length) return;
    hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; onZHover(e); });
  });
  ctx.container.addEventListener('mouseleave', () => { if (!tipPinned) hideTip(); });
  // Back from Zotero: pick up annotations added or changed there.
  const refresh = () => { if (paperId && isZoteroPaper(paperId) && Date.now() - zLoadedAt > 3000) loadZotero(paperId); };
  addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  $('hl-list').addEventListener('click', onListClick);
  $('hl-list').addEventListener('input', onListInput);
  $('hl-list').addEventListener('keydown', (e) => {
    if (e.target.matches('.hlc-note') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.target.blur(); }
    if (e.key === 'Escape') e.target.blur();
  });
}

export async function hlLoad(id) {
  paperId = id;
  zlist = [];
  zSig = '';
  const current = session = { writer: null, loading: true };
  const url = `/api/papers/${id}/highlights`;
  renderList();
  const loaded = await loadPaperList(url);
  if (session !== current) return;
  current.loading = false;
  if (loaded) {
    list = loaded;
    current.writer = trackPaperList(url, 'highlights', () => JSON.stringify(list));
  }
  drawAll();
  renderList();
  if (isZoteroPaper(id)) loadZotero(id); // doesn't hold up opening the paper
}

// Zotero rects are PDF points (origin bottom left); turn them into fractions
// of the page as shown, the same space Inline's own highlights use.
async function loadZotero(id) {
  const seq = ++zSeq;
  zLoadedAt = Date.now();
  const raw = await api(`/api/papers/${id}/zotero-annotations`).catch(() => null);
  if (!Array.isArray(raw) || seq !== zSeq || paperId !== id) return;
  const out = [];
  for (const a of raw) {
    const vp = await ctx.pageViewport(a.pageIndex + 1).catch(() => null);
    if (seq !== zSeq || paperId !== id) return;
    if (!vp) continue;
    const page = a.pageIndex + 1;
    const rects = a.rects.map((q) => {
      const [x1, y1, x2, y2] = vp.convertToViewportRectangle(q);
      const x = Math.min(x1, x2) / vp.width, y = Math.min(y1, y2) / vp.height;
      return { page, x, y, w: Math.abs(x2 - x1) / vp.width, h: Math.abs(y2 - y1) / vp.height };
    });
    out.push({ ...a, id: 'z:' + a.key, page, rects });
  }
  const sig = JSON.stringify(out.map((z) => [z.key, z.color, z.text, z.comment, z.rects]));
  if (sig === zSig) return;
  const old = zlist;
  zlist = out;
  zSig = sig;
  drawPages([...old, ...out].flatMap((z) => z.rects));
  renderList();
}

export function hlUnload() {
  session?.writer?.flush(true);
  session = null;
  hidePop();
  hideTip();
  paperId = null;
  list = [];
  zlist = [];
  zSig = '';
  zSeq++;
  cites.clear();
  flash = [];
  renderList();
}

export const hlCount = () => list.length + zlist.length;
export function hlShown() { $('hl-list').querySelectorAll('.hlc-note').forEach(autosize); }

// ------------------------------------------------------------ create

export const hlCanEdit = () => !!session?.writer;

export function hlCreate({ range, text, page }, withNote) {
  if (!hlCanEdit()) return null;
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
  // Zotero's first, so Inline's own highlights sit on top where they overlap.
  for (const z of zlist) {
    if (z.page !== n) continue;
    const st = zColors(z.color);
    const fl = z.id === flashId ? ' flash' : '';
    if (z.type === 'note') {
      const r = z.rects[0];
      parts.push(`<button class="zn-marker${fl}" data-zid="${esc(z.key)}" aria-label="Zotero note" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;${st}">${ZNOTE_SVG}</button>`);
      continue;
    }
    const cls = (z.type === 'underline' ? 'zul' : 'zhl') + fl;
    for (const r of z.rects) parts.push(`<div class="${cls}" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;${st}"></div>`);
  }
  for (const h of list) {
    const rs = h.rects.filter((r) => r.page === n);
    if (!rs.length) continue;
    const cls = `hl${h.note?.trim() ? ' has-note' : ''}${h.id === flashId ? ' flash' : ''}`;
    for (const r of rs) parts.push(`<div class="${cls}" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></div>`);
    if (h.note?.trim() && h.rects[0].page === n) {
      parts.push(`<button class="hl-marker" data-id="${esc(h.id)}" style="top:${h.rects[0].y * 100}%" title="${esc(h.note.slice(0, 140))}">${NOTE_SVG}</button>`);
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
  const zm = e.target.closest('.zn-marker');
  if (zm) {
    e.preventDefault();
    const z = zlist.find((x) => x.key === zm.dataset.zid);
    if (tipPinned && tip.dataset.key === z?.key) return hideTip();
    return z && showTip(z, zm.getBoundingClientRect(), true);
  }
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (e.target.closest('.annotationLayer a')) return; // let PDF links work
  const h = hitTest(e);
  if (!h) {
    hidePop();
    const z = zHit(e);
    if (z?.comment) showTip(z, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, true);
    return;
  }
  showPop(h, e.clientX, e.clientY);
}

// ------------------------------------------------------------ Zotero annotations on the page

// The Zotero highlight or underline under the pointer (topmost first).
function zHit(e) {
  const pt = pagePoint(e);
  if (!pt) return null;
  const pad = 0.002;
  return [...zlist].reverse().find((z) => z.type !== 'note' && z.page === pt.n &&
    z.rects.some((r) => pt.x >= r.x - pad && pt.x <= r.x + r.w + pad && pt.y >= r.y - pad && pt.y <= r.y + r.h + pad)) || null;
}

function onZHover(e) {
  if (tipPinned) return;
  const zm = e.target.closest?.('.zn-marker');
  if (zm) {
    const z = zlist.find((x) => x.key === zm.dataset.zid);
    return z ? showTip(z, zm.getBoundingClientRect(), false) : hideTip();
  }
  const z = window.getSelection()?.isCollapsed === false ? null : zHit(e);
  if (z?.comment) showTip(z, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, false);
  else hideTip();
}

function showTip(z, at, pinned) {
  if (!pinned && !tip.hidden && tip.dataset.key === z.key) return;
  tip.dataset.key = z.key;
  tipPinned = pinned;
  tip.classList.toggle('pinned', pinned);
  tip.setAttribute('style', zColors(z.color));
  tip.innerHTML = `
    <div class="zt-head"><span class="z-tag">${ZKIND[z.type]}</span><span>p. ${esc(z.page)}</span></div>
    ${z.comment ? `<div class="zt-body">${esc(z.comment)}</div>` : '<div class="zt-body muted">No comment</div>'}
    ${pinned ? '<div class="zt-foot">Edit in Zotero</div>' : ''}`;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let top = at.bottom + 8;
  if (top + h > innerHeight - 8) top = at.top - h - 8;
  const left = (at.left + at.right) / 2 - w / 2;
  tip.style.left = Math.max(8, Math.min(left, innerWidth - w - 8)) + 'px';
  tip.style.top = Math.max(topInset(), top) + 'px';
}
// Popups stay below the tabs bar (the top of the reading area).
const topInset = () => (ctx?.container ? ctx.container.getBoundingClientRect().top : 40) + 6;
function hideTip() { if (tip) { tip.hidden = true; tipPinned = false; } }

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
  pop.style.top = Math.max(topInset(), Math.min(y + 12, innerHeight - hh - 8)) + 'px';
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
  const total = list.length + zlist.length;
  if (badge) badge.textContent = total ? String(total) : '';
  if (!el) return;
  if (session && !session.writer) {
    const message = session.loading
      ? '<div class="empty-hint"><p>Loading highlights…</p></div>'
      : '<div class="empty-hint"><p>Couldn’t load Inline highlights.</p><p class="muted">Reopen the paper to try again.</p></div>';
    el.innerHTML = message + (zlist.length ? zoteroGroup() : '');
    return;
  }
  if (!total) {
    el.innerHTML = `<div class="empty-hint"><p>No highlights yet.</p><p class="muted">Select text, then <kbd>H</kbd> to highlight or <kbd>N</kbd> to add a note.</p></div>`;
    return;
  }
  const sorted = [...list].sort((a, b) => a.page - b.page || a.rects[0].y - b.rects[0].y || a.rects[0].x - b.rects[0].x);
  const own = !list.length
    ? `<p class="hl-empty-mini">No highlights in Inline yet. Select text, then <kbd>H</kbd> to highlight or <kbd>N</kbd> to add a note.</p>`
    : sorted.map((h) => `
    <div class="hlc" data-id="${esc(h.id)}">
      <div class="th-head">
        <button class="th-page" data-act="jump" title="Go to this passage">p. ${esc(h.page)}</button>
        <span class="hlc-date">${new Date(h.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
        <div class="th-actions">
          <button data-act="explain" title="Ask Claude to explain this passage">Explain</button>
          <button data-act="remove" title="Remove highlight">✕</button>
        </div>
      </div>
      <div class="hlc-quote" data-act="jump" title="Go to this passage">${esc(h.text)}</div>
      <textarea class="hlc-note" rows="1" placeholder="Add a note…">${esc(h.note || '')}</textarea>
    </div>`).join('');
  el.innerHTML = own + (zlist.length ? zoteroGroup() : '');
  el.querySelectorAll('.hlc-note').forEach(autosize);
}

const zDate = (s) => {
  const t = Date.parse(String(s).replace(' ', 'T') + 'Z');
  return t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
};

// Zotero's annotations, in reading order, after Inline's own.
function zoteroGroup() {
  return `
    <div class="zgroup">
      <div class="zgroup-head"><span class="label">From Zotero</span><span class="zgroup-n">${zlist.length}</span></div>
      <p class="zgroup-hint">Read-only here. Edit or delete them in Zotero.</p>
    </div>` + zlist.map((z) => `
    <div class="hlc zc" data-zid="${esc(z.key)}" style="${zColors(z.color)}">
      <div class="th-head">
        <button class="th-page" data-act="zjump" title="Go to this passage">p. ${esc(z.page)}</button>
        <span class="z-tag">${ZKIND[z.type]}</span>
        <span class="hlc-date">${zDate(z.dateModified)}</span>
        ${z.text ? '<div class="th-actions"><button data-act="zexplain" title="Ask Claude to explain this passage">Explain</button></div>' : ''}
      </div>
      ${z.text ? `<div class="hlc-quote" data-act="zjump" title="Go to this passage">${esc(z.text)}</div>` : ''}
      ${z.comment ? `<div class="zc-comment${z.text ? '' : ' is-note'}"${z.text ? '' : ' data-act="zjump" title="Go to this note"'}>${esc(z.comment)}</div>` : ''}
    </div>`).join('');
}

function onListClick(e) {
  const card = e.target.closest('.hlc');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!card || !act) return;
  if (card.dataset.zid) {
    const z = zlist.find((x) => x.key === card.dataset.zid);
    if (z && act === 'zjump') jumpTo(z);
    if (z && act === 'zexplain') ctx.onExplain(z);
    return;
  }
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
  if (!hlCanEdit() || !h || (h.note || '') === e.target.value) return;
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
  if (!hlCanEdit()) return;
  const current = session;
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
    if (session !== current) return;
    list.splice(idx, 0, h);
    save();
    drawPages(h.rects);
    renderList();
  };
}

// ------------------------------------------------------------ persistence

function save() { session?.writer?.schedule(400); }
addEventListener('pagehide', () => session?.writer?.flush(true));
