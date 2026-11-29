// Setup helpers: finding the Claude Code CLI and the Zotero data folder, and
// the macOS folder picker used when Inline runs in a browser.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME } from './settings.js';
import { loadZotero } from './zotero.js';

const H = os.homedir();

// Runs a command without a shell; never throws.
export function run(cmd, args, { timeout = 5000, env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', timedOut = false, done = false;
    let child;
    try {
      child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message, timedOut: false });
    }
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const finish = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code, stdout: out, stderr: err, timedOut }); };
    child.on('error', (e) => { err += e.message; finish(-1); });
    child.on('close', (code) => finish(code ?? -1));
  });
}

// ---------------------------------------------------------------- Claude Code

const isExec = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };

const semverDesc = (a, b) => {
  const pa = a.replace(/^v/, '').split('.').map(Number), pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  return 0;
};

export function claudeCandidates(saved) {
  const list = [
    process.env.CLAUDE_BIN,
    saved,
    path.join(H, '.local/bin/claude'),
    path.join(H, '.claude/local/claude'),
    path.join(H, '.claude/local/node_modules/.bin/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(H, '.npm-global/bin/claude'),
    path.join(H, '.npm/bin/claude'),
    path.join(H, '.volta/bin/claude'),
    path.join(H, '.bun/bin/claude'),
    path.join(H, 'Library/pnpm/claude'),
    path.join(H, '.local/share/pnpm/claude'),
  ];
  try {
    const nvm = path.join(H, '.nvm/versions/node');
    for (const v of fs.readdirSync(nvm).sort(semverDesc)) list.push(path.join(nvm, v, 'bin/claude'));
  } catch {}
  return [...new Set(list.filter(Boolean))];
}

// The environment `claude` is spawned with. A GUI-launched app has a bare PATH,
// and an npm-installed `claude` is a node script, so the bundled node and the
// usual bin folders go first. ANTHROPIC_API_KEY is dropped so Claude Code uses
// the reader's subscription, not a stray key from the environment.
export function claudeEnv(bin) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const dirs = [
    bin && path.isAbsolute(bin) ? path.dirname(bin) : null,
    path.dirname(process.execPath),
    path.join(H, '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  env.PATH = [...new Set([...dirs, ...(env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':')])].filter(Boolean).join(':');
  env.HOME ||= H;
  // Claude Code finds its login in the Keychain by user name; a bare
  // environment (env -i, some launchers) has none.
  try { const u = os.userInfo().username; env.USER ||= u; env.LOGNAME ||= u; } catch {}
  return env;
}

export async function findClaude(saved) {
  for (const p of claudeCandidates(saved)) if (isExec(p)) return p;
  // Last resort: ask the reader's login shell (picks up PATH set in .zshrc).
  const r = await run('/bin/zsh', ['-ilc', 'command -v claude'], { timeout: 5000, env: claudeEnv() });
  const line = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')).pop();
  return line && isExec(line) ? line : null;
}

// → { found, path, version, loggedIn (true|false|null if unknown), authMethod, subscriptionType }
export async function detectClaude(saved) {
  const bin = await findClaude(saved);
  if (!bin) return { found: false, path: null, version: null, loggedIn: null, authMethod: null, subscriptionType: null };
  const env = claudeEnv(bin);
  const [ver, auth] = await Promise.all([
    run(bin, ['--version'], { timeout: 8000, env, cwd: os.tmpdir() }),
    run(bin, ['auth', 'status', '--json'], { timeout: 8000, env, cwd: os.tmpdir() }),
  ]);
  // `claude auth status` exits 1 when signed out but still prints its JSON,
  // so the JSON decides; no JSON (old version, timeout) means "unknown".
  let a = null;
  if (!auth.timedOut) { try { a = JSON.parse(auth.stdout); } catch {} }
  return {
    found: true,
    path: bin,
    version: ver.code === 0 ? ver.stdout.trim().split('\n')[0] || null : null,
    loggedIn: a && typeof a.loggedIn === 'boolean' ? a.loggedIn : null,
    authMethod: a?.authMethod || null,
    subscriptionType: a?.subscriptionType || null,
  };
}

// ---------------------------------------------------------------- Zotero

const ZOTERO_SUPPORT = path.join(H, 'Library/Application Support/Zotero');

function parseIni(text) {
  const out = {};
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith(';') || l.startsWith('#')) continue;
    const sec = l.match(/^\[(.+)\]$/);
    if (sec) { cur = out[sec[1]] = {}; continue; }
    const kv = l.match(/^([^=]+)=(.*)$/);
    if (kv && cur) cur[kv[1].trim()] = kv[2].trim();
  }
  return out;
}

