import { openPdf, viewerLib, guessMeta } from './pdf.js';
import { api, toast, esc, autosize, streamAsk, copyBibtex, prefetchBibtex, setSourceLink } from './util.js';
import { renderMarkdown } from './markdown.js';
import { lastNode } from './library.js';
import { tabsOpened, tabsSetTitle, tabsSetRenameHandler } from './tabs.js';
import { toggleTheme } from './theme.js';
import { MODELS, EFFORTS } from './models.js';
import { memoInit, memoLoad, memoUnload, memoShown } from './memos.js';
import { hlInit, hlLoad, hlUnload, hlCanEdit, hlCreate, hlDrawPage, hlShown, hlFlash, hlSetCites, hlCiteAt, hlRectsFromRange } from './highlights.js';
import { loadPaperList, trackPaperList } from './paper-list.js';
import { linesFromTextContent, extractReferences, matchCitation, matchEntries, lineRect } from './refs.js';

const $ = (id) => document.getElementById(id);
const container = $('viewer-container');
const viewerEl = $('viewer');
const toolbar = $('sel-toolbar');
const threadsEl = $('threads');
const pageInput = $('page-input');

const LABEL = { define: 'Define', explain: 'Explain', cite: 'Reference', ask: 'Ask', paper: 'Question' };
const isPageNum = (n) => Number.isSafeInteger(n) && n > 0 && n <= 100000;
const modelName = (id) => MODELS.find((m) => m.id === id)?.name || id;

const store = {
  get(k, d) { try { const v = localStorage.getItem('inline:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('inline:' + k, JSON.stringify(v)); } catch {} },
};

let pdf = null;   // { viewer, eventBus, linkService }
let viewerInit;
let S = null;     // state of the open paper
let pending = null; // current selection { text, page }
let readerGeneration = 0;

// ------------------------------------------------------------ open / close

function ensureViewer() {
  if (pdf) return pdf;
  return viewerInit ??= createViewer().finally(() => { viewerInit = null; });
}

async function createViewer() {
  const { PDFViewer, EventBus, PDFLinkService, PDFFindController } = await viewerLib();
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  const findController = new PDFFindController({ linkService, eventBus });
  const viewer = new PDFViewer({ container, viewer: viewerEl, eventBus, linkService, findController, removePageBorders: true });
  linkService.setViewer(viewer);
  const goTo = linkService.goToDestination.bind(linkService);
  linkService.goToDestination = async (dest) => {
    rememberSpot();
    await goTo(dest);
    flashDestination(dest).catch(() => {});
  };
  eventBus.on('pagerendered', (e) => hlDrawPage(e.pageNumber));
  eventBus.on('textlayerrendered', (e) => { hlDrawPage(e.pageNumber); detectCitations(e.pageNumber).catch(() => {}); });
  memoInit({
    currentPage: () => pdf.viewer.currentPageNumber,
    goToPage: (n) => { pdf.viewer.currentPageNumber = n; },
  });
  hlInit({
    viewerEl,
    container,
    switchTab,
    // The page's viewport at scale 1, as the viewer shows it (for Zotero's PDF-point rects).
    pageViewport: async (n) => {
      if (!S || n < 1 || n > S.doc.numPages) return null;
      const page = await S.doc.getPage(n);
      return page.getViewport({ scale: 1, rotation: (page.rotate + (pdf?.viewer.pagesRotation || 0)) % 360 });
    },
    onExplain: (h) => {
      switchTab('companion');
      const thread = newThread({ mode: 'explain', selection: h.text, page: h.page });
      if (thread) runExchange(thread, null);
    },
  });
  eventBus.on('pagesinit', () => {
    if (!S) return;
    const scale = store.get('scale', 'page-width');
    viewer.currentScaleValue = scale;
    if (S.paper.page > 1) viewer.currentPageNumber = Math.min(S.paper.page, S.doc.numPages);
  });
  eventBus.on('pagechanging', (e) => {
    if (!S) return;
    pageInput.value = e.pageNumber;
    S.paper.page = e.pageNumber;
    clearTimeout(S.saveTimer);
    const id = S.paper.id;
    S.saveTimer = setTimeout(() => api(`/api/papers/${id}`, { method: 'PATCH', body: { page: e.pageNumber, lastOpened: Date.now() } }).catch(() => {}), 600);
  });
  eventBus.on('scalechanging', (e) => {
    if (S) store.set('scale', e.presetValue || e.scale);
  });
  new ResizeObserver(() => {
    if (panelAnimating) return; // re-fit once the sidebar finishes sliding
    if (S && ['page-width', 'page-fit', 'auto'].includes(viewer.currentScaleValue)) viewer.currentScaleValue = viewer.currentScaleValue;
  }).observe(container);
  eventBus.on('updatefindmatchescount', (e) => showFindCount(e.matchesCount));
  eventBus.on('updatefindcontrolstate', (e) => { showFindCount(e.matchesCount, e.state); keepMatchVisible(); });
  pdf = { viewer, eventBus, linkService, findController };
  return pdf;
}

export async function openReader(id) {
  closeReader();
  const generation = readerGeneration;
  threadsEl.innerHTML = '<div class="empty-hint"><p>Loading conversations…</p></div>';
  paperAsk.disabled = true;
  renderThreadsBar();
  let viewer, linkService, paper, doc;
  const gone = () => Object.assign(new Error('missing'), { missing: true, userMessage: 'This PDF was moved or deleted. Put it back in your papers folder.' });
  try {
    ({ viewer, linkService } = await ensureViewer());
    if (generation !== readerGeneration) return;
    paper = await api(`/api/papers/${id}`);
    if (generation !== readerGeneration) return;
    if (paper.missing) throw gone();
    doc = await openPdf(id).catch((e) => { throw e?.status === 404 || /Missing/.test(e?.name) ? gone() : e; });
  } catch (error) {
    if (generation !== readerGeneration) return;
    throw error;
  }
  if (generation !== readerGeneration) {
    await doc.destroy();
    return;
  }
  const state = S = { paper, doc, text: new Map(), refs: null, threads: [], threadWriter: null, saveTimer: null };
  tabsOpened(paper);
  document.title = paper.title + ' — Inline';
  const zl = $('open-zotero');
  zl.hidden = !paper.zoteroLink;
  if (paper.zoteroLink) zl.href = paper.zoteroLink;
  setSourceLink($('open-source'), paper.sourceUrl);
  prefetchBibtex(id, true).promise.catch(() => {});
  $('page-count').textContent = doc.numPages;
  pageInput.style.width = `${String(doc.numPages).length}ch`; // as wide as the longest page number
  pageInput.value = paper.page || 1;
  paintPaper(store.get('darkPages', false));
  syncPicker(); // Settings may have changed the default model / effort
  viewer.setDocument(doc);
  linkService.setDocument(doc);

  api(`/api/papers/${id}`, { method: 'PATCH', body: { lastOpened: Date.now(), numPages: doc.numPages } }).catch(() => {});
  if (paper.titleSource === 'filename') {
    guessMeta(doc).then((m) => {
      if (!m.title || S !== state) return;
      S.paper.title = m.title;
      tabsSetTitle(id, m.title);
      api(`/api/papers/${id}`, { method: 'PATCH', body: { title: m.title, titleSource: 'pdf', ...(m.authors ? { authors: m.authors } : {}) } });
    });
  }

  const threadUrl = `/api/papers/${id}/threads`;
  const [threads] = await Promise.all([loadPaperList(threadUrl), hlLoad(id), memoLoad(id)]);
  if (S !== state) return;
  if (threads) {
    state.threads = threads;
    threads.forEach((t, i) => { if (t.collapsed === undefined) t.collapsed = i > 0; }); // older answers start folded
    state.threadWriter = trackPaperList(threadUrl, 'conversations', () => JSON.stringify(
      state.threads.map(({ ctrl, busy, status, error, errorCode, ...rest }) => rest),
    ));
    threadsEl.replaceChildren(...threads.map((t) => buildThread(t, false)));
    paperAsk.disabled = false;
  } else {
    threadsEl.innerHTML = '<div class="empty-hint"><p>Couldn’t load conversations.</p><p class="muted">Reopen the paper to try again.</p></div>';
  }
  renderThreadsBar();
  switchTab('companion', false); // a collapsed sidebar stays collapsed
  setTimeout(() => S === state && references(), 1500); // warm the reference index
}

export function closeReader() {
  readerGeneration++;
  hideToolbar();
  closeFind(false);
  hlUnload();
  memoUnload();
  if (!S) return;
  for (const t of S.threads) t.ctrl?.abort();
  S.threadWriter?.flush(true);
  clearTimeout(S.saveTimer);
  api(`/api/papers/${S.paper.id}`, { method: 'PATCH', body: { page: S.paper.page } }).catch(() => {});
  pdf?.viewer.setDocument(null);
  pdf?.linkService.setDocument(null);
  S.doc.destroy();
  S = null;
}

addEventListener('pagehide', () => S?.threadWriter?.flush(true));

// ------------------------------------------------------------ text helpers

function pageText(n) {
  if (!S.text.has(n)) {
    S.text.set(n, S.doc.getPage(n).then((p) => p.getTextContent()).then((tc) =>
      tc.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : '')).join('').replace(/[ \t]+/g, ' ')));
  }
  return S.text.get(n);
}

// The whole paper, page by page, for questions about the paper as a whole.
// Very long documents (books) fall back to the pages around where you are.
const FULL_TEXT_LIMIT = 300000; // characters, roughly 75k tokens
async function fullText() {
  if (S.full === undefined) {
    const parts = [];
    for (let n = 1; n <= S.doc.numPages; n++) parts.push(`[page ${n}]\n${(await pageText(n)).trim()}`);
    const text = parts.join('\n\n').normalize('NFKC');
    S.full = text.length <= FULL_TEXT_LIMIT ? text : null;
  }
  return S.full;
}

async function contextAround(n) {
  const cur = await pageText(n);
  const prev = n > 1 ? (await pageText(n - 1)).slice(-900) : '';
  const next = n < S.doc.numPages ? (await pageText(n + 1)).slice(0, 900) : '';
  return [prev && `[…end of page ${n - 1}]\n${prev}`, cur, next && `[start of page ${n + 1}…]\n${next}`].filter(Boolean).join('\n\n');
}

function references() {
  S.refs ||= (async () => {
    const lines = [];
    for (let n = 1; n <= S.doc.numPages; n++) {
      const page = await S.doc.getPage(n);
      const tc = await page.getTextContent();
      lines.push(...linesFromTextContent(tc, n, page.getViewport({ scale: 1 })));
    }
    const r = extractReferences(lines);
    console.info(`[inline] ${r.entries.length} references (${r.style})`);
    return r;
  })();
  return S.refs;
}

const cleanSelection = (s) =>
  s.normalize('NFKC').replace(/(\w)-\s*\n\s*(?=[a-z])/g, '$1').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------ selection toolbar

function readSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const text = cleanSelection(sel.toString());
  if (!text) return null;
  const node = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
  const pageEl = node?.closest('.page');
  return { text, page: pageEl ? Number(pageEl.dataset.pageNumber) : pdf.viewer.currentPageNumber, rect: range.getBoundingClientRect(), range: range.cloneRange() };
}

