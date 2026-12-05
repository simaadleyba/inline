// First-run setup and Settings. Both use the same panels: onboarding walks
// through them in order (Welcome → AI → Library → Notion → Done); Settings
// shows them as sections you can open in any order.
import { esc } from './util.js';
import { isNativeApp, pickFolder, openInBrowser, copyBrowserLink } from './native.js';
import { getTheme, setTheme, toggleTheme } from './theme.js';
import { MODELS, EFFORTS } from './models.js';
import { tabsCloseSettings } from './tabs.js';
import { quitInline } from './library.js';
import { checkUpdate } from './updates.js';

let S = null;            // last GET /api/settings
let root = null;         // overlay element (first-run onboarding)
let page = null;         // the Settings page (a tab), #settings-page
let mode = null;         // 'onboard' | 'settings'
let stepIdx = 0;
let section = 'ai';
let ctx = null;          // the active panel's context
let dirty = false;       // something changed in Settings: refresh the library on close
let onChange = () => {};
let lastFocus = null;

// ------------------------------------------------------------ helpers

class ApiError extends Error {}

async function call(url, method = 'GET', body) {
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw Object.assign(new ApiError("Couldn't reach Inline. Is it still running?"), { code: 'offline' });
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = data.code || data.error;
    throw Object.assign(new ApiError(data.message || code || `Request failed (${r.status})`), { code, field: data.field, status: r.status });
  }
  return data;
}

const tildify = (p) => String(p || '').replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
const plural = (n, w) => `${Number(n).toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const PLAN = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
const planName = (s) => (s ? `Claude ${PLAN[String(s).toLowerCase()] || s} plan` : '');
const inlineUrl = () => S?.url || location.origin;

const ICON = {
  check: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.4l3 3 6-6.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 4.5v4.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.4" r="1" fill="currentColor"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2h8.8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  close: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

const copyBlock = (text, label = 'Copy') =>
  `<div class="ob-code"><code>${esc(text)}</code><button type="button" class="ob-copy" data-copy="${esc(text)}" data-label="${esc(label)}">${esc(label)}</button></div>`;

const errBox = (msg) => `<div class="ob-err" role="alert"${msg ? '' : ' hidden'}>${esc(msg || '')}</div>`;

function showErr(el, msg) {
  const box = el.querySelector('.ob-err');
  if (!box) return;
  box.textContent = msg || '';
  box.hidden = !msg;
}

function busy(btn, label) {
  if (!btn) return () => {};
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('busy');
  if (label) btn.textContent = label;
  return () => { btn.disabled = false; btn.classList.remove('busy'); btn.innerHTML = old; };
}

function focusFirst(el) {
  const f = el.querySelector('[autofocus]') || el.querySelector('input:not([type=radio]), textarea, .ob-btn.primary');
  f?.focus({ preventScroll: true });
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

// Folder chooser with the usual outcomes handled. Returns a path or null.
async function choose(el, purpose, current) {
  showErr(el, '');
  try {
    const r = await pickFolder(purpose, current);
    if (r.busy) { showErr(el, 'A folder window is already open. It may be behind this window.'); return null; }
    return r.cancelled ? null : r.path;
  } catch (e) {
    showErr(el, e.message);
    return null;
  }
}

async function refreshSettings() {
  try { S = await call('/api/settings'); } catch {}
  return S;
}

// ------------------------------------------------------------ shell

function ensureRoot() {
  if (root) return root;
  root = document.createElement('div');
  root.id = 'ob';
  root.className = 'ob';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.innerHTML = '<div class="ob-card"><div class="ob-top"></div><div class="ob-body"></div><div class="ob-foot"></div></div>';
  document.body.append(root);

  root.addEventListener('click', onShellClick);
  // Keys typed in the overlay stay in the overlay (the reader has single-key shortcuts).
  root.addEventListener('keydown', (e) => e.stopPropagation());
  addEventListener('keydown', (e) => {
    if (root.hidden || root.contains(e.target)) return;
    e.stopImmediatePropagation();
  }, true);
  return root;
}

// Clicks inside the onboarding overlay or the Settings page (copy buttons, shell actions).
async function onShellClick(e) {
    const c = e.target.closest('[data-copy]');
    if (c) {
      const ok = (c.dataset.link && isNativeApp() && await copyBrowserLink().catch(() => false)) || await copy(c.dataset.copy);
      if (ok) {
        c.textContent = 'Copied';
        c.classList.add('done');
        setTimeout(() => { c.textContent = c.dataset.label || 'Copy'; c.classList.remove('done'); }, 1500);
      } else {
        const code = c.parentElement.querySelector('code');
        const range = document.createRange();
        range.selectNodeContents(code);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        c.textContent = 'Press ⌘C';
      }
      return;
    }
    if (e.target.closest('[data-act="open-browser"]')) return openInBrowser(inlineUrl());
    const s = e.target.closest('[data-shell]');
    if (s) return shellAction(s.dataset.shell, s.dataset.arg);
}

const part = (cls) => (mode === 'settings' ? page : root).querySelector('.' + cls);

function shellAction(act, arg) {
  if (act === 'close') return closeSettings();
  if (act === 'tab') return showSection(arg);
  if (act === 'cancel') return renderSection();
  if (act === 'skip') return goStep(stepIdx + 1);
  if (act === 'back') {
    if (ctx?.onBack?.()) return;
    return goStep(stepIdx - 1);
  }
}

function open(kind) {
  ensureRoot();
  if (root.hidden) lastFocus = document.activeElement;
  mode = kind;
  root.classList.toggle('onboard', kind === 'onboard');
  root.classList.toggle('settings', kind === 'settings');
  root.setAttribute('aria-label', kind === 'onboard' ? 'Set up Inline' : 'Settings');
  root.hidden = false;
  document.body.classList.add('ob-open');
}

function hide() {
  root.hidden = true;
  document.body.classList.remove('ob-open');
  ctx = null;
  lastFocus?.focus?.({ preventScroll: true });
}

// Render a panel into the body with a fresh context.
function mount(panel, extra = {}) {
  const body = part('ob-body');
  body.onclick = null;
  body.onsubmit = null;
  body.onchange = null;
  body.scrollTop = 0;
  ctx = { mode, ...extra };
  panel(body, ctx);
}

// ------------------------------------------------------------ onboarding

const STEPS = [
  { id: 'welcome', panel: welcomePanel },
  { id: 'ai', panel: aiPanel, back: true, skip: 'Skip for now' },
  { id: 'library', panel: libraryPanel, back: true },
  { id: 'notion', panel: notionPanel, back: true },
  { id: 'done', panel: donePanel },
];

function startOnboarding() {
  open('onboard');
  goStep(0);
}

function goStep(i) {
  stepIdx = Math.max(0, Math.min(STEPS.length - 1, i));
  const step = STEPS[stepIdx];
  part('ob-top').innerHTML = `<div class="ob-dots" aria-label="Step ${stepIdx + 1} of ${STEPS.length}">${STEPS.map((s, j) =>
    `<span class="${j === stepIdx ? 'on' : j < stepIdx ? 'past' : ''}"></span>`).join('')}</div>`;
  const foot = part('ob-foot');
  foot.innerHTML = `${step.back ? '<button type="button" class="ob-link quiet" data-shell="back">Back</button>' : '<span></span>'}
    ${step.skip ? `<button type="button" class="ob-link quiet" data-shell="skip">${step.skip}</button>` : ''}`;
  foot.hidden = !step.back && !step.skip;
  mount(step.panel, { next: () => goStep(stepIdx + 1), done: () => goStep(stepIdx + 1) });
}

function finishOnboarding() {
  hide();
  mode = null;
  onChange();
}

// ------------------------------------------------------------ settings

const SECTIONS = [
  ['ai', 'AI', 'Choose how Inline connects to Claude and set your default model and reasoning effort.'],
  ['library', 'Library', 'Where your papers and notes live, and whether Inline reads your Zotero library.'],
  ['notion', 'Notion', 'Keep a Notion page for each paper with your highlights and notes.'],
  ['about', 'About you', 'Claude uses this to pitch explanations at your level.'],
  ['browser', 'Open in your browser', 'Inline also runs in any browser, with the same library and notes.'],
  ['appearance', 'Appearance', 'Customize the interface theme and the default paper colour.'],
];
const NAV_ICON = {
  ai: '<path d="M8 1.8l1.2 3 3 1.2-3 1.2L8 10.2 6.8 7.2l-3-1.2 3-1.2z"/><path d="M12.2 10l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/>',
  library: '<path d="M3 3.5h2.6v9H3zM7 3.5h2.6v9H7z"/><path d="M11.2 4l2.4-.6 1.6 8.8-2.4.6z"/>',
  notion: '<rect x="2.5" y="2" width="11" height="12" rx="1.6"/><path d="M5.5 11V5.2l5 5.8V5"/>',
  about: '<circle cx="8" cy="5.5" r="2.6"/><path d="M3 13.5c.6-2.6 2.6-3.8 5-3.8s4.4 1.2 5 3.8"/>',
  browser: '<circle cx="8" cy="8" r="5.8"/><ellipse cx="8" cy="8" rx="2.5" ry="5.8"/><path d="M2.2 8h11.6"/>',
  appearance: '<circle cx="8" cy="8" r="5.8"/><path d="M8 2.2v11.6" /><path d="M8 2.2a5.8 5.8 0 0 1 0 11.6z" fill="currentColor" opacity="0.4"/>',
};
const pstore = {
  get(k, d) { try { const v = localStorage.getItem('inline:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('inline:' + k, JSON.stringify(v)); } catch {} },
};

// Entry point for everything that wants Settings (button, Mac menu, event): go to the route.
export function openSettings(sec = 'ai', opts = {}) {
  if (mode === 'onboard' && root && !root.hidden) {
    // Already setting up: jump to the AI step instead.
    if (sec === 'ai') goStep(1);
    return;
  }
  const s = SECTIONS.some(([k]) => k === sec) ? sec : 'ai';
  const target = '#/settings/' + s;
  if (location.hash === target || (mode === 'settings' && !page.hidden && location.hash.startsWith('#/settings'))) {
    history.replaceState(null, '', target);
    return showSettings(s, opts);
  }
  pendingOpts = opts;
  location.hash = target;
}
let pendingOpts = null;
export const takePendingOpts = () => { const o = pendingOpts; pendingOpts = null; return o || {}; };

function buildPage() {
  page = document.getElementById('settings-page');
  page.querySelector('.set-nav').innerHTML = SECTIONS.map(([k, label]) =>
    `<button type="button" class="node set-item" role="tab" data-shell="tab" data-arg="${k}"><span class="ico"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${NAV_ICON[k]}</svg></span><span class="nm">${label}</span></button>`).join('');
  page.addEventListener('click', onShellClick);
  page.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeSettings(); }
    e.stopPropagation();
  });
  addEventListener('keydown', (e) => {
    if (mode !== 'settings' || page.hidden || page.contains(e.target)) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeSettings(); }
  }, true);
  const main = page.querySelector('.set-main');
  const paintSide = () => {
    const c = !!pstore.get('libSidebarCollapsed', false);
    main.classList.toggle('side-collapsed', c);
    const t = document.getElementById('set-toggle');
    t.setAttribute('aria-expanded', !c);
    t.title = c ? 'Show sidebar' : 'Collapse sidebar';
    t.setAttribute('aria-label', t.title);
  };
  document.getElementById('set-toggle').addEventListener('click', () => { pstore.set('libSidebarCollapsed', !pstore.get('libSidebarCollapsed', false)); paintSide(); });
  paintSide();
  document.getElementById('set-theme').addEventListener('click', toggleTheme);
  document.getElementById('set-quit').addEventListener('click', quitInline);
  const msg = document.getElementById('set-update-msg');
  document.getElementById('set-update').addEventListener('click', async () => {
    msg.textContent = 'Checking…';
    const u = await checkUpdate({ force: true });
    msg.textContent = !u ? "Couldn't check for updates" : u.available ? `Inline ${u.latest} is available` : "You're up to date";
  });
  fetch('/api/ping', { cache: 'no-store' }).then((r) => r.json()).then((j) => {
    document.getElementById('set-version').textContent = `Inline ${j.version || ''}`.trim();
  }).catch(() => {});
}

// The Settings page (a tab): called by the router for #/settings[/<section>].
export async function showSettings(sec = section, opts = {}) {
  if (!page) buildPage();
  mode = 'settings';
  section = SECTIONS.some(([k]) => k === sec) ? sec : 'ai';
  part('ob-foot').hidden = true;
  part('ob-body').innerHTML = '<div class="ob-wait">Loading…</div>';
  markTab();
  try {
    S = await call('/api/settings');
  } catch (e) {
    part('ob-body').innerHTML = `<p class="ob-lead">Couldn't load settings.</p>${errBox(e.message)}`;
    return;
  }
  if (mode !== 'settings') return;
  renderSection(opts.flow ?? (section === 'ai' && !S.ai?.backend));
}

