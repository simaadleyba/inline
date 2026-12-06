// Free-standing notes about a paper (the Notes tab). Notes on a specific
// passage live with highlights; these are for everything else. Both end up in
// the paper's markdown notes file.
import { api, esc, autosize, toast } from './util.js';
import { loadPaperList, trackPaperList } from './paper-list.js';

const $ = (id) => document.getElementById(id);
let ctx = null;      // { currentPage(), goToPage(n) }
let paperId = null;
let list = [];
let session = null;

export function memoInit(opts) {
  ctx = opts;
  const form = $('memo-new');
  const ta = form.querySelector('textarea');
  ta.addEventListener('input', () => autosize(ta));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); add(ta); }
    if (e.key === 'Escape') ta.blur();
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); add(ta); });

  const el = $('memo-list');
  el.addEventListener('input', (e) => {
    if (!e.target.matches('.memo-text')) return;
    autosize(e.target);
    const n = list.find((x) => x.id === e.target.closest('.memo').dataset.id);
    if (!session?.writer || !n || n.text === e.target.value) return;
    n.text = e.target.value;
    n.updatedAt = Date.now();
    save();
  });
  el.addEventListener('keydown', (e) => {
    if (e.target.matches('.memo-text') && e.key === 'Escape') e.target.blur();
  });
  el.addEventListener('focusout', (e) => {
    // A note emptied out and left behind is removed.
    if (!session?.writer || !e.target.matches('.memo-text') || e.target.value.trim()) return;
    const id = e.target.closest('.memo').dataset.id;
    if (!list.some((x) => x.id === id)) return;
    list = list.filter((x) => x.id !== id);
    save();
    render();
  });
  el.addEventListener('click', (e) => {
    const card = e.target.closest('.memo');
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!card || !act) return;
    const n = list.find((x) => x.id === card.dataset.id);
    if (!n) return;
    if (act === 'page' && n.page) ctx.goToPage(n.page);
    if (act === 'remove') remove(n.id);
  });
  $('open-notes-file').addEventListener('click', async () => {
    if (!paperId) return;
    try {
      const r = await api(`/api/papers/${paperId}/opennotes`, { method: 'POST' });
      toast('Opened ' + r.path.split('/').pop());
    } catch (e) { toast(e.userMessage || "Couldn't open the notes file", 4200); }
  });
}

export async function memoLoad(id) {
  paperId = id;
  const current = session = { writer: null, loading: true };
  const url = `/api/papers/${id}/memos`;
  render();
  const loaded = await loadPaperList(url);
  if (session !== current) return;
  current.loading = false;
  if (loaded) {
    list = loaded;
    current.writer = trackPaperList(url, 'notes', () => JSON.stringify(list));
  }
  render();
  refreshNotion();
}

export function memoUnload() {
  session?.writer?.flush(true);
  session = null;
  paperId = null;
  list = [];
  render();
}

export function memoShown() {
  refreshNotion();
  $('memo-list').querySelectorAll('.memo-text').forEach(autosize);
  autosize($('memo-new').querySelector('textarea'));
}

function add(ta) {
  const text = ta.value.trim();
  if (!text || !session?.writer) return;
  list.unshift({ id: Math.random().toString(36).slice(2, 10), text, page: ctx.currentPage() || null, createdAt: Date.now(), updatedAt: Date.now() });
  ta.value = '';
  autosize(ta);
  save();
  render();
  $('memo-list').querySelector('.memo')?.classList.add('fresh');
}

function remove(id) {
  if (!session?.writer) return;
  const current = session;
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [n] = list.splice(idx, 1);
  save();
  render();
  const t = $('toast');
  t.innerHTML = `Note deleted <button class="toast-undo">Undo</button>`;
  t.hidden = false;
  const timer = setTimeout(() => (t.hidden = true), 5000);
  t.querySelector('.toast-undo').onclick = () => {
    clearTimeout(timer);
    t.hidden = true;
    if (session !== current) return;
    list.splice(idx, 0, n);
    save();
    render();
  };
}

function render() {
  const el = $('memo-list');
  if (!el) return;
  $('memo-new').querySelectorAll('textarea, button').forEach((input) => { input.disabled = !session?.writer; });
  if (session && !session.writer) {
    el.innerHTML = session.loading
      ? '<div class="empty-hint"><p>Loading notes…</p></div>'
      : '<div class="empty-hint"><p>Couldn’t load notes.</p><p class="muted">Reopen the paper to try again.</p></div>';
    return;
  }
  if (!list.length) {
    el.innerHTML = `<div class="empty-hint"><p>No notes yet.</p><p class="muted">Write anything about this paper above. To note a specific passage, select it and press <kbd>N</kbd>.</p></div>`;
    return;
  }
  const fmt = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  el.innerHTML = list.map((n) => `
    <div class="memo" data-id="${esc(n.id)}">
      <div class="th-head">
        ${n.page ? `<button class="th-page" data-act="page" title="Go to this page">p. ${esc(n.page)}</button>` : ''}
        <span class="hlc-date">${fmt(n.createdAt)}</span>
        <div class="th-actions"><button data-act="remove" title="Delete note">✕</button></div>
      </div>
      <textarea class="memo-text" rows="1">${esc(n.text)}</textarea>
    </div>`).join('');
  memoShown();
}

function save() { session?.writer?.schedule(400); }
addEventListener('pagehide', () => session?.writer?.flush(true));

// ------------------------------------------------------------ Notion status

const NOTION_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="2.5" y="2" width="11" height="12" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 11V5.2l5 5.8V5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
let notionSyncing = false;

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

async function refreshNotion() {
  const row = $('notion-row');
  if (!row || !paperId) return;
  const id = paperId;
  const current = session;
  let st;
  try { st = await api(`/api/papers/${id}/notion`); } catch { return; }
  if (session !== current) return;
  row.hidden = !st.configured;
  if (!st.configured) return;
  const syncing = notionSyncing || st.syncing;
  let text;
  if (syncing) text = '<span class="ns-dot"></span>Syncing to Notion…';
  else if (st.pending) text = 'Saved locally, pending sync' + (st.error ? ` <span class="ns-err">· ${esc(st.error)}</span>` : '');
  else if (st.error) text = `<span class="ns-err">Notion: ${esc(st.error)}</span>`;
  else if (st.syncedAt) text = `Synced to Notion · ${ago(st.syncedAt)}`;
  else if (!st.hasNotes) text = 'Syncs to Notion once you add a note or highlight';
  else text = 'Not synced to Notion yet';
  row.innerHTML = `<span class="ns-ico">${NOTION_ICON}</span><span class="ns-text">${text}</span>
    ${st.url ? `<a class="link-btn" href="${esc(st.url.replace('https://www.notion.so', 'https://app.notion.com'))}" target="_blank" rel="noopener">Open ↗</a>` : ''}
    ${(st.hasNotes || st.pending) && !syncing ? '<button type="button" class="link-btn" id="notion-sync">Sync now</button>' : ''}`;
  $('notion-sync')?.addEventListener('click', async () => {
    notionSyncing = true;
    refreshNotion();
    try { await api(`/api/papers/${id}/notion`, { method: 'POST' }); } catch {}
    notionSyncing = false;
    refreshNotion();
  });
}

// Keep the status fresh while the Notes tab is open (syncs run ~8s after edits).
setInterval(() => { if (paperId && !$('tab-notes')?.hidden) refreshNotion(); }, 5000);