// Popups stay below the tabs bar (and the top of the reading area).
const topInset = () => container.getBoundingClientRect().top + 6;

function showToolbar(at) {
  toolbar.hidden = false;
  const w = toolbar.offsetWidth, h = toolbar.offsetHeight;
  let top, left;
  if (at.top == null) { top = at.y + 10; left = at.x - w / 2; } // a point (right-click); a selection rect has .top
  else {
    top = at.top - h - 8;
    if (top < topInset() + 4) top = at.bottom + 8;
    left = at.left + at.width / 2 - w / 2;
  }
  toolbar.style.top = Math.max(topInset(), Math.min(top, innerHeight - h - 8)) + 'px';
  toolbar.style.left = Math.max(8, Math.min(left, innerWidth - w - 8)) + 'px';
}
function hideToolbar() { toolbar.hidden = true; pending = null; }

container.addEventListener('mouseup', (e) => {
  if (e.button !== 0) return;
  setTimeout(() => {
    const s = readSelection();
    if (!s) return hideToolbar();
    pending = s;
    showToolbar(s.rect);
  }, 0);
});
container.addEventListener('mousedown', (e) => { if (e.button === 0) hideToolbar(); });
container.addEventListener('contextmenu', (e) => {
  const s = readSelection();
  if (!s) return;
  e.preventDefault();
  pending = s;
  showToolbar({ x: e.clientX, y: e.clientY });
});
container.addEventListener('scroll', () => {
  if (toolbar.hidden) return;
  const s = readSelection();
  if (!s || s.rect.bottom < topInset() || s.rect.top > innerHeight) return hideToolbar();
  showToolbar(s.rect);
}, { passive: true });
toolbar.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
toolbar.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (b) act(b.dataset.mode);
});

function act(mode) {
  if (!pending || !S) return;
  const { text, page, range } = pending;
  hideToolbar();
  if (mode === 'search') {
    // Opens a normal web search for the selection in a new browser tab.
    window.open('https://www.google.com/search?q=' + encodeURIComponent(text.slice(0, 500)), '_blank', 'noopener');
    window.getSelection()?.removeAllRanges();
    return;
  }
  if (mode === 'highlight' || mode === 'note') {
    if (!hlCanEdit()) return toast('Highlights are unavailable. Reopen the paper to try again.');
    const h = hlCreate({ range, text, page }, mode === 'note');
    window.getSelection()?.removeAllRanges();
    if (!h) toast("Couldn't highlight that selection");
    else if (mode === 'highlight') toast('Highlighted');
    return;
  }
  window.getSelection()?.removeAllRanges();
  switchTab('companion');
  const t = newThread({ mode, selection: text, page });
  if (!t) return;
  if (mode === 'ask') {
    const ta = threadsEl.querySelector(`[data-id="${t.id}"] .followup textarea`);
    ta.placeholder = 'Your question about this passage…';
    ta.focus();
  } else {
    runExchange(t, null);
  }
}

// ------------------------------------------------------------ threads

function newThread({ mode, selection, page, typed = false }) {
  if (!S?.threadWriter) {
    toast('Conversations are unavailable. Reopen the paper to try again.');
    return null;
  }
  const t = { id: Math.random().toString(36).slice(2, 10), mode, selection, page, typed, createdAt: Date.now(), sessionId: null, lookup: null, exchanges: [], savedCount: 0, collapsed: false };
  // The new answer is the one you're reading: fold the others away.
  for (const x of S.threads) if (!x.collapsed) setThreadCollapsed(x, true, false);
  S.threads.unshift(t);
  threadsEl.prepend(buildThread(t, true));
  threadsEl.scrollTop = 0;
  renderThreadsBar();
  return t;
}

// ------------------------------------------------------------ folding threads

const CHEVRON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function setThreadCollapsed(t, on, persist = true) {
  t.collapsed = on;
  const el = threadsEl.querySelector(`.thread[data-id="${t.id}"]`);
  if (el) {
    el.classList.toggle('collapsed', on);
    el.querySelector('.th-toggle').setAttribute('aria-expanded', !on);
    el.querySelector('.th-toggle').title = on ? 'Expand' : 'Collapse';
  }
  if (persist) { renderThreadsBar(); persistSoon(); }
}