// The router left the Settings page.
export function hideSettings() {
  if (mode === 'settings') { mode = null; ctx = null; }
}

function markTab() {
  const label = SECTIONS.find(([k]) => k === section)?.[1] || '';
  page.querySelectorAll('.set-nav [data-arg]').forEach((b) => {
    const on = b.dataset.arg === section;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  });
  document.getElementById('set-crumbs').innerHTML = `<span class="sep-root">Settings</span><span class="sep">/</span><span class="here">${esc(label)}</span>`;
}

function showSection(sec) {
  section = sec;
  history.replaceState(null, '', '#/settings/' + sec);
  markTab();
  if (S) renderSection();
}

// flow = true opens a section's change flow instead of its summary.
function renderSection(flow = false) {
  markTab();
  const [, label, desc] = SECTIONS.find(([k]) => k === section);
  page.querySelector('.set-title').innerHTML = `<h1>${esc(label)}</h1><p>${esc(desc)}</p>`;
  const foot = part('ob-foot');
  foot.hidden = !flow;
  foot.innerHTML = '<button type="button" class="ob-link quiet" data-shell="cancel">Cancel</button>';
  const done = async () => { dirty = true; await refreshSettings(); renderSection(); };
  const startFlow = () => renderSection(true);
  const panels = {
    ai: flow ? aiPanel : aiSummary,
    library: libraryPanel,
    notion: flow ? notionPanel : notionSummary,
    about: aboutPanel,
    browser: browserPanel,
    appearance: appearancePanel,
  };
  mount(panels[section], { done, next: done, startFlow, saved: () => { dirty = true; } });
  if (section === 'ai' && !flow) defaultsCards(part('ob-body'));
  focusFirst(part('ob-body'));
}

