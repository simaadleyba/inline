// Document tabs. A tab is just a paper id: switching tabs navigates to
// #/read/<id>, which runs the reader's usual close -> open path (it saves the
// page, conversations, highlights and notes). There is only ever one viewer.
// The list lives in `inline:tabs` as { list: [{ id, title, tip }], active }.
import { lastNode } from './library.js';

const KEY = 'inline:tabs';
const $ = (id) => document.getElementById(id);
const ID = /^[\w-]+$/;

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    if (v && Array.isArray(v.list)) {
      const list = v.list
        .filter((t) => t && typeof t.id === 'string' && ID.test(t.id))
        .map((t) => ({ id: t.id, title: String(t.title || 'Untitled'), tip: String(t.tip || '') }));
      return { list, active: list.some((t) => t.id === v.active) ? v.active : null };
    }
  } catch {}
  return { list: [], active: null };
}

let state = load();
let view = 'library';        // which screen is showing: 'library' | 'reader'
let editing = null;          // the tab title being renamed
let renameHandler = null;    // (id, title) => void, set by the reader

const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} };
const toLibrary = () => { location.hash = '#/lib/' + encodeURIComponent(lastNode()); };
const toPaper = (id) => { location.hash = '#/read/' + id; };

export function tabsInit() {
  $('btn-library').addEventListener('click', toLibrary);
  $('tab-add').addEventListener('click', toLibrary);
  render();
}

export function tabsSetRenameHandler(fn) { renameHandler = fn; }

// Which screen is showing. For the reader, `id` is the open paper.
export function tabsShow(which, id = null) {
  view = which;
  if (which === 'reader' && id) state.active = id;
  if (which === 'library') state.active = null;
  save();
  render();
}

// A paper finished loading in the reader: add its tab, or refresh the existing one.
export function tabsOpened(paper) {
  const tip = [paper.authors, paper.venue].filter(Boolean).join(' · ');
  const t = state.list.find((x) => x.id === paper.id);
  if (t) { t.title = paper.title; t.tip = tip; }
  else state.list.push({ id: paper.id, title: paper.title, tip });
  state.active = paper.id;
  view = 'reader';
  save();
  render();
}

export function tabsSetTitle(id, title) {
  const t = state.list.find((x) => x.id === id);
  if (!t) return;
  t.title = title;
  save();
  render();
}

// Drop a tab without navigating (its paper is gone).
export function tabsDrop(id) {
  const i = state.list.findIndex((x) => x.id === id);
  if (i < 0) return;
  state.list.splice(i, 1);
  if (state.active === id) state.active = null;
  save();
  render();
}

function closeTab(id) {
  const i = state.list.findIndex((x) => x.id === id);
  if (i < 0) return;
  const wasOpen = view === 'reader' && state.active === id;
  state.list.splice(i, 1);
  if (state.active === id) state.active = null;
  save();
  render();
  if (!wasOpen) return;
  const next = state.list[i] || state.list[i - 1];
  if (next) toPaper(next.id); else toLibrary();
}

function startRename(el, id) {
  if (editing) return;
  editing = { el, id, cancelled: false };
  el.contentEditable = 'plaintext-only';
  el.focus();
  const r = document.createRange();
  r.selectNodeContents(el);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
  const done = () => {
    el.removeEventListener('blur', done);
    el.removeEventListener('keydown', key);
    const { cancelled } = editing;
    editing = null;
    const text = el.textContent.trim();
    const cur = state.list.find((x) => x.id === id);
    if (!cancelled && text && cur && text !== cur.title) {
      cur.title = text;
      save();
      renameHandler?.(id, text);
    }
    getSelection().removeAllRanges();
    render();
  };
  const key = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); editing.cancelled = true; el.blur(); }
  };
  el.addEventListener('blur', done);
  el.addEventListener('keydown', key);
}

const X = '<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function render() {
  const bar = $('tabs');
  if (!bar || editing) return;
  $('btn-library').classList.toggle('active', view === 'library');
  bar.replaceChildren(...state.list.map((t) => {
    const active = view === 'reader' && state.active === t.id;
    const el = document.createElement('div');
    el.className = 'doc-tab' + (active ? ' active' : '');
    el.dataset.id = t.id;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', active);
    el.title = t.tip || t.title;
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = t.title;
    if (active) { title.id = 'doc-title'; title.title = (t.tip ? t.tip + ' · ' : '') + 'Double-click to rename'; }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.title = 'Close tab';
    close.setAttribute('aria-label', 'Close ' + t.title);
    close.innerHTML = X;
    el.append(title, close);
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) return closeTab(t.id);
      if (!active) toPaper(t.id);
    });
    el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.id); } });
    if (active) title.addEventListener('dblclick', () => startRename(title, t.id));
    return el;
  }));
  bar.querySelector('.doc-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