// One-line identity of a thread for its folded state: the passage, or the question.
function threadSummary(t) {
  const q = t.exchanges.find((x) => x.q)?.q;
  if (t.selection && t.mode !== 'paper') return { kind: 'is-quote', text: t.selection };
  return { kind: 'is-q', text: q || (t.mode === 'ask' ? 'Your question…' : '') };
}

function renderThreadsBar() {
  const bar = $('threads-bar');
  const n = S?.threads.length || 0;
  bar.hidden = n < 2;
  if (n < 2) return;
  const open = S.threads.filter((t) => !t.collapsed).length;
  bar.querySelector('.tb-count').textContent = `${n} answers`;
  const b = bar.querySelector('button');
  b.textContent = open ? 'Collapse all' : 'Expand all';
  b.dataset.to = open ? 'collapse' : 'expand';
}
$('threads-bar').querySelector('button').addEventListener('click', (e) => {
  const collapse = e.currentTarget.dataset.to === 'collapse';
  for (const t of S?.threads || []) setThreadCollapsed(t, collapse, false);
  renderThreadsBar();
  persistSoon();
});

function persistSoon() { S?.threadWriter?.schedule(500); }

function buildThread(t, fresh) {
  const el = document.createElement('div');
  el.className = 'thread' + (fresh ? ' fresh' : '') + (t.collapsed ? ' collapsed' : '');
  el.dataset.id = t.id;
  el.innerHTML = `
    <div class="th-head">
      <span class="th-mode">${esc(Object.hasOwn(LABEL, t.mode) ? LABEL[t.mode] : '')}</span>
      ${isPageNum(t.page) ? `<button class="th-page" title="Go to page">p. ${t.page}</button>` : ''}
      <span class="th-model"></span>
      <span class="th-more"></span>
      <button class="th-toggle" aria-expanded="${!t.collapsed}" title="${t.collapsed ? 'Expand' : 'Collapse'}">${CHEVRON}</button>
    </div>
    <div class="th-fold th-sum-fold"><div class="th-fold-in"><div class="th-sum"></div></div></div>
    <div class="th-fold th-main"><div class="th-fold-in">
      ${t.selection ? `<div class="quote" title="Click to expand">${esc(t.selection)}</div>` : ''}
      <div class="lookup-slot"></div>
      <div class="body"></div>
      <form class="followup"><textarea rows="1" placeholder="Follow up…"></textarea></form>
    </div></div>`;
  // Folded: the whole card opens it. Open: the header row folds it.
  el.addEventListener('click', (e) => {
    if (t.collapsed) {
      if (e.target.closest('.th-page')) return;
      setThreadCollapsed(t, false);
    } else if (e.target.closest('.th-toggle') || (e.target.closest('.th-head') && !e.target.closest('button'))) {
      setThreadCollapsed(t, true);
    }
  });
  el.querySelector('.th-page')?.addEventListener('click', () => { pdf.viewer.currentPageNumber = t.page; });
  el.querySelector('.quote')?.addEventListener('click', (e) => e.currentTarget.classList.toggle('open'));
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); openCardMenu(t, el, e.clientX, e.clientY); });
  const ta = el.querySelector('.followup textarea');
  ta.addEventListener('input', () => autosize(ta));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const q = ta.value.trim();
      if (!q || t.busy) return;
      ta.value = '';
      autosize(ta);
      runExchange(t, q);
    }
    if (e.key === 'Escape') ta.blur();
  });
  renderThread(t, el);
  return el;
}