function closeSettings() {
  tabsCloseSettings();
}

// ------------------------------------------------------------ settings: AI defaults, Appearance

// Default model / effort: the same `model` and `effort` keys the reader's picker uses.
function defaultsCards(body) {
  const box = document.createElement('div');
  box.className = 'set-card';
  const draw = () => {
    const model = pstore.get('model', 'sonnet'), effort = pstore.get('effort', 'medium');
    box.innerHTML = `
      <div class="set-label">Default model</div>
      <div class="set-note">Used for new answers. You can also change it from the ask bar while reading.</div>
      <div class="set-models" role="radiogroup" aria-label="Default model">${MODELS.map((m) => `
        <button type="button" class="set-model${m.id === model ? ' sel' : ''}" role="radio" aria-checked="${m.id === model}" data-model="${m.id}">
          <span class="set-model-name">${m.name}</span><span class="set-model-desc">${m.label}</span></button>`).join('')}</div>
      <div class="set-div"></div>
      <div class="set-label">Default effort</div>
      <div class="set-note">How much Claude thinks before answering. Higher is slower and uses more of your plan.</div>
      <div class="seg" role="radiogroup" aria-label="Default effort">${EFFORTS.map((e) => `
        <button type="button" role="radio" aria-checked="${e.id === effort}" class="${e.id === effort ? 'sel' : ''}" data-effort="${e.id}">${e.name}</button>`).join('')}</div>`;
  };
  draw();
  box.addEventListener('click', (e) => {
    const m = e.target.closest('[data-model]'), f = e.target.closest('[data-effort]');
    if (m) pstore.set('model', m.dataset.model);
    else if (f) pstore.set('effort', f.dataset.effort);
    else return;
    draw();
    box.querySelector(m ? `[data-model="${m.dataset.model}"]` : `[data-effort="${f.dataset.effort}"]`)?.focus();
  });
  body.append(box);
}

function appearancePanel(el) {
  const draw = () => {
    const theme = getTheme(), dark = !!pstore.get('darkPages', false);
    const mini = (cls) => `<span class="pp ${cls}" aria-hidden="true"><i></i><i></i><i class="s"></i><i></i><i class="s"></i></span>`;
    el.innerHTML = `
      <div class="set-card">
        <div class="set-row">
          <div><div class="set-label">App theme</div><div class="set-note">Restyles the tabs bar, sidebars and cards. System follows your Mac.</div></div>
          <div class="seg" role="radiogroup" aria-label="App theme">${[['light', 'Light'], ['dark', 'Dark'], ['system', 'System']].map(([k, l]) => `
            <button type="button" role="radio" aria-checked="${theme === k}" class="${theme === k ? 'sel' : ''}" data-theme-choice="${k}">${l}</button>`).join('')}</div>
        </div>
        <div class="set-div"></div>
        <div class="set-label">Default paper colour</div>
        <div class="set-note">Independent of the app theme. Can also be switched while reading.</div>
        <div class="set-papers" role="radiogroup" aria-label="Default paper colour">${[['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => `
          <button type="button" class="set-paper${(k === 'dark') === dark ? ' sel' : ''}" role="radio" aria-checked="${(k === 'dark') === dark}" data-paper-color="${k}">${mini(k)}<span class="set-paper-label">${l}</span></button>`).join('')}</div>
      </div>`;
  };
  draw();
  el.onclick = (e) => {
    const t = e.target.closest('[data-theme-choice]'), p = e.target.closest('[data-paper-color]');
    if (t) setTheme(t.dataset.themeChoice);
    else if (p) pstore.set('darkPages', p.dataset.paperColor === 'dark');
    else return;
    draw();
    el.querySelector(t ? `[data-theme-choice="${t.dataset.themeChoice}"]` : `[data-paper-color="${p.dataset.paperColor}"]`)?.focus();
  };
}
// The quick toggle (header, reader) or the OS can change the theme while this is showing.
addEventListener('inline:theme', () => {
  if (mode === 'settings' && section === 'appearance' && page && !page.hidden) {
    const body = part('ob-body');
    if (body.querySelector('[data-theme-choice]')) appearancePanel(body);
  }
});

// ------------------------------------------------------------ panel: welcome / about you

function readerField() {
  return `<label class="ob-label" for="ob-reader">What do you study? <span class="ob-opt">Optional</span></label>
    <textarea id="ob-reader" class="ob-input" rows="3" maxlength="600" placeholder="e.g. Master's in data science, working on protein folding">${esc(S?.reader || '')}</textarea>
    <p class="ob-note">Claude uses this to pitch explanations at your level.</p>`;
}

function welcomePanel(el, c) {
  el.innerHTML = `
    <h2 class="ob-h">Welcome to Inline</h2>
    <p class="ob-lead">Read papers with Claude beside you. Select a passage to have it defined, explained or traced to its reference. Your highlights and notes stay with the paper.</p>
    ${readerField()}
    ${errBox()}
    <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="go">Get started</button></div>`;
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act="go"]');
    if (!b) return;
    const reader = el.querySelector('#ob-reader').value.trim();
    if (reader !== (S?.reader || '').trim()) {
      const undo = busy(b, 'Saving…');
      try { await call('/api/settings', 'PATCH', { reader }); if (S) S.reader = reader; }
      catch (err) { undo(); return showErr(el, err.message); }
    }
    c.next();
  };
  focusFirst(el);
}

function aboutPanel(el, c) {
  el.innerHTML = `
    ${readerField()}
    ${errBox()}
    <div class="ob-actions"><span class="ob-saved" hidden>Saved</span><button type="button" class="ob-btn primary" data-act="save">Save</button></div>`;
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act="save"]');
    if (!b) return;
    const reader = el.querySelector('#ob-reader').value.trim();
    const undo = busy(b, 'Saving…');
    try {
      await call('/api/settings', 'PATCH', { reader });
      S.reader = reader;
      c.saved();
      undo();
      flashSaved(el);
    } catch (err) { undo(); showErr(el, err.message); }
  };
}

function flashSaved(el) {
  const s = el.querySelector('.ob-saved');
  if (!s) return;
  s.hidden = false;
  clearTimeout(s._t);
  s._t = setTimeout(() => (s.hidden = true), 1800);
}

// ------------------------------------------------------------ panel: AI

const TERMINAL_STEP = 'Open Terminal: press <kbd>⌘</kbd> <kbd>Space</kbd>, type <b>Terminal</b>, press Return.';
const INSTALL_CMD = 'curl -fsSL https://claude.ai/install.sh | bash';
const KEY_ERR = {
  invalid_key: "Anthropic didn't accept that key. Check that you copied all of it (it starts with sk-ant-).",
  network: "Couldn't reach Anthropic to check the key. Check your internet connection and try again.",
  api_unavailable: "The API key option isn't available in this copy of Inline. Use Claude Code instead.",
};

