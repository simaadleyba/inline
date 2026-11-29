// Inline's settings: where its data lives and what the reader has chosen.
//
// Code lives in ROOT (this folder). Data lives in HOME, which is ROOT unless
// INLINE_HOME is set (the Mac app sets it to ~/Library/Application Support/Inline).
//
//   settings.json   choices made in onboarding / Settings (wins over config.json)
//   config.json     legacy hand-written config ({ model, reader, zoteroDir, zotero })
//   secrets.json    API key and Notion token, mode 600, never sent to the browser
//   data/notion.json  legacy Notion config ({ token, parentPageId }), still honoured

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const expandHome = (p) => (typeof p === 'string' && /^~(?=$|\/)/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const HOME = path.resolve(expandHome(process.env.INLINE_HOME || ROOT));
export const MODE = process.env.INLINE_MODE === 'packaged' ? 'packaged' : 'dev';

const SETTINGS_FILE = path.join(HOME, 'settings.json');
const SECRETS_FILE = path.join(HOME, 'secrets.json');
const CONFIG_FILE = path.join(HOME, 'config.json');
const LEGACY_NOTION_FILE = path.join(HOME, 'data', 'notion.json');

fs.mkdirSync(HOME, { recursive: true });

const HAS_OLD_FILES = fs.existsSync(CONFIG_FILE) || fs.existsSync(path.join(HOME, 'data', 'library.json'));

// ---------------------------------------------------------------- file helpers

export function writeJsonAtomic(file, obj, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', mode ? { mode } : undefined);
  if (mode) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

// Small JSON files re-read only when they change on disk.
const fileCache = new Map();
function readJsonCached(file) {
  let st;
  try { st = fs.statSync(file); } catch { fileCache.delete(file); return null; }
  const c = fileCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.value;
  let value = null;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (value && typeof value !== 'object') value = null;
  fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

// A fresh home is marked as new right away, so the library database the
// server creates later doesn't make it look like an old install.
if (!HAS_OLD_FILES && !fs.existsSync(SETTINGS_FILE)) writeJsonAtomic(SETTINGS_FILE, { version: 1, install: 'new', onboarded: false });

// An install from before settings.json (config.json or a library database,
// e.g. the author's) is already set up: it never sees onboarding, keeps reading
// ~/Zotero and keeps using the Claude Code CLI unless Settings says otherwise.
const LEGACY_INSTALL = HAS_OLD_FILES && (readJsonCached(SETTINGS_FILE) || {}).install !== 'new';

// ---------------------------------------------------------------- settings

export function getSettings() {
  return structuredClone(readJsonCached(SETTINGS_FILE) || {});
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    out[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  }
  return out;
}

// Deep-merges `patch` into settings.json (null clears a value).
export function updateSettings(patch) {
  const next = merge({ version: 1, ...getSettings() }, patch);
  writeJsonAtomic(SETTINGS_FILE, next);
  fileCache.delete(SETTINGS_FILE);
  return next;
}

export function legacyConfig() {
  return readJsonCached(CONFIG_FILE) || {};
}

export function defaultLibraryDir() {
  return MODE === 'packaged' ? path.join(os.homedir(), 'Documents', 'Inline Papers') : path.join(HOME, 'library');
}
export function defaultNotesDir() {
  return MODE === 'packaged' ? path.join(os.homedir(), 'Documents', 'Inline', 'Notes') : path.join(HOME, 'notes');
}

const DEFAULT_READER = 'a graduate student';

// The effective configuration: settings.json > config.json > defaults.
export function config() {
  const s = getSettings();
  const c = legacyConfig();
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');
  const onboarded = typeof s.onboarded === 'boolean' ? s.onboarded : LEGACY_INSTALL;
  const zdir = pick(s.zotero?.dir, c.zoteroDir);
  return {
    onboarded,
    model: pick(s.model, c.model, 'sonnet'),
    reader: pick(s.reader, c.reader, DEFAULT_READER),
    libraryDir: path.resolve(expandHome(pick(s.libraryDir, c.libraryDir, defaultLibraryDir()))),
    notesDir: path.resolve(expandHome(pick(s.notesDir, c.notesDir, defaultNotesDir()))),
    zotero: {
      // Old installs read ~/Zotero unless config.json says zotero:false; new
      // ones only once the reader turns it on.
      enabled: typeof s.zotero?.enabled === 'boolean' ? s.zotero.enabled : LEGACY_INSTALL ? c.zotero !== false : false,
      dir: zdir ? path.resolve(expandHome(zdir)) : null,
    },
    backend: s.ai && 'backend' in s.ai ? s.ai.backend ?? null : LEGACY_INSTALL ? 'cli' : null,
    claudeBin: s.ai?.claudeBin || null,
  };
}

// ---------------------------------------------------------------- secrets

export function getSecret(name) {
  return readJsonCached(SECRETS_FILE)?.[name] || null;
}

export function setSecret(name, value) {
  const cur = { ...(readJsonCached(SECRETS_FILE) || {}) };
  if (value == null || value === '') delete cur[name];
  else cur[name] = value;
  writeJsonAtomic(SECRETS_FILE, cur, 0o600);
  fileCache.delete(SECRETS_FILE);
}

export const keyHint = (k) => (k ? `…${String(k).slice(-4)}` : null);

// ---------------------------------------------------------------- Notion

// { token, parentPageId } or null. Settings win; the legacy data/notion.json
// is used until Notion is set up (or disconnected) in Settings.
export function notionConfig() {
  const s = getSettings().notion || {};
  if (s.disconnected) return null;
  const token = getSecret('notionToken');
  if (s.parentPageId && token) return { token, parentPageId: s.parentPageId };
  const legacy = readJsonCached(LEGACY_NOTION_FILE);
  return legacy?.token && legacy?.parentPageId ? { token: legacy.token, parentPageId: legacy.parentPageId } : null;
}

export function notionInfo() {
  const cfg = notionConfig();
  if (!cfg) return { configured: false, pageTitle: null, pageUrl: null };
  const s = getSettings().notion || {};
  const same = s.parentPageId === cfg.parentPageId;
  return {
    configured: true,
    pageTitle: same ? s.pageTitle || null : null,
    pageUrl: (same && s.pageUrl) || `https://www.notion.so/${String(cfg.parentPageId).replace(/-/g, '')}`,
  };
}