function renderThread(t, el = threadsEl.querySelector(`[data-id="${t.id}"]`)) {
  if (!el) return;
  const lookups = Array.isArray(t.lookup) ? t.lookup.filter(Boolean) : t.lookup ? [t.lookup] : [];
  el.querySelector('.lookup-slot').innerHTML = lookups.map((l) => `
    <div class="lookup">
      <div class="lt">${esc(l.title)}</div>
      <div class="lm">${esc((l.authors || []).slice(0, 4).join(', '))}${l.authors?.length > 4 ? ' et al.' : ''}${l.year ? ` · ${l.year}` : ''}${l.venue ? ` · ${esc(l.venue)}` : ''}${l.citedBy != null ? ` · cited ${l.citedBy.toLocaleString()}×` : ''}</div>
      <div class="ll">
        ${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener">${l.doi ? 'DOI' : 'Link'}</a>` : ''}
        ${l.oaUrl ? `<a href="${esc(l.oaUrl)}" target="_blank" rel="noopener">Open PDF</a>` : ''}
        <a href="https://scholar.google.com/scholar?q=${encodeURIComponent(l.title)}" target="_blank" rel="noopener">Scholar</a>
      </div>
    </div>`).join('');
  const parts = [];
  t.exchanges.forEach((ex, i) => {
    if (ex.q && (i > 0 || t.mode === 'ask' || t.mode === 'paper')) parts.push(`<div class="q">${esc(ex.q)}</div>`);
    if (ex.a) parts.push(`<div class="md">${renderMarkdown(ex.a)}</div>`);
    if (ex.a && ex.usage) parts.push(usageLine(ex.usage));
  });
  if (t.status) parts.push(`<div class="status">${esc(t.status)}</div>`);
  // Setup problems get a friendly note and a way to fix them; anything else shows as is.
  const SETUP_ERR = {
    no_backend: ["Inline isn't connected to Claude yet. Connect it once and every question works.", 'Set up AI'],
    claude_not_found: ["Inline can't find Claude Code on this Mac. Check it in Settings, or switch to an API key.", 'Open AI settings'],
  };
  if (t.error && SETUP_ERR[t.errorCode]) {
    const [msg, btn] = SETUP_ERR[t.errorCode];
    parts.push(`<div class="err no-backend">${msg}<span class="nb-row"><button class="btn setup-ai">${btn}</button><button class="btn ghost retry">Retry</button></span></div>`);
  } else if (t.error && t.errorCode === 'session_backend_mismatch') {
    parts.push(`<div class="err no-backend">${esc(t.error)}<span class="nb-row"><button class="btn setup-ai as-new">Ask as a new question</button></span></div>`);
  } else if (t.error) parts.push(`<div class="err">${esc(t.error)} <button class="btn ghost retry">Retry</button></div>`);
  const body = el.querySelector('.body');
  body.innerHTML = parts.join('');
  body.querySelector('.setup-ai:not(.as-new)')?.addEventListener('click', () => {
    dispatchEvent(new CustomEvent('inline:settings', { detail: { section: 'ai', flow: true } }));
  });
  // A follow-up whose thread began under the other AI setup: move it to the main ask box.
  body.querySelector('.as-new')?.addEventListener('click', () => {
    const last = t.exchanges.pop();
    t.error = null;
    t.errorCode = null;
    renderThread(t);
    persistThreads();
    paperAsk.value = last?.q || '';
    autosize(paperAsk);
    paperAsk.focus();
  });
  body.querySelector('.retry')?.addEventListener('click', () => {
    const last = t.exchanges.pop();
    t.error = null;
    t.errorCode = null;
    runExchange(t, last?.q ?? null);
  });
  const ta = el.querySelector('.followup textarea');
  ta.disabled = !!t.busy;
  el.querySelector('.followup').hidden = !t.exchanges.length && t.mode !== 'ask';
  const sum = threadSummary(t);
  const sumEl = el.querySelector('.th-sum');
  sumEl.className = 'th-sum ' + sum.kind;
  sumEl.textContent = sum.text;
  const follow = t.exchanges.filter((x, i) => x.q && (i > 0 || (t.mode !== 'ask' && t.mode !== 'paper'))).length;
  el.querySelector('.th-more').textContent = follow ? `+${follow} follow-up${follow > 1 ? 's' : ''}` : '';
  const lastEx = [...t.exchanges].reverse().find((x) => x.model);
  el.querySelector('.th-model').textContent = lastEx ? modelName(lastEx.model) + (lastEx.web ? ' · web' : '') : '';
}

// "17.6k in · 15.1k cached · 427 out" under an answer; full breakdown on hover.
const kTok = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n));
function usageLine(u) {
  if (![u.input, u.cacheWrite, u.cacheRead, u.output].every(Number.isFinite)) return '';
  const total = u.input + u.cacheWrite + u.cacheRead;
  const tip = [
    `Read from cache: ${u.cacheRead.toLocaleString()} tokens (cheap)`,
    `Newly read: ${(u.input + u.cacheWrite).toLocaleString()} tokens`,
    `Written: ${u.output.toLocaleString()} tokens`,
    u.searches ? `Web searches: ${u.searches}` : '',
  ].filter(Boolean).join('\n');
  return `<div class="usage" title="${esc(tip)}">${kTok(total)} in${u.cacheRead ? ` · ${kTok(u.cacheRead)} cached` : ''} · ${kTok(u.output)} out${u.searches ? ` · ${u.searches} search${u.searches > 1 ? 'es' : ''}` : ''}</div>`;
}

let rafPending = new Set();
function scheduleRender(t) {
  if (rafPending.has(t)) return;
  rafPending.add(t);
  requestAnimationFrame(() => {
    rafPending.delete(t);
    if (S?.threads.includes(t)) renderThread(t);
  });
}

async function runExchange(t, question) {
  const state = S;
  if (!state?.threadWriter || !state.threads.includes(t)) return;
  const paperId = state.paper.id;
  const ex = { q: question, a: '', model: picker.model, effort: picker.effort, web: webFor(t.mode) };
  t.exchanges.push(ex);
  t.busy = true;
  t.error = null;
  t.errorCode = null;
  t.status = t.mode === 'cite' && !t.sessionId ? 'Finding the reference…' : 'Thinking…';
  renderThread(t);
  const ctrl = (t.ctrl = new AbortController());
  try {
    let body;
    if (t.sessionId) {
      body = { sessionId: t.sessionId, question, model: ex.model, effort: ex.effort, web: ex.web };
      if (await fullText()) body.context = { fullText: await fullText() };
    } else {
      const page = t.page || pdf.viewer.currentPageNumber;
      body = {
        paperId,
        mode: t.mode,
        model: ex.model,
        effort: ex.effort,
        web: ex.web,
        selection: t.selection,
        typed: !!t.typed,
        question,
        // Every question gets the whole paper (cached, so it's read once per sitting).
        // Selection actions also get the pages around the selection as their focus.
        context: t.mode === 'paper' && (await fullText())
          ? { title: S.paper.title, pageNum: page, fullText: await fullText() }
          : (await fullText())
            ? { title: S.paper.title, pageNum: page, pageText: await contextAround(page), fullText: await fullText() }
            : {
              title: S.paper.title,
              pageNum: page,
              pageText: await contextAround(page),
              firstPage: (await pageText(1)).slice(0, 2500),
            },
      };
      if (t.mode === 'cite') {
        const refs = await references();
        const m = matchCitation(t.selection, refs);
        body.reference = { entries: m.entries, selectionIsEntry: m.selectionIsEntry, section: m.entries.length || m.selectionIsEntry ? '' : refs.section };
      }
    }
    ctrl.signal.throwIfAborted();
    await streamAsk(body, {
      status: (d) => { t.status = d.text; scheduleRender(t); },
      restart: () => { ex.a = ''; scheduleRender(t); },
      usage: (d) => { ex.usage = d; },
      lookup: (d) => { t.lookup = d; scheduleRender(t); },
      session: (d) => { t.sessionId = d.id; },
      delta: (d) => { ex.a += d.text; t.status = null; scheduleRender(t); },
      error: (d) => { t.error = d.message || 'Something went wrong.'; t.errorCode = d.code || null; },
    }, ctrl.signal);
  } catch (e) {
    if (e.name !== 'AbortError') t.error = e.message;
  }
  t.busy = false;
  t.status = null;
  t.ctrl = null;
  if (S !== state || !state.threads.includes(t)) return;
  if (!ex.a && !t.error) t.error = 'No answer came back.';
  renderThread(t);
  persistThreads();
}

function persistThreads() { S?.threadWriter?.flush(); }

// ------------------------------------------------------------ notes

const short = (s, n) => (s.length > n ? s.slice(0, n).trim() + '…' : s);

function threadMarkdown(t, from) {
  const done = t.exchanges.filter((x) => x.a);
  const cont = from > 0;
  const heading = {
    define: `Define — “${short(t.selection || '', 60)}”`,
    explain: 'Explain',
    cite: `Reference — ${short(t.selection || '', 60)}`,
    ask: 'Ask',
    paper: `Question — ${short(done[0]?.q || '', 70)}`,
  }[t.mode];
  let md = `## ${cont ? 'Follow-up: ' : ''}${heading}${t.page ? ` · p. ${t.page}` : ''}\n\n`;
  if (t.selection && t.mode !== 'paper') {
    const sel = cont ? short(t.selection, 200) : t.selection;
    md += sel.split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
  }
  if (!cont) {
    const lookups = Array.isArray(t.lookup) ? t.lookup.filter(Boolean) : t.lookup ? [t.lookup] : [];
    for (const l of lookups) {
      const who = (l.authors || []).slice(0, 3).join(', ') + (l.authors?.length > 3 ? ' et al.' : '');
      md += `**Cited work:** ${l.title}${l.year ? ` (${l.year})` : ''}${who ? ` — ${who}` : ''}${l.url ? ` · [link](${l.url})` : ''}\n\n`;
    }
  }
  done.slice(from).forEach((ex, i) => {
    if (ex.q && (from + i > 0 || t.mode === 'ask' || t.mode === 'paper')) md += `**Q:** ${ex.q}\n\n`;
    md += ex.a.trim() + '\n\n';
  });
  md += `<sub>${new Date().toISOString().slice(0, 10)}</sub>`;
  return md;
}



// The sidebar: one tab at a time, picked from the tabs along its top. It can
// collapse away (the toggle in the document header stays); picking a tab (or anything that shows an answer there)
// opens it again on that tab.
const panel = $('panel');
const TAB_NAME = { companion: 'Companion', highlights: 'Highlights', notes: 'Notes' };
let activeTab = 'companion';
let panelAnimating = false, panelAnimTimer = null, panelFit = null;
const FIT_MODES = ['page-width', 'page-fit', 'auto'];

function switchTab(name, reveal = true) {
  activeTab = name;
  for (const b of panel.querySelectorAll('.stab[data-tab]')) {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
  }
  $('panel-title').textContent = TAB_NAME[name];
  $('tab-companion').hidden = name !== 'companion';
  $('tab-highlights').hidden = name !== 'highlights';
  $('tab-notes').hidden = name !== 'notes';
  if (reveal && panelCollapsed()) setCollapsed(false);
  if (name === 'notes') memoShown();
  if (name === 'highlights') hlShown();
}

const panelCollapsed = () => panel.classList.contains('collapsed');

function setCollapsed(on, animate = true) {
  if (on === panelCollapsed()) return;
  // The pages don't re-render on every frame of the slide. Collapsing: they
  // keep their size and grow once at the end. Expanding: they shrink to their
  // final width up front (CSS-scaled, like a pinch), so they're never clipped.
  if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const v = pdf?.viewer;
    if (!panelAnimating) panelFit = S && v && FIT_MODES.includes(v.currentScaleValue) ? v.currentScaleValue : null;
    panelAnimating = true;
    clearTimeout(panelAnimTimer);
    panelAnimTimer = setTimeout(panelSettled, 320); // in case transitionend never fires
    if (!on && panelFit === 'page-width') {
      const cw = container.clientWidth;
      const target = cw - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-w')) - panel.getBoundingClientRect().width);
      if (cw > 0 && target > 100) v.updateScale({ scaleFactor: target / cw, drawingDelay: 260 });
    }
  }
  panel.classList.toggle('collapsed', on);
  $('reader').classList.toggle('collapsed-panel', on);
  const t = $('panel-toggle');
  const label = on ? 'Expand sidebar' : 'Collapse sidebar';
  t.title = label;
  t.setAttribute('aria-label', label);
  t.setAttribute('aria-expanded', !on);
  store.set('panelCollapsed', on);
  if (!panelAnimating) refit();
}