function aiPanel(el, c) {
  let state = 'ask';
  let det = null;
  let note = '';
  let err = '';
  const settingsMode = c.mode === 'settings';

  const set = (s, o = {}) => { state = s; note = o.note || ''; err = o.err || ''; render(); };
  c.onBack = () => { if (state === 'ask' || state === 'checking') return false; set('ask'); return true; };

  const apiLink = '<button type="button" class="ob-link" data-act="api">Use an Anthropic API key instead</button>';
  const views = {
    ask: () => `
      <h2 class="ob-h">Connect Claude</h2>
      <p class="ob-lead">Inline answers with Claude. The simplest way is Claude Code, which uses your Claude plan.</p>
      <p class="ob-q">Do you have Claude Code on this Mac?</p>
      <div class="ob-choices">
        <button type="button" class="ob-btn primary" data-act="yes">Yes, I have it</button>
        <button type="button" class="ob-btn" data-act="no">No, not yet</button>
      </div>
      ${errBox(err)}
      <div class="ob-alt">${apiLink}</div>`,

    checking: () => `
      <h2 class="ob-h">Connect Claude</h2>
      <div class="ob-wait">Looking for Claude Code…</div>`,

    ready: () => `
      <h2 class="ob-h">Connect Claude</h2>
      <div class="ob-status ok"><span class="ob-badge">${ICON.check}</span>
        <div><div class="ob-st">Claude Code is ready</div>
        <div class="ob-ss">${esc(['Signed in', planName(det?.subscriptionType)].filter(Boolean).join(' · '))}</div></div></div>
      ${det?.path ? `<p class="ob-path">${esc(tildify(det.path))}${det.version ? ` · ${esc(det.version)}` : ''}</p>` : ''}
      ${errBox(err)}
      <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="use-cli">${settingsMode ? 'Use Claude Code' : 'Continue'}</button></div>`,

    unknown: () => `
      <h2 class="ob-h">Connect Claude</h2>
      <div class="ob-status warn"><span class="ob-badge">${ICON.warn}</span>
        <div><div class="ob-st">Found Claude Code, but couldn't confirm sign-in</div>
        ${det?.path ? `<div class="ob-ss ob-mono">${esc(tildify(det.path))}</div>` : ''}</div></div>
      <p class="ob-text">If you haven't signed in yet: open Terminal, run <code>claude</code>, sign in in the browser it opens, then type <code>/exit</code>.</p>
      ${errBox(err)}
      <div class="ob-actions">
        <button type="button" class="ob-btn" data-act="check">Check again</button>
        <button type="button" class="ob-btn primary" data-act="use-cli">Continue</button>
      </div>`,

    login: () => `
      <h2 class="ob-h">Sign in to Claude Code</h2>
      <p class="ob-lead">Claude Code is installed but not signed in.</p>
      <ol class="ob-steps">
        <li>${TERMINAL_STEP}</li>
        <li>Run this, then sign in in the browser it opens:${copyBlock('claude')}</li>
        <li>When it says you're signed in, type:${copyBlock('/exit')}</li>
      </ol>
      ${errBox(err)}
      <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="check">Check again</button></div>
      <div class="ob-alt">${apiLink}</div>`,

    install: () => `
      <h2 class="ob-h">Install Claude Code</h2>
      <p class="ob-lead">${note ? `${esc(note)} ` : ''}It takes about a minute. Claude Code needs a paid Claude plan (Pro or Max).</p>
      <ol class="ob-steps">
        <li>${TERMINAL_STEP}</li>
        <li>Install Claude Code:${copyBlock(INSTALL_CMD)}</li>
        <li>Start it and sign in with your Claude account:${copyBlock('claude')}
          <span class="ob-hint">A browser window opens for sign-in. If Terminal says “command not found”, run <code>~/.local/bin/claude</code> instead.</span></li>
        <li>When you're signed in, type:${copyBlock('/exit')}</li>
      </ol>
      ${errBox(err)}
      <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="did">I did that</button></div>
      <div class="ob-alt">${apiLink}</div>`,

    api: () => `
      <h2 class="ob-h">Use an API key</h2>
      <p class="ob-lead">Create a key at <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener noreferrer">console.anthropic.com</a> under API keys, then paste it here.</p>
      <form class="ob-form" data-form="key" autocomplete="off">
        <label class="ob-label" for="ob-key">API key</label>
        <input id="ob-key" class="ob-input ob-mono" type="password" placeholder="sk-ant-…" autocomplete="off" spellcheck="false" autofocus>
        <p class="ob-note">Billed per use by Anthropic, separately from any Claude plan. A new paper sends its full text once (about 10–50k tokens); follow-ups reuse it cheaply.</p>
        ${errBox(err)}
        <div class="ob-actions"><button type="submit" class="ob-btn primary">Save key</button></div>
      </form>
      <div class="ob-alt"><button type="button" class="ob-link" data-act="back-cli">Use Claude Code instead</button></div>`,
  };

  async function detect(from) {
    set('checking');
    let d;
    try { d = await call('/api/setup/claude/detect', 'POST', {}); }
    catch (e) { return set(from === 'checking' ? 'ask' : from, { err: e.message }); }
    if (ctx !== c) return; // moved on meanwhile
    det = d;
    if (!d.found) {
      if (from === 'ask') return set('install', { note: "Couldn't find Claude Code on this Mac." });
      return set('install', { err: "Still can't find Claude Code. Check that step 2 finished without an error, then try again." });
    }
    if (d.loggedIn === true) return set('ready');
    if (d.loggedIn === false) {
      return set('login', from === 'login' ? { err: "Still not signed in. Run claude in Terminal and finish signing in in the browser." } : {});
    }
    return set('unknown');
  }

  async function useCli(b) {
    const undo = busy(b, 'Connecting…');
    try {
      await call('/api/settings/ai', 'POST', { backend: 'cli' });
      c.done();
    } catch (e) {
      if (e.code === 'claude_not_found') return set('install', { err: "Inline couldn't find Claude Code. Follow these steps, then try again." });
      if (e.code === 'not_logged_in') return set('login', { err: 'Claude Code is not signed in yet.' });
      undo();
      showErr(el, e.message);
    }
  }

  async function saveKey(form) {
    const input = form.querySelector('#ob-key');
    const apiKey = input.value.trim();
    input.classList.remove('bad');
    if (!apiKey) { input.classList.add('bad'); input.focus(); return showErr(el, 'Paste your API key first.'); }
    const undo = busy(form.querySelector('[type=submit]'), 'Checking key…');
    showErr(el, '');
    try {
      await call('/api/settings/ai', 'POST', { backend: 'api', apiKey });
      c.done();
    } catch (e) {
      undo();
      input.classList.add('bad');
      showErr(el, KEY_ERR[e.code] || e.message);
      input.focus();
      input.select();
    }
  }

  el.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === 'yes') detect('ask');
    else if (act === 'no') set('install');
    else if (act === 'api') set('api');
    else if (act === 'back-cli') set('ask');
    else if (act === 'check') detect(state);
    else if (act === 'did') detect('install');
    else if (act === 'use-cli') useCli(b);
  };
  el.onsubmit = (e) => {
    e.preventDefault();
    if (e.target.dataset.form === 'key') saveKey(e.target);
  };

  function render() {
    el.innerHTML = views[state]();
    if (state !== 'checking') focusFirst(el);
  }
  render();
}

