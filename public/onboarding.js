// First-run setup and Settings. Both use the same panels: onboarding walks
// through them in order (Welcome → AI → Library → Notion → Done); Settings
// shows them as sections you can open in any order.
import { esc } from './util.js';
import { isNativeApp, pickFolder, openInBrowser, copyBrowserLink } from './native.js';

let S = null;            // last GET /api/settings
let root = null;         // overlay element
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

  root.addEventListener('click', async (e) => {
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
    if (e.target === root && mode === 'settings') closeSettings();
  });
  // Keys typed in the overlay stay in the overlay (the reader has single-key shortcuts).
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && mode === 'settings') { e.preventDefault(); closeSettings(); }
    e.stopPropagation();
  });
  addEventListener('keydown', (e) => {
    if (root.hidden || root.contains(e.target)) return;
    e.stopImmediatePropagation();
    if (e.key === 'Escape' && mode === 'settings') closeSettings();
  }, true);
  return root;
}

const part = (cls) => root.querySelector('.' + cls);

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
  ['ai', 'AI'],
  ['library', 'Library'],
  ['notion', 'Notion'],
  ['about', 'About you'],
  ['browser', 'Open in your browser'],
];

export async function openSettings(sec = 'ai', opts = {}) {
  if (mode === 'onboard' && root && !root.hidden) {
    // Already setting up: jump to the AI step instead.
    if (sec === 'ai') goStep(1);
    return;
  }
  open('settings');
  section = SECTIONS.some(([k]) => k === sec) ? sec : 'ai';
  part('ob-top').innerHTML = `
    <div class="ob-shead"><h2 class="ob-stitle">Settings</h2>
      <button type="button" class="ob-x" data-shell="close" aria-label="Close settings" title="Close (Esc)">${ICON.close}</button></div>
    <nav class="ob-tabs" role="tablist">${SECTIONS.map(([k, label]) =>
      `<button type="button" role="tab" data-shell="tab" data-arg="${k}">${label}</button>`).join('')}</nav>`;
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

function markTab() {
  root.querySelectorAll('.ob-tabs [data-arg]').forEach((b) => {
    const on = b.dataset.arg === section;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on);
  });
}

function showSection(sec) {
  section = sec;
  markTab();
  if (S) renderSection();
}

// flow = true opens a section's change flow instead of its summary.
function renderSection(flow = false) {
  markTab();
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
  };
  mount(panels[section], { done, next: done, startFlow, saved: () => { dirty = true; } });
  focusFirst(part('ob-body'));
}

function closeSettings() {
  hide();
  mode = null;
  if (dirty) { dirty = false; onChange(); }
}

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

const NOTION_ERR = {
  bad_token: "Notion didn't accept that secret. Copy the Internal Integration Secret again from your integration's page.",
  bad_link: "That doesn't look like a Notion page link. Open the page in Notion, click Share → Copy link, and paste it here.",
  not_shared: "The integration can't see that page yet. On the page, click ••• → Connections and add your integration, then try again.",
  network: "Couldn't reach Notion. Check your internet connection and try again.",
};
const NOTION_FIELD = { bad_token: 'ob-ntoken', bad_link: 'ob-nlink', not_shared: 'ob-nlink' };
const OBSIDIAN = '<p class="ob-note">Obsidian integration is coming soon.</p>';