function panelSettled() {
  if (!panelAnimating) return;
  panelAnimating = false;
  clearTimeout(panelAnimTimer);
  if (panelFit && S && pdf) pdf.viewer.currentScaleValue = panelFit; // back to fit mode, at the new width
  panelFit = null;
}
panel.addEventListener('transitionend', (e) => { if (e.target === panel && e.propertyName === 'width') panelSettled(); });

function refit() {
  const v = pdf?.viewer;
  if (S && v && FIT_MODES.includes(v.currentScaleValue)) v.currentScaleValue = v.currentScaleValue;
}

panel.querySelectorAll('.stab[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('panel-toggle').addEventListener('click', () => setCollapsed(!panelCollapsed()));
panel.classList.add('no-anim');
setCollapsed(store.get('panelCollapsed', false), false);
requestAnimationFrame(() => requestAnimationFrame(() => panel.classList.remove('no-anim')));

// ------------------------------------------------------------ controls

// The left toolbar's Notion icon mirrors the status row in the Notes tab (memos.js owns that row).
{
  const row = $('notion-row'), btn = $('open-notion'), dot = btn.querySelector('.lt-dot');
  const sync = () => {
    btn.hidden = row.hidden;
    const text = row.querySelector('.ns-text')?.textContent.trim();
    btn.title = text ? text : 'Notion';
    dot.hidden = !text;
    dot.classList.toggle('err', !!row.querySelector('.ns-err'));
    dot.classList.toggle('busy', !!row.querySelector('.ns-dot'));
  };
  new MutationObserver(sync).observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  btn.addEventListener('click', () => switchTab('notes'));
}

$('copy-bibtex').addEventListener('click', () => S && copyBibtex(S.paper.id));
export const toLibrary = () => (location.hash = '#/lib/' + encodeURIComponent(lastNode()));
$('page-prev').addEventListener('click', () => { if (S && pdf.viewer.currentPageNumber > 1) pdf.viewer.currentPageNumber -= 1; });
$('page-next').addEventListener('click', () => { if (S && pdf.viewer.currentPageNumber < S.doc.numPages) pdf.viewer.currentPageNumber += 1; });
$('theme-toggle').addEventListener('click', toggleTheme);
$('zoom-in').addEventListener('click', () => zoom(1.15));
$('zoom-out').addEventListener('click', () => zoom(1 / 1.15));
$('zoom-fit').addEventListener('click', () => { pdf.viewer.currentScaleValue = 'page-width'; });
function zoom(f) { pdf.viewer.currentScale = Math.max(0.4, Math.min(4, pdf.viewer.currentScale * f)); }

// Trackpad pinch. Chrome/Arc/Edge/Firefox report it as ctrl+wheel; Safari uses gesture events.
// The page is CSS-scaled immediately and re-rendered sharply once the pinch pauses.
let pinchTarget = null, pinchReset = null;
function pinchTo(factor, x, y) {
  if (!S) return;
  const v = pdf.viewer;
  pinchTarget = Math.max(0.3, Math.min(5, (pinchTarget ?? v.currentScale) * factor));
  v.updateScale({ scaleFactor: pinchTarget / v.currentScale, origin: [x, y], drawingDelay: 250 });
  clearTimeout(pinchReset);
  pinchReset = setTimeout(() => (pinchTarget = null), 300);
}
container.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  pinchTo(Math.exp(-dy * 0.01), e.clientX, e.clientY);
}, { passive: false });
let gestureLast = 1;
container.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureLast = 1; });
container.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  pinchTo(e.scale / gestureLast, e.clientX, e.clientY);
  gestureLast = e.scale;
});
container.addEventListener('gestureend', (e) => e.preventDefault());
$('invert').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-paper]');
  if (b) setDarkPages(b.dataset.paper === 'dark');
});
function toggleDark() { setDarkPages(!store.get('darkPages', false)); }
function setDarkPages(on) { store.set('darkPages', on); paintPaper(on); }
// Paper colour: the pages themselves, the segmented control, and the glass tint (body.page-dark).
function paintPaper(on) {
  viewerEl.classList.toggle('dark-pages', on);
  document.body.classList.toggle('page-dark', on);
  $('invert').querySelectorAll('button').forEach((b) => {
    const active = (b.dataset.paper === 'dark') === on;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active);
  });
}
paintPaper(store.get('darkPages', false));
pageInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const n = parseInt(pageInput.value, 10);
  if (n >= 1 && n <= S.doc.numPages) pdf.viewer.currentPageNumber = n;
  pageInput.value = pdf.viewer.currentPageNumber;
  pageInput.blur();
});
pageInput.addEventListener('blur', () => { if (pdf.viewer) pageInput.value = pdf.viewer.currentPageNumber; });
// Renaming happens in the active tab (double-click its title); tabs.js hands the new name here.
tabsSetRenameHandler((id, t) => {
  if (S?.paper.id === id) S.paper.title = t;
  api(`/api/papers/${id}`, { method: 'PATCH', body: { title: t, titleSource: 'user' } }).then(() => prefetchBibtex(id, true)).catch(() => {});
  toast('Renamed');
});


const paperAsk = $('paper-ask').querySelector('textarea');
const askChip = $('ask-chip');
const cmdMenu = $('cmd-menu');

// Slash commands: "/d term", "/e concept", "/r Hardt 2016" ask without selecting.
const CMDS = [
  { key: 'd', alias: ['define'], mode: 'define', name: 'Define', hint: 'a term, and where the paper uses it', ph: 'Term to define…' },
  { key: 'e', alias: ['explain'], mode: 'explain', name: 'Explain', hint: 'a concept, in this paper’s context', ph: 'What should I explain…' },
  { key: 'r', alias: ['ref', 'reference'], mode: 'cite', name: 'Reference', hint: 'a cited paper, e.g. Hardt 2016 or 12', ph: 'Author and year, or reference number…' },
];
let askCmd = null, cmdActive = 0, cmdShown = [];

function setAskCmd(c) {
  askCmd = c;
  askChip.hidden = !c;
  askChip.textContent = c ? c.name : '';
  paperAsk.placeholder = c ? c.ph : 'Ask about this paper…';
  hideCmdMenu();
  paperAsk.focus();
}
function hideCmdMenu() { cmdMenu.hidden = true; cmdShown = []; }
function showCmdMenu(filter) {
  const f = filter.toLowerCase();
  cmdShown = CMDS.filter((c) => !f || c.key.startsWith(f) || c.alias.some((a) => a.startsWith(f)) || c.name.toLowerCase().startsWith(f));
  if (!cmdShown.length) return hideCmdMenu();
  cmdActive = Math.min(cmdActive, cmdShown.length - 1);
  cmdMenu.innerHTML = cmdShown.map((c, i) => `
    <button type="button" class="mi${i === cmdActive ? ' active' : ''}" data-i="${i}">
      <span class="cmd-key">/${c.key}</span><span class="mi-name">${c.name}</span><span class="mi-note">${c.hint}</span>
    </button>`).join('');
  cmdMenu.hidden = false;
}
cmdMenu.addEventListener('mousedown', (e) => e.preventDefault());
cmdMenu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-i]');
  if (!b) return;
  paperAsk.value = '';
  setAskCmd(cmdShown[Number(b.dataset.i)]);
});