function aiSummary(el, c) {
  const ai = S.ai || {};
  let title, sub;
  if (ai.backend === 'cli') { title = 'Using Claude Code'; sub = ai.cli?.path ? tildify(ai.cli.path) : 'Uses your Claude plan'; }
  else if (ai.backend === 'api') { title = 'Using an Anthropic API key'; sub = ai.api?.keyHint ? `Key ${ai.api.keyHint} · billed per use` : 'Billed per use'; }
  else { title = 'Not connected'; sub = "Questions won't work until Inline is connected to Claude."; }
  el.innerHTML = `
    <div class="ob-status ${ai.backend ? 'ok' : 'warn'}"><span class="ob-badge">${ai.backend ? ICON.check : ICON.warn}</span>
      <div><div class="ob-st">${esc(title)}</div><div class="ob-ss${ai.backend === 'cli' ? ' ob-mono' : ''}">${esc(sub)}</div></div></div>
    ${ai.api?.hasKey && ai.backend !== 'api' ? `<p class="ob-note">An API key (${esc(ai.api.keyHint || 'saved')}) is also saved but not in use.</p>` : ''}
    ${errBox()}
    <div class="ob-actions left">
      <button type="button" class="ob-btn${ai.backend ? '' : ' primary'}" data-act="change">${ai.backend ? 'Change' : 'Connect Claude'}</button>
      ${ai.api?.hasKey ? '<button type="button" class="ob-btn danger" data-act="remove-key">Remove API key</button>' : ''}
    </div>`;
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    if (b.dataset.act === 'change') return c.startFlow();
    if (b.dataset.act === 'remove-key') {
      if (!b.classList.contains('confirm')) {
        b.classList.add('confirm');
        b.textContent = 'Click again to remove';
        return;
      }
      const undo = busy(b, 'Removing…');
      try { await call('/api/settings/ai/key', 'DELETE'); c.done(); }
      catch (err) { undo(); showErr(el, err.message); }
    }
  };
}

// ------------------------------------------------------------ panel: library

const ZSOURCE = { prefs: "from Zotero's settings", profile: "from Zotero's settings", default: 'default location', manual: 'chosen by you', current: 'in use now' };

function libraryPanel(el, c) {
  const settingsMode = c.mode === 'settings';
  let useZotero = S?.zotero?.enabled ? 'yes' : settingsMode ? 'no' : null;
  let cands = null; // null until detected
  let picked = S?.zotero?.enabled ? S.zotero.dir : null;
  let detecting = false;
  let libDir = S?.library?.dir || '';
  let notesDir = S?.notes?.dir || '';
  let err = '';

  const current = () => (S?.zotero?.dir ? [{ dir: S.zotero.dir, paperCount: S.zotero.paperCount, source: 'current' }] : []);

  async function detect() {
    detecting = true;
    render();
    let list = [];
    try { list = (await call('/api/setup/zotero/detect', 'POST', {})).candidates || []; }
    catch (e) { err = e.message; }
    if (ctx !== c) return;
    detecting = false;
    const seen = new Set();
    cands = [...list.filter((x) => x.exists !== false), ...current()]
      .filter((x) => x.dir && !seen.has(x.dir) && seen.add(x.dir))
      .sort((a, b) => (b.paperCount || 0) - (a.paperCount || 0));
    if (!picked && cands[0]) picked = cands[0].dir;
    render();
  }

  const zoteroBlock = () => {
    if (useZotero !== 'yes') return '';
    if (detecting) return '<div class="ob-wait">Looking for your Zotero library…</div>';
    if (!cands) return '';
    const rows = cands.map((x) => `
      <label class="ob-opt-row${x.dir === picked ? ' on' : ''}">
        <input type="radio" name="ob-zdir" value="${esc(x.dir)}"${x.dir === picked ? ' checked' : ''}>
        <span class="ob-opt-main">${x.paperCount != null ? `Found ${plural(x.paperCount, 'paper')} in ` : ''}<span class="ob-mono">${esc(tildify(x.dir))}</span></span>
        ${ZSOURCE[x.source] ? `<span class="ob-opt-src">${ZSOURCE[x.source]}</span>` : ''}
      </label>`).join('');
    return `<div class="ob-zot">
      ${rows || '<p class="ob-text">Couldn\'t find a Zotero library on this Mac. Choose its data folder (the one with <code>zotero.sqlite</code> in it).</p>'}
      <button type="button" class="ob-link" data-act="pick-zotero">${rows ? 'Choose another folder…' : 'Choose folder…'}</button>
      <p class="ob-note">Inline reads your Zotero library and never changes it.</p>
    </div>`;
  };

  const folderRow = (dir, act) => `
    <div class="ob-folder"><span class="ob-fico">${ICON.folder}</span>
      <span class="ob-fpath ob-mono" title="${esc(dir)}"><bdi>${esc(tildify(dir) || 'Not set')}</bdi></span>
      <button type="button" class="ob-btn small" data-act="${act}">Choose folder…</button></div>`;

  function render() {
    const answered = useZotero !== null;
    el.innerHTML = `
      ${settingsMode ? '' : '<h2 class="ob-h">Your papers</h2>'}
      <p class="ob-q">Do you use Zotero?</p>
      <div class="ob-choices yn">
        <button type="button" class="ob-btn${useZotero === 'yes' ? ' sel' : ''}" data-act="z-yes" aria-pressed="${useZotero === 'yes'}">Yes</button>
        <button type="button" class="ob-btn${useZotero === 'no' ? ' sel' : ''}" data-act="z-no" aria-pressed="${useZotero === 'no'}">No</button>
      </div>
      ${zoteroBlock()}
      ${answered ? `
        <p class="ob-q">${useZotero === 'yes' ? 'Papers folder, for PDFs outside Zotero' : 'Papers folder'}</p>
        ${folderRow(libDir, 'pick-lib')}
        <p class="ob-note">Inline reads PDFs where they are — nothing is copied. Drop new PDFs into this folder (or use Upload, which saves a copy there).</p>
        ${settingsMode ? `<p class="ob-q">Notes folder</p>${folderRow(notesDir, 'pick-notes')}
          <p class="ob-note">Each paper's highlights and notes are saved here as a Markdown file.</p>` : ''}` : ''}
      ${errBox(err)}
      <div class="ob-actions">${settingsMode ? '<span class="ob-saved" hidden>Saved</span>' : ''}
        <button type="button" class="ob-btn primary" data-act="save"${answered ? '' : ' disabled'}>${settingsMode ? 'Save' : 'Continue'}</button></div>`;
  }

  el.onchange = (e) => {
    if (e.target.name === 'ob-zdir') { picked = e.target.value; err = ''; render(); }
  };
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === 'z-yes') { useZotero = 'yes'; err = ''; if (!cands) detect(); else render(); }
    else if (act === 'z-no') { useZotero = 'no'; err = ''; render(); }
    else if (act === 'pick-zotero') {
      const p = await choose(el, 'zotero', picked || undefined);
      if (!p) return;
      cands ||= [];
      if (!cands.some((x) => x.dir === p)) cands.push({ dir: p, paperCount: null, source: 'manual' });
      picked = p;
      err = '';
      render();
    } else if (act === 'pick-lib') {
      const p = await choose(el, 'library', libDir || undefined);
      if (p) { libDir = p; err = ''; render(); }
    } else if (act === 'pick-notes') {
      const p = await choose(el, 'notes', notesDir || undefined);
      if (p) { notesDir = p; err = ''; render(); }
    } else if (act === 'save') {
      if (useZotero === 'yes' && !picked) { err = 'Choose your Zotero folder, or pick No.'; return render(); }
      const body = { zotero: useZotero === 'yes' ? { enabled: true, dir: picked } : { enabled: false } };
      // Onboarding always saves the papers folder (the server creates it), even the default.
      if (libDir && (!settingsMode || libDir !== S?.library?.dir)) body.libraryDir = libDir;
      if (settingsMode && notesDir && notesDir !== S?.notes?.dir) body.notesDir = notesDir;
      const undo = busy(b, 'Saving…');
      try {
        await call('/api/settings', 'PATCH', body);
        if (settingsMode) {
          c.saved();
          await refreshSettings();
          err = '';
          render();
          flashSaved(el);
        } else {
          c.next();
        }
      } catch (er) {
        undo();
        err = er.field === 'zotero.dir' && er.code === 'bad_dir'
          ? "That folder doesn't contain a Zotero library. Choose the folder with zotero.sqlite in it (usually ~/Zotero)."
          : er.message;
        showErr(el, err);
      }
    }
  };

  render();
  // Zotero already on: show what's found straight away.
  if (useZotero === 'yes') detect();
}