// The profile Zotero uses: Default=1 in profiles.ini, else the newest prefs.js.
export function zoteroProfileDir(support = ZOTERO_SUPPORT) {
  try {
    const ini = parseIni(fs.readFileSync(path.join(support, 'profiles.ini'), 'utf8'));
    const profiles = Object.entries(ini).filter(([k, v]) => /^Profile/i.test(k) && v.Path);
    const def = profiles.find(([, v]) => v.Default === '1') || (profiles.length === 1 ? profiles[0] : null);
    if (def) {
      const dir = def[1].IsRelative === '0' ? def[1].Path : path.join(support, def[1].Path);
      if (fs.existsSync(path.join(dir, 'prefs.js'))) return dir;
    }
  } catch {}
  let best = null;
  try {
    const base = path.join(support, 'Profiles');
    for (const d of fs.readdirSync(base)) {
      try {
        const st = fs.statSync(path.join(base, d, 'prefs.js'));
        if (!best || st.mtimeMs > best.mtime) best = { dir: path.join(base, d), mtime: st.mtimeMs };
      } catch {}
    }
  } catch {}
  return best?.dir || null;
}

function prefValue(v) {
  v = v.trim();
  if (v.startsWith('"')) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1).replace(/\\(.)/g, '$1'); }
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

export function parsePrefs(text) {
  const prefs = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*user_pref\("((?:[^"\\]|\\.)+)",\s*(.*)\);\s*$/);
    if (m) prefs[m[1]] = prefValue(m[2]);
  }
  return prefs;
}

let prefsCache = null;
// → { profileDir, dataDir (only when Zotero is set to use a custom one), baseAttachmentPath }
export function readZoteroPrefs() {
  const profileDir = zoteroProfileDir();
  const file = profileDir ? path.join(profileDir, 'prefs.js') : null;
  let st = null;
  try { st = file && fs.statSync(file); } catch {}
  if (!st) return { profileDir, dataDir: null, baseAttachmentPath: null };
  if (prefsCache && prefsCache.file === file && prefsCache.mtimeMs === st.mtimeMs) return prefsCache.value;
  let prefs = {};
  try { prefs = parsePrefs(fs.readFileSync(file, 'utf8')); } catch {}
  const value = {
    profileDir,
    dataDir: prefs['extensions.zotero.useDataDir'] === true && typeof prefs['extensions.zotero.dataDir'] === 'string' ? prefs['extensions.zotero.dataDir'] : null,
    baseAttachmentPath: typeof prefs['extensions.zotero.baseAttachmentPath'] === 'string' ? prefs['extensions.zotero.baseAttachmentPath'] : null,
  };
  prefsCache = { file, mtimeMs: st.mtimeMs, value };
  return value;
}

export const zoteroCacheDir = () => path.join(HOME, 'cache', 'zotero');

export function zoteroPaperCount(dir) {
  try {
    const z = loadZotero({ zoteroDir: dir, cacheDir: zoteroCacheDir(), baseAttachmentPath: readZoteroPrefs().baseAttachmentPath });
    return z ? z.papers.length : 0;
  } catch { return 0; }
}

// → [{ dir, source: 'prefs'|'default'|'current', exists, paperCount }]
export function detectZotero(current) {
  const prefs = readZoteroPrefs();
  const seen = new Set();
  const out = [];
  for (const [dir, source] of [[prefs.dataDir, 'prefs'], [path.join(H, 'Zotero'), 'default'], [current, 'current']]) {
    if (!dir) continue;
    const d = path.resolve(dir);
    if (seen.has(d)) continue;
    seen.add(d);
    const exists = fs.existsSync(path.join(d, 'zotero.sqlite'));
    out.push({ dir: d, source, exists, paperCount: exists ? zoteroPaperCount(d) : 0 });
  }
  return out;
}

// ---------------------------------------------------------------- folder picker

const asString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function osascriptRunner(args, timeout) {
  return run('/usr/bin/osascript', args, { timeout });
}

export function pickFolderArgs({ prompt, defaultPath }) {
  let loc = defaultPath ? path.resolve(defaultPath.replace(/^~(?=$|\/)/, H)) : null;
  while (loc && !(fs.existsSync(loc) && fs.statSync(loc).isDirectory())) {
    const up = path.dirname(loc);
    loc = up === loc ? null : up;
  }
  const choose = `set f to choose folder with prompt ${asString(prompt || 'Choose a folder')}` + (loc ? ` default location (POSIX file ${asString(loc)})` : '');
  return ['-e', 'tell me to activate', '-e', choose, '-e', 'return POSIX path of f'];
}

let picking = false;

// Shows the macOS folder dialog. One at a time; cancelling (error -128) or
// leaving it open for 5 minutes returns { cancelled: true }.
// → { path } | { cancelled: true } | { busy: true } | { error }
export async function pickFolder(opts = {}, runner = osascriptRunner) {
  if (picking) return { busy: true };
  picking = true;
  try {
    const r = await runner(pickFolderArgs(opts), 5 * 60 * 1000);
    if (r.timedOut) return { cancelled: true, timedOut: true };
    if (r.code !== 0) {
      if (/-128\b/.test(r.stderr)) return { cancelled: true };
      return { error: r.stderr.trim() || `osascript exited with ${r.code}` };
    }
    let p = r.stdout.trim();
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p ? { path: p } : { cancelled: true };
  } finally {
    picking = false;
  }
}