paperAsk.addEventListener('input', () => {
  autosize(paperAsk);
  if (askCmd) return;
  const v = paperAsk.value;
  const typedCmd = v.match(/^\/(\w+)\s/);
  const c = typedCmd && CMDS.find((x) => x.key === typedCmd[1].toLowerCase() || x.alias.includes(typedCmd[1].toLowerCase()));
  if (c) {
    paperAsk.value = v.slice(typedCmd[0].length);
    setAskCmd(c);
    autosize(paperAsk);
    return;
  }
  const partial = v.match(/^\/(\w*)$/);
  if (partial) { cmdActive = 0; showCmdMenu(partial[1]); } else hideCmdMenu();
});
paperAsk.addEventListener('blur', () => setTimeout(hideCmdMenu, 100));
paperAsk.addEventListener('keydown', (e) => {
  if (!cmdMenu.hidden) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      cmdActive = (cmdActive + (e.key === 'ArrowDown' ? 1 : -1) + cmdShown.length) % cmdShown.length;
      return showCmdMenu(paperAsk.value.slice(1));
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      paperAsk.value = '';
      return setAskCmd(cmdShown[cmdActive]);
    }
    if (e.key === 'Escape') { e.preventDefault(); return hideCmdMenu(); }
  }
  // Backspace at the very start removes the command.
  if (askCmd && e.key === 'Backspace' && paperAsk.selectionStart === 0 && paperAsk.selectionEnd === 0) {
    e.preventDefault();
    return setAskCmd(null);
  }
  if (askCmd && e.key === 'Escape') { e.preventDefault(); return setAskCmd(null); }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    const q = paperAsk.value.trim();
    if (!q || !S?.threadWriter) return;
    paperAsk.value = '';
    autosize(paperAsk);
    const page = pdf.viewer.currentPageNumber;
    if (askCmd) {
      const t = newThread({ mode: askCmd.mode, selection: q, page, typed: true });
      setAskCmd(null);
      runExchange(t, null);
    } else {
      runExchange(newThread({ mode: 'paper', selection: null, page }), q);
    }
  }
});

// resizable panel
const resizer = $('resizer');
document.documentElement.style.setProperty('--panel-w', store.get('panelW', 440) + 'px');
resizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  if (panelCollapsed()) return;
  resizer.classList.add('drag');
  panel.classList.add('no-anim');
  const move = (ev) => {
    const w = Math.max(300, Math.min(innerWidth - 360, innerWidth - ev.clientX));
    document.documentElement.style.setProperty('--panel-w', w + 'px');
    store.set('panelW', w);
  };
  const up = () => { resizer.classList.remove('drag'); panel.classList.remove('no-anim'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
  addEventListener('mousemove', move);
  addEventListener('mouseup', up);
});

// keyboard
document.addEventListener('keydown', (e) => {
  if ($('reader').hidden || !S) return;
  // ⌘F searches the whole paper (the browser's own find only sees rendered pages)
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); return openFind(); }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
    e.preventDefault();
    if (findBar.hidden) return openFind();
    return findAgain(e.shiftKey);
  }
  // ⌘+ / ⌘− / ⌘0 zoom the paper instead of the whole page
  if ((e.metaKey || e.ctrlKey) && ['=', '+', '-', '0'].includes(e.key)) {
    e.preventDefault();
    if (e.key === '0') pdf.viewer.currentScaleValue = 'page-width';
    else zoom(e.key === '-' ? 1 / 1.15 : 1.15);
    return;
  }
  const typing = e.target.closest?.('input, textarea, [contenteditable]');
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (!toolbar.hidden && pending) {
    const mode = { h: 'highlight', n: 'note', d: 'define', e: 'explain', r: 'cite', a: 'ask', s: 'search' }[k];
    if (mode) { e.preventDefault(); return act(mode); }
    if (k === 'escape') { hideToolbar(); window.getSelection()?.removeAllRanges(); return; }
  }
  if (k === 'escape') {
    const hp = document.getElementById('hl-pop');
    if (hp && !hp.hidden) { hp.hidden = true; return; }
    toLibrary();
  }
  else if (k === 'i') toggleDark();
  else if (k === '+' || k === '=') zoom(1.15);
  else if (k === '-') zoom(1 / 1.15);
  else if (k === '0') pdf.viewer.currentScaleValue = 'page-width';
  else if (k === '/') { e.preventDefault(); switchTab('companion'); paperAsk.focus(); }
});

// ------------------------------------------------------------ find in paper

const findBar = $('find-bar');
const findInput = $('find-input');
const findCount = $('find-count');

function openFind() {
  const sel = readSelection()?.text;
  if (sel && sel.length <= 120) findInput.value = sel;
  hideToolbar();
  findBar.hidden = false;
  findInput.focus();
  findInput.select();
  if (findInput.value.trim()) runFind('');
}

function closeFind(refocus = true) {
  if (findBar.hidden) return;
  findBar.hidden = true;
  findBar.classList.remove('none');
  findCount.textContent = '';
  pdf?.eventBus.dispatch('findbarclose', { source: findBar });
  if (refocus && findBar.contains(document.activeElement)) document.activeElement.blur();
}

function runFind(type, previous = false) {
  if (!pdf || !S) return;
  const query = findInput.value;
  if (!query.trim()) { findCount.textContent = ''; findBar.classList.remove('none'); pdf.eventBus.dispatch('findbarclose', { source: findBar }); return; }
  pdf.eventBus.dispatch('find', {
    source: findBar, type, query,
    caseSensitive: false, entireWord: false, matchDiacritics: false,
    highlightAll: true, findPrevious: previous,
  });
}
const findAgain = (previous) => runFind('again', previous);

// state: 0 found, 1 not found, 2 wrapped around, 3 still searching
function showFindCount(m, state) {
  if (findBar.hidden || !findInput.value.trim()) return;
  const none = !m?.total && state === 1;
  findBar.classList.toggle('none', none);
  findCount.textContent = m?.total ? `${m.current || '–'} / ${m.total}` : none ? 'No matches' : '…';
}

// pdf.js scrolls the current match to ~50px from the top, where the find bar
// sits; if it lands underneath, scroll a little further.
function keepMatchVisible() {
  setTimeout(() => {
    const m = !findBar.hidden && viewerEl.querySelector('.textLayer .highlight.selected');
    if (!m) return;
    const r = m.getBoundingClientRect();
    for (const b of [findBar.getBoundingClientRect(), $('pill').getBoundingClientRect()]) {
      if (r.bottom > b.top - 4 && r.top < b.bottom + 4 && r.right > b.left - 4 && r.left < b.right + 4) { container.scrollTop -= b.bottom - r.top + 24; return; }
    }
  }, 60);
}

findInput.addEventListener('input', () => runFind(''));
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); findAgain(e.shiftKey); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
});
$('find-prev').addEventListener('click', () => findAgain(true));
$('find-next').addEventListener('click', () => findAgain(false));
$('find-close').addEventListener('click', () => closeFind());
$('find-open').addEventListener('click', openFind);
document.addEventListener('keydown', (e) => {
  // Esc closes the find bar before it can leave the paper
  if (e.key === 'Escape' && !findBar.hidden && !$('reader').hidden && toolbar.hidden) { e.preventDefault(); e.stopImmediatePropagation(); closeFind(); }
}, true);

// ------------------------------------------------------------ model picker

const picker = {
  model: store.get('model', 'sonnet'),
  effort: store.get('effort', 'medium'),
  web: store.get('web', false),
};
const GLOBE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.3"/><ellipse cx="8" cy="8" rx="2.7" ry="6.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M1.9 8h12.2M2.8 5h10.4M2.8 11h10.4" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>';
// Web search only applies to questions; Define/Explain/Reference stay offline.
const webFor = (mode) => picker.web && (mode === 'ask' || mode === 'paper');
const menu = $('model-menu');
let effortOpen = false;