// ------------------------------------------------------------ panel: Notion
//
// Two parts, because the two things Notion asks for are easy to confuse:
//   1. the key   — an API token ("Internal Integration Secret" on older
//                  screens) made on Notion's developer page;
//   2. the page  — an ordinary page in the reader's own Notion that the key is
//                  connected to. Not the developer page where the key lives.
// Wording follows Notion's docs (Nov 2026): developers.notion.com/guides/get-started/internal-connections

const NOTION_DEV_URL = 'https://app.notion.com/developers/connections';
const NOTION_ERR = {
  bad_token: "Notion didn't accept that key. Open your connection on Notion's developer page, go to the Configuration tab and copy the API token again. Copy all of it; it starts with ntn_.",
  link_in_token: "That's a link, not the key. The key is a long code that starts with ntn_. It's on your connection's Configuration tab, labelled API token (step 3).",
  token_in_link: "That's your Notion key, not a page link. The key went in the previous step. Here, paste the link of your reading-notes page (Share → Copy link).",
  integration_link: "That's the link to your Notion key's settings page. Paste the link of the page where your notes should go: open that page in Notion, then Share → Copy link (step 3).",
  database_link: "That's a database, not a page. Create a normal page (e.g. “Reading notes”) and paste its link.",
  bad_link: "That doesn't look like a link to a Notion page. Open your reading-notes page in Notion, click Share → Copy link, and paste it here.",
  no_link: 'Paste the link to your reading-notes page.',
  not_shared: "Your key works, but it can't see that page yet. On the page in Notion, click ••• (top right) → Connections → + Add connection, choose the connection you made for Inline, and confirm. Then click Connect again. If it's already listed there, check that the page is in the same workspace as the connection.",
  network: "Couldn't reach Notion. Check your internet connection and try again.",
};
const OBSIDIAN = '<p class="ob-note">Obsidian integration is coming soon.</p>';

// Schematic illustrations of the moments people get lost at. Generic shapes,
// not Notion's look: a gray window, the thing to click outlined in the accent.
const ill = (label, h, body) =>
  `<figure class="ob-ill"><svg viewBox="0 0 320 ${h}" role="img" aria-label="${esc(label)}">${body}</svg></figure>`;
const win = (h, addr) => `
  <rect class="i-win" x="0.5" y="0.5" width="319" height="${h - 1}" rx="8"/>
  <path class="i-bar" d="M8.5 .5h303a8 8 0 0 1 8 8V22H.5V8.5a8 8 0 0 1 8-8z"/>
  <circle class="i-dot" cx="12" cy="11.5" r="2.5"/><circle class="i-dot" cx="20" cy="11.5" r="2.5"/><circle class="i-dot" cx="28" cy="11.5" r="2.5"/>
  <rect class="i-addr" x="40" y="5" width="240" height="13" rx="3"/>
  <text class="i-mono" x="47" y="14.5">${addr}</text>`;
const badge = (x, y, n) => `<circle class="i-num" cx="${x}" cy="${y}" r="7"/><text class="i-numt" x="${x}" y="${y + 3.2}" text-anchor="middle">${n}</text>`;

const ILL_KEY = ill('Notion developer page: Configuration tab, with the API token field highlighted', 132, `${win(132, 'app.notion.com/developers/connections/…')}
  <text class="i-h" x="16" y="44">Inline</text>
  <text class="i-t on" x="16" y="64">Configuration</text><rect class="i-ul" x="16" y="68" width="66" height="2" rx="1"/>
  <text class="i-t" x="98" y="64">Content access</text>
  <line class="i-sep" x1="12" y1="70.5" x2="308" y2="70.5"/>
  <text class="i-t" x="16" y="88">API token</text>
  <rect class="i-hi" x="14" y="94" width="292" height="24" rx="5"/>
  <text class="i-mono hi" x="24" y="110">ntn_••••••••••••••••••••</text>
  <rect class="i-btn" x="214" y="99" width="40" height="14" rx="3"/><text class="i-s" x="234" y="109" text-anchor="middle">Show</text>
  <rect class="i-btn" x="258" y="99" width="40" height="14" rx="3"/><text class="i-s" x="278" y="109" text-anchor="middle">Copy</text>`);

const pageBody = `
  <text class="i-h big" x="16" y="52">Reading notes</text>
  <rect class="i-sk" x="16" y="64" width="120" height="5" rx="2.5"/>
  <rect class="i-sk" x="16" y="76" width="96" height="5" rx="2.5"/>`;

const ILL_CONNECT = ill('Your Notion page: the ••• menu, then Connections, then + Add connection', 160, `${win(160, 'notion.so/Reading-notes-…')}
  <text class="i-t" x="248" y="39">Share</text>
  <rect class="i-hi" x="280" y="28" width="28" height="15" rx="4"/><text class="i-t hi" x="294" y="39" text-anchor="middle">•••</text>
  ${pageBody}
  <rect class="i-menu" x="132" y="50" width="108" height="72" rx="6"/>
  <rect class="i-sk" x="142" y="61" width="62" height="5" rx="2.5"/>
  <rect class="i-sk" x="142" y="73" width="74" height="5" rx="2.5"/>
  <rect class="i-hi" x="138" y="84" width="96" height="18" rx="4"/><text class="i-t hi" x="145" y="97">Connections</text><text class="i-t hi" x="227" y="97" text-anchor="end">›</text>
  <rect class="i-sk" x="142" y="110" width="40" height="5" rx="2.5"/>
  <rect class="i-menu" x="200" y="106" width="112" height="46" rx="6"/>
  <rect class="i-hi" x="205" y="111" width="102" height="17" rx="4"/><text class="i-t hi" x="212" y="123">+ Add connection</text>
  <text class="i-s" x="212" y="143">Inline</text>
  ${badge(300, 22, 1)}${badge(127, 93, 2)}${badge(194, 120, 3)}`);

const ILL_SHARE = ill('Your Notion page: Share, then Copy link', 132, `${win(132, 'notion.so/Reading-notes-…')}
  <rect class="i-hi" x="240" y="28" width="36" height="15" rx="4"/><text class="i-t hi" x="258" y="39" text-anchor="middle">Share</text>
  <text class="i-t" x="294" y="39" text-anchor="middle">•••</text>
  ${pageBody}
  <rect class="i-menu" x="150" y="50" width="160" height="70" rx="6"/>
  <rect class="i-field" x="160" y="60" width="140" height="16" rx="4"/>
  <rect class="i-sk" x="166" y="66" width="70" height="4" rx="2"/>
  <rect class="i-sk" x="160" y="86" width="80" height="5" rx="2.5"/>
  <rect class="i-hi" x="232" y="96" width="68" height="17" rx="4"/><text class="i-t hi" x="266" y="108" text-anchor="middle">Copy link</text>
  ${badge(231, 35.5, 1)}${badge(224, 104.5, 2)}`);