function notionPanel(el, c) {
  const settingsMode = c.mode === 'settings';
  let state = settingsMode ? 'form' : 'intro';
  let title = '';
  let pageUrl = '';
  c.onBack = () => { if (state === 'intro') return false; state = 'intro'; render(); return true; };

  const views = {
    intro: () => `
      <h2 class="ob-h">Notion <span class="ob-tag">Optional</span></h2>
      <p class="ob-lead">Inline can keep a Notion page for each paper with your highlights and notes, updated as you read.</p>
      <div class="ob-choices">
        <button type="button" class="ob-btn primary" data-act="connect">Connect Notion</button>
        <button type="button" class="ob-btn" data-act="skip">Skip</button>
      </div>
      ${OBSIDIAN}`,

    form: () => `
      ${settingsMode ? '<h3 class="ob-sh">Connect Notion</h3>' : '<h2 class="ob-h">Connect Notion</h2>'}
      <ol class="ob-steps">
        <li>Create an internal integration at <a href="https://www.notion.so/profile/integrations" target="_blank" rel="noopener noreferrer">notion.so/profile/integrations</a> and copy its <b>Internal Integration Secret</b>.</li>
        <li>Create a page for your notes, e.g. “Reading notes”. On that page click <b>•••</b> → <b>Connections</b> and add your integration.</li>
        <li>Copy the page's link (Share → Copy link) and paste it below.</li>
      </ol>
      <form class="ob-form" data-form="notion" autocomplete="off">
        <label class="ob-label" for="ob-ntoken">Integration secret</label>
        <input id="ob-ntoken" class="ob-input ob-mono" type="password" placeholder="ntn_…" autocomplete="off" spellcheck="false">
        <label class="ob-label" for="ob-nlink">Page link</label>
        <input id="ob-nlink" class="ob-input" type="url" placeholder="https://www.notion.so/Reading-notes-…" autocomplete="off" spellcheck="false">
        ${errBox()}
        <div class="ob-actions"><button type="submit" class="ob-btn primary">Connect</button></div>
      </form>`,

    done: () => `
      <h2 class="ob-h">Notion</h2>
      <div class="ob-status ok"><span class="ob-badge">${ICON.check}</span>
        <div><div class="ob-st">Connected to “${esc(title || 'your page')}”</div>
        <div class="ob-ss">Each paper gets its own page inside it.</div></div></div>
      ${pageUrl ? `<p class="ob-text"><a href="${esc(pageUrl)}" target="_blank" rel="noopener noreferrer">Open in Notion ↗</a></p>` : ''}
      <div class="ob-actions"><button type="button" class="ob-btn primary" data-act="next">Continue</button></div>`,
  };

  async function connect(form) {
    const tokEl = form.querySelector('#ob-ntoken');
    const linkEl = form.querySelector('#ob-nlink');
    const token = tokEl.value.trim();
    const page = linkEl.value.trim();
    tokEl.classList.remove('bad');
    linkEl.classList.remove('bad');
    if (!token) { tokEl.classList.add('bad'); tokEl.focus(); return showErr(el, 'Paste the integration secret first.'); }
    if (!page) { linkEl.classList.add('bad'); linkEl.focus(); return showErr(el, 'Paste the link to your Notion page.'); }
    showErr(el, '');
    const undo = busy(form.querySelector('[type=submit]'), 'Checking…');
    try {
      const r = await call('/api/settings/notion', 'POST', { token, page });
      title = r.notion?.pageTitle || r.pageTitle || '';
      pageUrl = r.notion?.pageUrl || r.pageUrl || '';
      if (settingsMode) return c.done();
      state = 'done';
      render();
    } catch (e) {
      undo();
      const bad = form.querySelector('#' + (e.field === 'token' ? 'ob-ntoken' : e.field === 'page' ? 'ob-nlink' : NOTION_FIELD[e.code] || ''));
      bad?.classList.add('bad');
      showErr(el, NOTION_ERR[e.code] || e.message);
      bad?.focus();
    }
  }

  el.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    if (b.dataset.act === 'connect') { state = 'form'; render(); }
    else if (b.dataset.act === 'skip' || b.dataset.act === 'next') c.next();
  };
  el.onsubmit = (e) => {
    e.preventDefault();
    if (e.target.dataset.form === 'notion') connect(e.target);
  };

  function render() {
    el.innerHTML = views[state]();
    focusFirst(el);
  }
  render();
}

function notionSummary(el, c) {
  const n = S.notion || {};
  el.innerHTML = n.configured ? `
    <div class="ob-status ok"><span class="ob-badge">${ICON.check}</span>
      <div><div class="ob-st">Connected to “${esc(n.pageTitle || 'your page')}”</div>
      <div class="ob-ss">Highlights and notes sync to a page per paper inside it.</div></div></div>
    ${n.pageUrl ? `<p class="ob-text"><a href="${esc(n.pageUrl)}" target="_blank" rel="noopener noreferrer">Open in Notion ↗</a></p>` : ''}
    ${errBox()}
    <div class="ob-actions left">
      <button type="button" class="ob-btn" data-act="change">Change page or secret</button>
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