function renderPicker() {
  $('model-name').textContent = modelName(picker.model);
  $('model-effort').textContent = EFFORTS.find((e) => e.id === picker.effort)?.name || '';
  $('model-web').innerHTML = GLOBE.replace(/width="14" height="14"/, 'width="16" height="16"');
  const wt = $('web-toggle');
  wt.classList.toggle('active', picker.web);
  wt.setAttribute('aria-pressed', picker.web);
  wt.title = `Web search ${picker.web ? 'on' : 'off'}: used for questions (Ask, and this box). Define, Explain and Reference stay offline.`;
  $('model-btn').title = `${modelName(picker.model)} · ${EFFORTS.find((e) => e.id === picker.effort)?.name || ''} effort · web search ${picker.web ? 'on' : 'off'}`;
  const check = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const chev = `<svg class="chev${effortOpen ? ' open' : ''}" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  menu.innerHTML =
    MODELS.map((m, i) => `
      <button type="button" class="mi" data-model="${m.id}">
        <span class="mi-name">${m.name}</span><span class="mi-note">${m.note}</span>
        <span class="mi-end">${m.id === picker.model ? `<span class="ok">${check}</span>` : `<span class="key">${i + 1}</span>`}</span>
      </button>`).join('') +
    `<div class="msep"></div>
     <button type="button" class="mi" data-effort-toggle>
       <span class="mi-name">Effort</span>
       <span class="mi-end"><span class="mi-val">${EFFORTS.find((e) => e.id === picker.effort)?.name}</span>${chev}</span>
     </button>
     ${effortOpen ? `<div class="sub">${EFFORTS.map((e) => `
       <button type="button" class="mi small" data-effort="${e.id}">
         <span class="mi-name">${e.name}</span><span class="mi-end">${e.id === picker.effort ? `<span class="ok">${check}</span>` : ''}</span>
       </button>`).join('')}</div>` : ''}
     <div class="msep"></div>
     <button type="button" class="mi" data-web-toggle role="switch" aria-checked="${picker.web}">
       <span class="mi-ico${picker.web ? ' on' : ''}">${GLOBE}</span>
       <span class="mi-name">Web search</span>
       <span class="mi-end"><span class="switch${picker.web ? ' on' : ''}"></span></span>
     </button>
     <div class="mfoot">Web search is used for questions (Ask, and the box above). Define, Explain and Reference stay offline.</div>`;
}

function syncPicker() {
  picker.model = store.get('model', 'sonnet');
  picker.effort = store.get('effort', 'medium');
  renderPicker();
}
function setModel(id) { picker.model = id; store.set('model', id); renderPicker(); }
function setEffort(id) { picker.effort = id; store.set('effort', id); renderPicker(); }
function setWeb(on) { picker.web = on; store.set('web', on); renderPicker(); }
function openMenu() { effortOpen = false; renderPicker(); menu.hidden = false; }
function closeMenu() { menu.hidden = true; }

$('web-toggle').addEventListener('click', (e) => { e.stopPropagation(); setWeb(!picker.web); });
$('model-btn').addEventListener('click', (e) => { e.stopPropagation(); menu.hidden ? openMenu() : closeMenu(); });
menu.addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.model) { setModel(b.dataset.model); closeMenu(); }
  else if (b.dataset.effort) { setEffort(b.dataset.effort); closeMenu(); }
  else if ('effortToggle' in b.dataset) { effortOpen = !effortOpen; renderPicker(); }
  else if ('webToggle' in b.dataset) setWeb(!picker.web);
});
document.addEventListener('click', () => { if (!menu.hidden) closeMenu(); });
document.addEventListener('keydown', (e) => {
  if (menu.hidden) return;
  if (e.key === 'Escape') { e.stopImmediatePropagation(); closeMenu(); }
  const n = Number(e.key);
  if (n >= 1 && n <= MODELS.length) { e.preventDefault(); e.stopImmediatePropagation(); setModel(MODELS[n - 1].id); closeMenu(); }
}, true);
renderPicker();

// ------------------------------------------------------------ citations: jump, flash, back

const backPill = $('back-pill');
let spot = null, backTimer = null;

// Remember the reading position (page + offset within it, so zoom doesn't matter).
function rememberSpot() {
  if (!S) return;
  const n = pdf.viewer.currentPageNumber;
  const pageEl = viewerEl.querySelector(`.page[data-page-number="${n}"]`);
  if (!pageEl) return;
  const pb = pageEl.getBoundingClientRect(), cb = container.getBoundingClientRect();
  spot = { n, frac: (cb.top - pb.top) / pb.height };
  backPill.querySelector('span').textContent = n;
  backPill.hidden = false;
  clearTimeout(backTimer);
  backTimer = setTimeout(() => (backPill.hidden = true), 30000);
}
backPill.addEventListener('click', () => {
  backPill.hidden = true;
  if (!spot) return;
  const pageEl = viewerEl.querySelector(`.page[data-page-number="${spot.n}"]`);
  if (!pageEl) return;
  const pb = pageEl.getBoundingClientRect(), cb = container.getBoundingClientRect();
  container.scrollTop += pb.top - cb.top + spot.frac * pb.height;
  spot = null;
});

// Flash an entry like a highlighter pass: one tight rect per line, with each
// line extended down to meet the next so the block reads as one piece.
function flashEntry(entry) {
  const rects = entry.lines.map(lineRect).filter(Boolean).map((r) => ({ ...r, x: r.x - 0.002, w: r.w + 0.004 }));
  for (let i = 0; i < rects.length - 1; i++) {
    const r = rects[i], next = rects[i + 1];
    const gap = next.y - (r.y + r.h);
    if (next.page === r.page && gap > 0 && gap < r.h) r.h = next.y - r.y;
  }
  if (rects.length) hlFlash(rects);
}

// Scroll so a rect sits about a third of the way down the view.
function scrollToRect(r) {
  const pageEl = viewerEl.querySelector(`.page[data-page-number="${r.page}"]`);
  if (!pageEl) return;
  const pb = pageEl.getBoundingClientRect(), cb = container.getBoundingClientRect();
  container.scrollTop += pb.top - cb.top + r.y * pb.height - container.clientHeight * 0.3;
}

function jumpToEntry(entry) {
  const first = lineRect(entry.lines[0]);
  if (!first) return;
  rememberSpot();
  scrollToRect(first);
  flashEntry(entry);
}

// After following a PDF link: find the reference entry at the destination and flash it.
async function flashDestination(dest) {
  if (!S) return;
  const explicit = typeof dest === 'string' ? await S.doc.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return;
  const ref = explicit[0];
  const pageNum = ref && typeof ref === 'object' ? (await S.doc.getPageIndex(ref)) + 1 : Number.isInteger(ref) ? ref + 1 : null;
  if (!pageNum) return;
  const vp = (await S.doc.getPage(pageNum)).getViewport({ scale: 1 });
  const mode = explicit[1]?.name;
  let x = null, y = null;
  if (mode === 'XYZ') { x = explicit[2]; y = explicit[3]; }
  else if (mode === 'FitH' || mode === 'FitBH') y = explicit[2];
  else if (mode === 'FitR') { x = explicit[2]; y = explicit[5]; }
  const [vx, vy] = vp.convertToViewportPoint(x ?? 0, y ?? vp.viewBox[3]);
  const fx = x == null ? null : vx / vp.width;
  const fy = y == null ? 0 : vy / vp.height;
  const refs = await references();
  let best = null, bestD = Infinity;
  for (const e of refs.entries) {
    const r = lineRect(e.lines[0]);
    if (!r || r.page !== pageNum) continue;
    if (fx != null && (fx < r.x - 0.06 || fx > r.x + r.w)) continue;
    const d = r.y - fy;
    if (d > -0.02 && d < bestD) { best = e; bestD = d; }
  }
  if (best && bestD < 0.06) {
    scrollToRect(lineRect(best.lines[0]));
    flashEntry(best);
  }
  else hlFlash([{ page: pageNum, x: fx != null ? Math.max(0, fx - 0.01) : 0.08, y: Math.max(0, fy - 0.005), w: 0.42, h: 0.035 }]);
}

// Find in-text citations on a page — "(Lecheler and de Vreese 2012)", "Hardt et al. (2016)",
// "[12]" — match them to the reference list, and make them clickable.
const YEAR = /\b(1[89]\d{2}|20\d{2})[a-z]?\b/;

// One citation can be split into separate text pieces ("Davis et al.," + "2016");
// join pieces on the same line so it underlines and clicks as one link.
function joinLineRects(rects) {
  const out = [];
  for (const r of [...rects].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs(last.y + last.h / 2 - (r.y + r.h / 2)) < Math.max(last.h, r.h) * 0.6;
    if (sameLine && r.x - (last.x + last.w) < 0.06) {
      const x2 = Math.max(last.x + last.w, r.x + r.w), y2 = Math.max(last.y + last.h, r.y + r.h);
      last.x = Math.min(last.x, r.x); last.y = Math.min(last.y, r.y);
      last.w = x2 - last.x; last.h = y2 - last.y;
    } else out.push({ ...r });
  }
  return out;
}
async function detectCitations(n) {
  if (!S) return;
  const paperId = S.paper.id;
  const refs = await references();
  if (!refs.entries.length || S?.paper.id !== paperId) return;
  const pageEl = viewerEl.querySelector(`.page[data-page-number="${n}"]`);
  const tl = pageEl?.querySelector('.textLayer');
  if (!tl) return;
  const nodes = [];
  let text = '';
  const walker = document.createTreeWalker(tl, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 3) { nodes.push({ node, start: text.length }); text += node.data; }
    else if (node.tagName === 'BR') text += ' ';
  }
  const at = (off) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i].start <= off) return { node: nodes[i].node, off: Math.min(off - nodes[i].start, nodes[i].node.length) };
    }
    return null;
  };
  const found = [];
  for (const m of text.matchAll(/\(([^()]{4,300})\)/g)) {
    if (!YEAR.test(m[1])) continue;
    let off = m.index + 1;
    for (const chunk of m[1].split(';')) {
      if (YEAR.test(chunk)) found.push({ a: off + (chunk.length - chunk.trimStart().length), b: off + chunk.trimEnd().length, q: chunk.trim() });
      off += chunk.length + 1;
    }
  }
  for (const m of text.matchAll(/([A-Z][\p{L}'’\-]+(?:\s+(?:et\s+al\.?|(?:and|&)\s+(?:[a-z]{1,3}\s+)?[A-Z][\p{L}'’\-]+))?)\s*\((\d{4}[a-z]?)\)/gu)) {
    found.push({ a: m.index, b: m.index + m[0].length, q: `${m[1]} ${m[2]}` });
  }
  if (refs.style === 'numbered') {
    // Each number in "[2, 5, 8]" (or each end of "[3–5]") is its own link.
    for (const m of text.matchAll(/\[\s*(\d{1,3}(?:\s*[,–—-]\s*\d{1,3})*)\s*\]/g)) {
      const inner = m.index + m[0].indexOf(m[1]);
      for (const n of m[1].matchAll(/\d{1,3}/g)) {
        const a = inner + n.index;
        found.push({ a, b: a + n[0].length, q: `[${n[0]}]` });
      }
    }
  }
  const links = [];
  for (const f of found) {
    const entry = matchEntries(f.q, refs).entries[0];
    if (!entry) continue;
    const s0 = at(f.a), s1 = at(f.b);
    if (!s0 || !s1) continue;
    const range = document.createRange();
    try { range.setStart(s0.node, s0.off); range.setEnd(s1.node, s1.off); } catch { continue; }
    const rects = joinLineRects(hlRectsFromRange(range).filter((r) => r.page === n));
    if (!rects.length) continue;
    // Skip text inside the reference list itself.
    const own = entry.lines.map(lineRect).filter((r) => r && r.page === n);
    const c = rects[0];
    if (own.some((r) => c.x + c.w / 2 >= r.x && c.x + c.w / 2 <= r.x + r.w && c.y + c.h / 2 >= r.y && c.y + c.h / 2 <= r.y + r.h)) continue;
    links.push({ rects, entry });
  }
  if (S?.paper.id === paperId) hlSetCites(n, links);
}

// Click a detected citation to jump to its entry. A short delay lets a
// double-click (to select the citation instead) cancel the jump.
let citeTimer = null;
container.addEventListener('click', (e) => {
  if (e.target.closest('.annotationLayer a, .hl-marker, .zn-marker')) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const link = hlCiteAt(e);
  if (!link) return;
  e.stopPropagation();
  clearTimeout(citeTimer);
  if (e.detail > 1) return;
  citeTimer = setTimeout(() => jumpToEntry(link.entry), 220);
}, true);
container.addEventListener('dblclick', () => clearTimeout(citeTimer), true);
let hoverRaf = 0;
container.addEventListener('mousemove', (e) => {
  if (hoverRaf) return;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    const link = hlCiteAt(e);
    container.classList.toggle('cite-hover', !!link);
    container.title = link ? link.entry.text.slice(0, 220) : '';
  });
});

// ------------------------------------------------------------ card menu (right-click)

const cardMenu = document.createElement('div');
cardMenu.className = 'menu card-menu';
cardMenu.hidden = true;
document.body.append(cardMenu);

function openCardMenu(t, el, x, y) {
  cardMenu.innerHTML = `
    <button type="button" class="mi" data-act="copy"><span class="mi-name">Copy</span></button>
    ${t.mode === 'cite' ? '<button type="button" class="mi" data-act="find"><span class="mi-name">Show in reference list</span></button>' : ''}
    <div class="msep"></div>
    <button type="button" class="mi danger" data-act="delete"><span class="mi-name">Delete</span></button>`;
  cardMenu.hidden = false;
  const w = cardMenu.offsetWidth, h = cardMenu.offsetHeight;
  cardMenu.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
  cardMenu.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + 'px';
  cardMenu.onclick = (e) => {
    const a = e.target.closest('[data-act]')?.dataset.act;
    cardMenu.hidden = true;
    if (a === 'copy') navigator.clipboard.writeText(threadMarkdown(t, 0)).then(() => toast('Copied'));
    if (a === 'find') {
      references().then((refs) => {
        const m = matchEntries(t.selection, refs);
        if (m.entries[0]) jumpToEntry(m.entries[0]);
        else toast("Couldn't find it in the reference list");
      });
    }
    if (a === 'delete') deleteThread(t, el);
  };
}
addEventListener('mousedown', (e) => { if (!cardMenu.hidden && !cardMenu.contains(e.target)) cardMenu.hidden = true; });
addEventListener('keydown', (e) => { if (e.key === 'Escape') cardMenu.hidden = true; });
addEventListener('scroll', () => (cardMenu.hidden = true), true);

function deleteThread(t, el) {
  if (!S) return;
  t.ctrl?.abort();
  const idx = S.threads.indexOf(t);
  const next = el.nextSibling;
  S.threads = S.threads.filter((x) => x !== t);
  el.remove();
  renderThreadsBar();
  persistThreads();
  const box = $('toast');
  box.innerHTML = `Deleted <button class="toast-undo">Undo</button>`;
  box.hidden = false;
  const timer = setTimeout(() => (box.hidden = true), 5000);
  const state = S;
  box.querySelector('.toast-undo').onclick = () => {
    clearTimeout(timer);
    box.hidden = true;
    if (S !== state) return;
    state.threads.splice(Math.max(0, idx), 0, t);
    threadsEl.insertBefore(el, next && next.parentNode === threadsEl ? next : null);
    renderThreadsBar();
    persistThreads();
  };
}