const TREE = `<div class="ob-tree" aria-hidden="true">
    <div class="ob-tree-root">Reading notes <span>your page</span></div>
    <div class="ob-tree-kid">Attention Is All You Need <span>added by Inline</span></div>
    <div class="ob-tree-kid">Deep Residual Learning <span>added by Inline</span></div>
  </div>`;

const LINK_EXAMPLES = `<div class="ob-links">
    <div class="ob-link-ex ok"><span class="ob-mk">${ICON.check}</span><code>notion.so/Reading-notes-1a2b3c…</code><span class="ob-why">your page</span></div>
    <div class="ob-link-ex no"><span class="ob-mk">${ICON.close}</span><code>…/developers/connections/…</code><span class="ob-why">key settings</span></div>
    <div class="ob-link-ex no"><span class="ob-mk">${ICON.close}</span><code>…/profile/integrations/…</code><span class="ob-why">key settings</span></div>
  </div>`;

function notionPanel(el, c) {
  const settingsMode = c.mode === 'settings';
  const keepKey = settingsMode && !!S?.notion?.configured; // a key is saved: it may be left empty
  let state = settingsMode ? 'key' : 'intro';
  let token = '';
  let link = '';
  let err = '';
  let errField = '';
  let title = '';
  let pageUrl = '';
  const set = (s, o = {}) => { state = s; err = o.err || ''; errField = o.field || ''; render(); };
  c.onBack = () => {
    if (state === 'intro') return false;
    set(state === 'page' ? 'key' : 'intro');
    return true;
  };

  const head = (t) => (settingsMode ? `<h3 class="ob-sh">${t}</h3>` : `<h2 class="ob-h">${t}</h2>`);
  const parts = (n) => `<div class="ob-parts" role="list" aria-label="Part ${n} of 2">
      ${n === 2 ? '<button type="button" class="ob-part past" role="listitem" data-act="to-key">' : '<span class="ob-part on" role="listitem" aria-current="step">'}
        <span class="ob-pn">${n === 2 ? ICON.check : '1'}</span>Notion key${n === 2 ? '</button>' : '</span>'}
      <span class="ob-part-line"></span>
      <span class="ob-part${n === 2 ? ' on' : ''}" role="listitem"${n === 2 ? ' aria-current="step"' : ''}><span class="ob-pn">2</span>Reading-notes page</span>
    </div>`;

  const views = {
    intro: () => `
      <h2 class="ob-h">Notion <span class="ob-tag">Optional</span></h2>
      <p class="ob-lead">Inline can keep a Notion page for each paper with your highlights and notes, updated as you read.</p>
      <p class="ob-text">It takes about three minutes. Notion asks for two things: a <b>key</b> that lets Inline write to your Notion, and a <b>page</b> where the notes go.</p>
      <div class="ob-choices" style="margin-top:20px">
        <button type="button" class="ob-btn primary" data-act="connect">Connect Notion</button>
        <button type="button" class="ob-btn" data-act="skip">Skip</button>
      </div>
      ${OBSIDIAN}`,

    key: () => `
      ${parts(1)}
      ${head('Notion key')}
      <p class="ob-lead">A private key that lets Inline add pages to your Notion. Notion calls it an <b>API token</b> (older screens say <b>Internal Integration Secret</b>). It starts with <code>ntn_</code> and stays on this Mac.</p>
      <ol class="ob-steps">
        <li>Open Notion's developer page: <a href="${NOTION_DEV_URL}" target="_blank" rel="noopener noreferrer">app.notion.com/developers/connections</a>
          <span class="ob-hint">Opens in a new tab. Sign in with the Notion account your notes should go to.</span></li>
        <li>Click <b>New connection</b>. Name it <b>Inline</b>, choose <b>API token</b> under <b>Authentication method</b>, then click <b>Create connection</b>.
          <span class="ob-hint">Have more than one workspace? Switch to the right one in Notion's sidebar first. Only a workspace owner can do this; in your own workspace, that's you.</span></li>
        <li>On the <b>Configuration</b> tab, copy the <b>API token</b>.${ILL_KEY}</li>
      </ol>
      <form class="ob-form" data-form="key" autocomplete="off" novalidate>
        <label class="ob-label" for="ob-ntoken">Notion key${keepKey ? ' <span class="ob-opt">Optional</span>' : ''}</label>
        <input id="ob-ntoken" class="ob-input ob-mono${errField === 'token' ? ' bad' : ''}" type="password" placeholder="ntn_…" autocomplete="off" spellcheck="false">
        <span class="ob-hint">${keepKey ? 'Leave empty to keep the key you already saved.' : 'The page link comes in the next step.'}</span>
        ${errBox(err)}
        <div class="ob-actions"><button type="submit" class="ob-btn primary">Continue</button></div>
      </form>`,

    page: () => `
      ${parts(2)}
      ${head('Your reading-notes page')}
      <p class="ob-lead">An ordinary page in your own Notion. Inline creates one sub-page inside it for each paper. It is <b>not</b> the developer page from the last step, just a page you make yourself, like any other note.</p>
      ${TREE}
      <ol class="ob-steps">
        <li>In Notion, create a new page and call it something like <b>Reading notes</b>. It can stay empty.</li>
        <li>Let your key use it: on that page, click <b>•••</b> in the top-right corner → <b>Connections</b> → <b>+ Add connection</b>, pick <b>Inline</b> (the connection you just made) and confirm.${ILL_CONNECT}
          <span class="ob-hint">Or, on the developer page: your connection → <b>Content access</b> → <b>Edit access</b> → choose the page.</span></li>
        <li>Copy the page's link: <b>Share</b> (top right) → <b>Copy link</b>.${ILL_SHARE}</li>
      </ol>
      <form class="ob-form" data-form="page" autocomplete="off" novalidate>
        <label class="ob-label" for="ob-nlink">Page link</label>
        <input id="ob-nlink" class="ob-input${errField === 'page' ? ' bad' : ''}" type="url" placeholder="https://www.notion.so/Reading-notes-…" autocomplete="off" spellcheck="false">
        ${LINK_EXAMPLES}
        ${errBox(err)}
        <div class="ob-actions">
          ${settingsMode ? '<button type="button" class="ob-link quiet" data-act="to-key">Back</button><span class="ob-grow"></span>' : ''}
          <button type="submit" class="ob-btn primary">Connect</button>
        </div>
      </form>`,

    done: () => `
      <h2 class="ob-h">Notion</h2>
      <div class="ob-status ok"><span class="ob-badge">${ICON.check}</span>
        <div><div class="ob-st">Connected to “${esc(title || 'your page')}”</div>
        <div class="ob-ss">Each paper gets its own page inside it.</div></div></div>
      ${pageUrl ? `<p class="ob-text"><a href="${esc(pageUrl)}" target="_blank" rel="noopener noreferrer">Open in Notion ↗</a></p>` : ''}
      <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="next">Continue</button></div>`,
  };

  const message = (e) => NOTION_ERR[e.code] || e.message;

  // Part 1: check the key on its own. With no page link the server checks
  // just the key and answers no_link (bad_link from older servers) when it works.
  async function checkKey(form) {
    const input = form.querySelector('#ob-ntoken');
    token = input.value.trim();
    if (!token && keepKey) return set('page');
    if (!token) return set('key', { err: 'Paste your Notion key first. It starts with ntn_.', field: 'token' });
    const undo = busy(form.querySelector('[type=submit]'), 'Checking key…');
    showErr(el, '');
    try {
      await call('/api/settings/notion', 'POST', { token, page: '' });
      set('page'); // not expected, but the key is fine
    } catch (e) {
      if (ctx !== c) return;
      if (e.code === 'no_link' || e.code === 'bad_link') return set('page');
      undo();
      set('key', { err: message(e), field: e.field === 'token' || e.code === 'bad_token' ? 'token' : '' });
    }
  }

  // Part 2: the page, checked together with the key.
  async function connect(form) {
    const input = form.querySelector('#ob-nlink');
    link = input.value.trim();
    if (!link) return set('page', { err: NOTION_ERR.no_link, field: 'page' });
    const undo = busy(form.querySelector('[type=submit]'), 'Connecting…');
    showErr(el, '');
    try {
      const r = await call('/api/settings/notion', 'POST', token ? { token, page: link } : { page: link });
      title = r.notion?.pageTitle || r.pageTitle || '';
      pageUrl = r.notion?.pageUrl || r.pageUrl || '';
      if (settingsMode) return c.done();
      set('done');
    } catch (e) {
      if (ctx !== c) return;
      undo();
      // A key problem sends the reader back to part 1, with the message there.
      if (e.field === 'token' || e.code === 'bad_token' || e.code === 'link_in_token') return set('key', { err: message(e), field: 'token' });
      set('page', { err: message(e), field: e.code === 'network' ? '' : 'page' });
    }
  }

  el.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === 'connect') set('key');
    else if (act === 'to-key') set('key');
    else if (act === 'skip' || act === 'next') c.next();
  };
  el.onsubmit = (e) => {
    e.preventDefault();
    if (e.target.dataset.form === 'key') checkKey(e.target);
    else if (e.target.dataset.form === 'page') connect(e.target);
  };

  function render() {
    el.innerHTML = views[state]();
    const tok = el.querySelector('#ob-ntoken');
    const lnk = el.querySelector('#ob-nlink');
    if (tok) tok.value = token;
    if (lnk) lnk.value = link;
    const bad = el.querySelector('.ob-input.bad');
    if (err) {
      // Keep the message and the field it is about in view.
      if (bad) { bad.focus({ preventScroll: true }); bad.select?.(); }
      el.querySelector('.ob-err')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    el.scrollTop = 0;
    root?.scrollTo?.({ top: 0 }); // a new part starts at its top
    focusFirst(el);
  }
  render();
}

function notionSummary(el, c) {
  const n = S.notion || {};
  el.innerHTML = n.configured ? `
    <div class="ob-status ok"><span class="ob-badge">${ICON.check}</span>
      <div><div class="ob-st">Connected to “${esc(n.pageTitle || 'your page')}”</div>
      <div class="ob-ss ob-sync">Highlights and notes sync to a page per paper inside it.</div></div></div>
    ${n.pageUrl ? `<p class="ob-text"><a href="${esc(n.pageUrl)}" target="_blank" rel="noopener noreferrer">Open in Notion ↗</a></p>` : ''}
    ${errBox()}
    <div class="ob-actions left">
      <button type="button" class="ob-btn" data-act="change">Change page or key</button>
      <button type="button" class="ob-btn danger" data-act="disconnect">Disconnect</button>
    </div>
    ${OBSIDIAN}` : `
    <p class="ob-lead">Not connected. Inline can keep a Notion page for each paper with your highlights and notes, updated as you read.</p>
    <div class="ob-actions left"><button type="button" class="ob-btn primary" data-act="change">Connect Notion</button></div>
    ${OBSIDIAN}`;
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    if (b.dataset.act === 'change') return c.startFlow();
    if (b.dataset.act === 'disconnect') {
      if (!b.classList.contains('confirm')) {
        b.classList.add('confirm');
        b.textContent = 'Click again to disconnect';
        return;
      }
      const undo = busy(b, 'Disconnecting…');
      try { await call('/api/settings/notion', 'DELETE'); c.done(); }
      catch (err) { undo(); showErr(el, err.message); }
    }
  };
}

// ------------------------------------------------------------ panel: browser / done

function browserBlock() {
  const url = inlineUrl();
  return `<div class="ob-browser">
      <p class="ob-text">Inline also runs in any browser at <b>${esc(url)}</b> — same library, same notes. Bookmark it.</p>
      <div class="ob-browser-row">${copyBlock(url, 'Copy link').replace('class="ob-copy"', 'class="ob-copy" data-link="1"')}
        ${isNativeApp() ? '<button type="button" class="ob-btn" data-act="open-browser">Open in Browser</button>' : ''}</div>
    </div>`;
}

function browserPanel(el) {
  el.innerHTML = browserBlock();
}

async function donePanel(el, c) {
  el.innerHTML = '<div class="ob-wait">Finishing…</div>';
  let err = '';
  try { await call('/api/settings', 'PATCH', { onboarded: true }); }
  catch { err = "Couldn't save that setup is finished, so you may see this again next time."; }
  await refreshSettings();
  if (ctx !== c) return;
  const ai = S?.ai || {};
  const z = S?.zotero || {};
  const lines = [
    ['AI', ai.backend === 'cli' ? 'Claude Code' : ai.backend === 'api' ? 'Anthropic API key' : 'Not connected yet. Set it up in Settings when you need it.'],
    z.enabled ? ['Zotero', z.paperCount != null ? plural(z.paperCount, 'paper') : tildify(z.dir)] : null,
    ['Papers', tildify(S?.library?.dir)],
    ['Notion', S?.notion?.configured ? `“${S.notion.pageTitle || 'Connected'}”` : 'Not connected'],
  ].filter(Boolean);
  el.innerHTML = `
    <h2 class="ob-h">You're set</h2>
    <dl class="ob-summary">${lines.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${browserBlock()}
    <p class="ob-note">You can change any of this later in Settings, at the bottom of the sidebar.</p>
    ${errBox(err)}
    <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="finish">Open library</button></div>`;
  el.onclick = (e) => { if (e.target.closest('[data-act="finish"]')) finishOnboarding(); };
  focusFirst(el);
}

// ------------------------------------------------------------ entry

export async function initOnboarding(opts = {}) {
  if (opts.onChange) onChange = opts.onChange;
  document.getElementById('settings')?.addEventListener('click', () => openSettings());
  // The Mac app's Settings menu item calls this ('ai' | 'library' | 'notion' | …).
  window.inlineOpenSettings = (sec) => openSettings(sec || 'ai');
  // Other modules (e.g. the reader on a "no_backend" error) open Settings with this event.
  addEventListener('inline:settings', (e) => openSettings(e.detail?.section || 'ai', e.detail || {}));
  try {
    S = await call('/api/settings');
  } catch {
    return; // older server or offline: no onboarding
  }
  if (S.onboarded === false) startOnboarding();
}
