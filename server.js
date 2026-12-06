// Inline — local PDF reading companion.
// Plain Node (no framework). Talks to Claude through the `claude` CLI (your
// Claude subscription) or, if chosen in Settings, the Anthropic API.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream';
import { loadZotero, collectionPath } from './zotero.js';
import { loadNotionConfig, syncPaper, verifyNotion } from './notion.js';
import { lookupReference } from './lookup.js';
import { sourceUrl, bibtex } from './cite.js';
import * as S from './settings.js';
import { makeUpdater } from './update.js';
import { detectClaude, detectZotero, claudeEnv, pickFolder, readZoteroPrefs, zoteroCacheDir } from './setup.js';

// Code lives in ROOT; everything Inline writes lives in HOME (INLINE_HOME, or
// this folder when it isn't set). The papers and notes folders come from settings.
const { ROOT, HOME, MODE } = S;
const PORT = Number(process.env.PORT || 8110);
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0'; } })();
const DATA_DIR = path.join(HOME, 'data');
fs.mkdirSync(path.join(HOME, 'cache'), { recursive: true });
const updater = makeUpdater({ version: VERSION, mode: MODE, cacheFile: path.join(HOME, 'cache', 'update.json') });
const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
const THREADS_DIR = path.join(DATA_DIR, 'threads');
const HIGHLIGHTS_DIR = path.join(DATA_DIR, 'highlights');
const MEMOS_DIR = path.join(DATA_DIR, 'memos');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const DB_FILE = path.join(DATA_DIR, 'library.json');
// Claude runs from a neutral folder so it doesn't pick up any CLAUDE.md files
// from your home directory or this project.
const CLAUDE_CWD = path.join(os.tmpdir(), 'inline-claude');

// The papers and notes folders are created when first written to, not here:
// a new install shouldn't make folders in ~/Documents before onboarding.
for (const d of [DATA_DIR, THUMBS_DIR, THREADS_DIR, HIGHLIGHTS_DIR, MEMOS_DIR, SESSIONS_DIR, CLAUDE_CWD]) {
  fs.mkdirSync(d, { recursive: true });
}

// ---- one writer per data home
//
// Two servers on the same data folder would overwrite each other's files, so a
// server takes data/server.lock before it reads or writes anything else, and
// exits (code 3) if another live Inline holds it. The Mac app then attaches to
// that one. A lock left by a crashed server is taken over.
const LOCK_FILE = path.join(DATA_DIR, 'server.lock');
const EXIT_LOCKED = 3;
let ownsLock = false;

function lockHolderAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  // The pid could have been reused by an unrelated program after a crash.
  try {
    const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
    return /server\.js/.test(cmd);
  } catch { return false; }
}

function acquireLock() {
  const mine = { pid: process.pid, port: PORT, version: VERSION, startedAt: Date.now() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(LOCK_FILE, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      ownsLock = true;
      return null;
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let other = null;
    try { other = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch {}
    if (other && lockHolderAlive(other.pid)) return other;
    // Stale: move it aside first, so two servers starting together can't both take over.
    const aside = `${LOCK_FILE}.${process.pid}.stale`;
    try { fs.renameSync(LOCK_FILE, aside); fs.unlinkSync(aside); } catch {}
  }
  return { pid: null };
}

function releaseLock() {
  if (!ownsLock) return;
  ownsLock = false;
  try {
    if (JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

{
  const holder = acquireLock();
  if (holder) {
    console.error(`Another Inline${holder.pid ? ` (pid ${holder.pid}${holder.port ? `, port ${holder.port}` : ''})` : ''} is already using the data folder ${HOME}. Not starting a second one.`);
    console.error(`INLINE_LOCKED ${JSON.stringify(holder)}`);
    process.exit(EXIT_LOCKED);
  }
  process.on('exit', releaseLock);
}

const libraryDir = () => S.config().libraryDir;
const notesDir = () => S.config().notesDir;
const loadConfig = () => S.config();
const tildify = (p) => (p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);

function claudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const saved = S.config().claudeBin;
  if (saved && fs.existsSync(saved)) return saved;
  const local = path.join(os.homedir(), '.local', 'bin', 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

// ---------------------------------------------------------------- library db

let db = { papers: {} };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!isObject(db) || !isObject(db.papers) || !Object.values(db.papers).every(isObject)) {
    throw new Error('Invalid paper records');
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Cannot read the library database. The existing file was left untouched.', { cause: error });
}

let saveTimer = null;
function saveDbNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDbNow, 150);
}

const idFor = (rel) => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12);
const isZoteroId = (id) => /^z\d+-[A-Z0-9]+$/.test(id);

// ---- local files: the papers folder and its subfolders, read in place
//
// Records are never deleted when a file disappears: they're marked `missing`
// and hidden, and come back (with their highlights and notes) when the file
// does. Renames and moves in Finder keep the record: files are matched by
// path, then by inode (APFS keeps it across renames/moves), then by a
// fingerprint (size + first 64 KB) among records whose file went missing.

let localFolders = [];
let localOnline = false; // false when the papers folder doesn't exist (renamed, unmounted…)

const WALK_MAX_DEPTH = 8;
const WALK_MAX_FILES = 5000;
const WALK_SKIP = new Set(['node_modules', 'Library', '__pycache__', '$RECYCLE.BIN', 'System Volume Information']);
let walkCache = null; // { dir, at, result }
const invalidateWalk = () => { walkCache = null; };

function walkLocal(root) {
  if (walkCache && walkCache.dir === root && Date.now() - walkCache.at < 3000) return walkCache.result;
  let st;
  try { st = fs.statSync(root); } catch { st = null; }
  if (!st?.isDirectory()) { walkCache = { dir: root, at: Date.now(), result: null }; return null; }
  const z = loadConfig().zotero;
  const skipAbs = new Set([path.resolve(z.dir || path.join(os.homedir(), 'Zotero')), DATA_DIR, path.join(HOME, 'cache')]);
  const out = { folders: [], files: [] };
  const walk = (dir, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.files.length >= WALK_MAX_FILES) return;
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (WALK_SKIP.has(e.name) || /\.app$/i.test(e.name) || skipAbs.has(abs) || depth >= WALK_MAX_DEPTH) continue;
        out.folders.push(r);
        walk(abs, r, depth + 1);
      } else if ((e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.pdf')) {
        try {
          const fst = fs.statSync(abs);
          if (fst.isFile()) out.files.push({ rel: r, dev: fst.dev, ino: fst.ino, size: fst.size, mtimeMs: fst.mtimeMs });
        } catch {}
      }
    }
  };
  walk(root, '', 0);
  walkCache = { dir: root, at: Date.now(), result: out };
  return out;
}

// sha1 of the size and the first 64 KB: survives a copy to another disk.
function fingerprint(abs, size) {
  try {
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(65536, size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return crypto.createHash('sha1').update(`${size}:`).update(buf).digest('hex');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function syncLibrary() {
  const root = libraryDir();
  const w = walkLocal(root);
  if (!w) {
    // No papers folder: hide local papers but leave their records alone.
    localFolders = [];
    localOnline = false;
    return;
  }
  localOnline = true;
  localFolders = w.folders;
  const locals = Object.values(db.papers).filter((p) => p.source !== 'zotero' && p.file);
  const byPath = new Map(locals.map((p) => [p.file, p]));
  const byInode = new Map(locals.filter((p) => p.ino != null).map((p) => [`${p.dev}:${p.ino}`, p]));
  const seen = new Set();
  let changed = false;
  const attach = (p, f, fp) => {
    if (p.file !== f.rel) {
      if (p.notesFile) p.legacyNoteSource ||= noteSource(p);
      p.file = f.rel;
      changed = true;
    }
    if (p.size !== f.size || p.mtimeMs !== f.mtimeMs) {
      if (p.size !== f.size) p.fp = fp || null; // contents changed; refresh lazily
      Object.assign(p, { size: f.size, mtimeMs: f.mtimeMs });
      changed = true;
    }
    if (fp && p.fp !== fp) { p.fp = fp; changed = true; }
    if (p.dev !== f.dev || p.ino !== f.ino) { Object.assign(p, { dev: f.dev, ino: f.ino }); changed = true; }
    if (p.missing) { delete p.missing; changed = true; }
    if (p.hiddenMissing) { delete p.hiddenMissing; changed = true; }
    if (p.source !== 'local') { p.source = 'local'; changed = true; }
    seen.add(p.id);
  };
  // 1. same path
  let rest = [];
  for (const f of w.files) {
    const p = byPath.get(f.rel);
    if (p && !seen.has(p.id)) attach(p, f); else rest.push(f);
  }
  // 2. same inode (renamed or moved within the disk)
  const rest2 = [];
  for (const f of rest) {
    const p = byInode.get(`${f.dev}:${f.ino}`);
    if (p && !seen.has(p.id)) attach(p, f); else rest2.push(f);
  }
  // 3. same fingerprint, among records whose file is gone; else a new record
  for (const f of rest2) {
    const fp = fingerprint(path.join(root, f.rel), f.size);
    const p = fp && locals.find((x) => !seen.has(x.id) && x.fp === fp && x.size === f.size);
    if (p) { attach(p, f, fp); continue; }
    let id = idFor(f.rel);
    while (db.papers[id]) id = crypto.randomBytes(6).toString('hex');
    const base = path.basename(f.rel).replace(/\.pdf$/i, '');
    // Zotero-style names: "Author et al. - 2024 - Title.pdf"
    const z = base.match(/^(.+?) - (?:(\d{4}) - )?(.{8,})$/);
    const rec = db.papers[id] = {
      id,
      file: f.rel,
      title: z ? z[3].trim() : base.replace(/[_-]+/g, ' '),
      titleSource: z ? 'zotero' : 'filename',
      authors: z ? z[1].trim() + (z[2] ? ` · ${z[2]}` : '') : '',
      addedAt: Date.now(),
      lastOpened: null,
      page: 1,
      numPages: null,
      notesFile: null,
      source: 'local',
    };
    locals.push(rec);
    attach(rec, f, fp);
    changed = true;
  }
  for (const p of locals) {
    if (!seen.has(p.id) && !p.missing) { p.missing = true; changed = true; }
  }
  if (changed) saveDb();
}

const localVisible = (p) => p.source === 'local' && !p.missing && localOnline;
// In the Library, a paper whose PDF moved out of the papers folder stays listed
// as "File not found" (with its notes) until it comes back or the user hides it.
const localListed = (p) => p.source === 'local' && localOnline && !(p.missing && p.hiddenMissing);
// The folder a local paper is listed in: its own, or the top level if that folder is gone too.
function localDirOf(p) {
  const d = path.dirname(p.file);
  return d === '.' || localFolders.includes(d) ? d : '.';
}

// ---- unified paper access (local files + Zotero)

function zotero() {
  const z = loadConfig().zotero;
  if (!z.enabled) return null;
  try {
    return loadZotero({ zoteroDir: z.dir || readZoteroPrefs().dataDir || undefined, cacheDir: zoteroCacheDir(), baseAttachmentPath: readZoteroPrefs().baseAttachmentPath });
  } catch (e) { console.warn('Zotero unavailable:', e.message); return null; }
}
const zoteroDirNow = () => { const z = loadConfig().zotero; return z.dir || readZoteroPrefs().dataDir || path.join(os.homedir(), 'Zotero'); };

function getPaper(id) {
  if (isZoteroId(id)) {
    const meta = zotero()?.byId.get(id);
    if (!meta) return null;
    return { page: 1, numPages: null, lastOpened: null, notesFile: null, ...meta, ...(db.papers[id] || {}), id, source: 'zotero', file: meta.file };
  }
  const p = db.papers[id];
  return p && p.source !== 'zotero' ? p : null;
}

// Writable record for a paper (Zotero papers only store reading state here).
function recordFor(id) {
  if (isZoteroId(id)) return (db.papers[id] ||= { id, source: 'zotero' });
  return db.papers[id];
}

const pdfPath = (p) => (p.source === 'zotero' ? p.file : safeJoin(libraryDir(), p.file));

function allPapers() {
  const local = Object.values(db.papers).filter(localListed);
  const z = zotero();
  return [...local, ...(z ? z.papers.map((m) => getPaper(m.id)) : [])];
}

function folderOf(p) {
  if (p.source === 'zotero') return p.collections?.[0] || `z:${p.libraryID}`;
  const d = path.dirname(p.file);
  return d === '.' ? 'local' : `local:${d}`;
}

function paperView(p) {
  const notesPath = p.notesFile ? path.join(notesDir(), p.notesFile) : null;
  let noteCount = 0;
  if (notesPath && fs.existsSync(notesPath)) {
    noteCount = (fs.readFileSync(notesPath, 'utf8').match(/^## /gm) || []).length;
  }
  const { abstract, authorList, bib, creators, dev, ino, fp, mtimeMs, ...rest } = p;
  return {
    ...rest,
    page: isPageCount(p.page) ? p.page : 1,
    numPages: isPageCount(p.numPages) ? p.numPages : null,
    sourceUrl: sourceUrl(p),
    file: p.source === 'zotero' ? path.basename(p.file) : p.file,
    folder: folderOf(p),
    hasThumb: fs.existsSync(path.join(THUMBS_DIR, p.id + '.png')),
    noteCount,
    notesPath: notesPath && fs.existsSync(notesPath) ? notesPath : null,
  };
}

// ---- folder tree

function tree() {
  const z = zotero();
  const papers = allPapers();
  const local = papers.filter((p) => p.source === 'local');
  const nodes = [
    { id: 'recent', name: 'Recently read', kind: 'special', parent: null, count: papers.filter((p) => p.lastOpened).length },
    { id: 'local', name: 'Local files', kind: 'local-root', parent: null, count: local.length },
  ];
  for (const f of localFolders) {
    nodes.push({
      id: `local:${f}`, name: path.basename(f), kind: 'local',
      parent: f.includes('/') ? `local:${path.dirname(f)}` : 'local',
      count: local.filter((p) => p.file.startsWith(f + '/')).length,
    });
  }
  if (z) {
    for (const lib of z.libraries) {
      const n = z.papers.filter((p) => p.libraryID === lib.libraryID).length;
      if (!n) continue;
      nodes.push({ id: `z:${lib.libraryID}`, name: lib.name, kind: 'zotero-root', parent: null, count: n, groupID: lib.groupID });
      for (const c of z.collections.filter((c) => c.libraryID === lib.libraryID)) {
        nodes.push({ id: c.id, name: c.name, kind: 'collection', parent: c.parent, count: c.count });
      }
      const unfiled = z.papers.filter((p) => p.libraryID === lib.libraryID && !p.collections.length).length;
      if (unfiled) nodes.push({ id: `z:${lib.libraryID}:unfiled`, name: 'Unfiled', kind: 'unfiled', parent: `z:${lib.libraryID}`, count: unfiled });
    }
  }
  return { nodes, zotero: z ? { dir: z.dir, papers: z.papers.length } : null, libraryDir: libraryDir(), notesDir: notesDir() };
}

function crumbsFor(nodeId, nodes) {
  const out = [];
  let n = nodes.find((x) => x.id === nodeId);
  while (n) {
    out.unshift({ id: n.id, name: n.name, kind: n.kind });
    n = nodes.find((x) => x.id === n.parent);
  }
  return out;
}

function listItems(node, q) {
  const { nodes } = tree();
  const papers = allPapers();
  let list, folders = [], crumbs;
  if (q) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    list = papers.filter((p) => {
      const hay = [p.title, p.authors, p.venue, (p.authorList || []).join(' '), p.year].join(' ').toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    crumbs = [{ id: 'search', name: `Search: “${q}”`, kind: 'special' }];
  } else if (node === 'recent') {
    list = papers.filter((p) => p.lastOpened).sort((a, b) => b.lastOpened - a.lastOpened).slice(0, 60);
  } else if (node === 'local' || node.startsWith('local:')) {
    const rel = node === 'local' ? '.' : node.slice(6);
    list = papers.filter((p) => p.source === 'local' && localDirOf(p) === rel);
  } else if (/^z:\d+$/.test(node)) {
    const lib = Number(node.slice(2));
    list = papers.filter((p) => p.source === 'zotero' && p.libraryID === lib);
  } else if (/^z:\d+:unfiled$/.test(node)) {
    const lib = Number(node.split(':')[1]);
    list = papers.filter((p) => p.source === 'zotero' && p.libraryID === lib && !p.collections.length);
  } else if (/^z:\d+:/.test(node)) {
    // Include papers from subcollections too, so the view matches the count.
    const ids = new Set([node]);
    for (let grew = true; grew;) {
      grew = false;
      for (const n of nodes) if (ids.has(n.parent) && !ids.has(n.id)) { ids.add(n.id); grew = true; }
    }
    list = papers.filter((p) => p.source === 'zotero' && p.collections.some((c) => ids.has(c)));
  } else {
    list = [];
  }
  if (!q) {
    folders = nodes.filter((n) => n.parent === node && node !== 'recent').sort((a, b) => (a.kind === 'unfiled') - (b.kind === 'unfiled') || a.name.localeCompare(b.name));
    crumbs = crumbsFor(node, nodes);
  }
  return { node, crumbs, folders, papers: list.map(paperView) };
}

// ---- notes live in notes/, mirroring the folder or collection the paper is in

const seg = (s) => String(s).replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 90) || 'untitled';

function notesFileFor(p) {
  let dir;
  if (p.source === 'zotero') {
    const z = zotero();
    const lib = z?.libraries.find((l) => l.libraryID === p.libraryID);
    const coll = p.collections?.[0];
    dir = ['Zotero', seg(lib?.name || 'Library'), ...(coll ? collectionPath(z, coll).map(seg) : ['Unfiled'])].join('/');
  } else {
    const d = path.dirname(p.file);
    dir = d === '.' ? '' : d;
  }
  const taken = new Set(Object.values(db.papers).map((x) => x.notesFile).filter(Boolean));
  let name = path.posix.join(dir, seg(p.title) + '.md');
  for (let i = 2; taken.has(name) || fs.existsSync(path.join(notesDir(), name)); i++) {
    name = path.posix.join(dir, `${seg(p.title)} (${i}).md`);
  }
  return name;
}

// ---------------------------------------------------------------- http utils

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.pdf': 'application/pdf',
  '.map': 'application/json', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
  '.md': 'text/markdown; charset=utf-8',
};

// Only these parts of node_modules are served to the browser.
const VENDOR = {
  '/vendor/pdfjs/build/': path.join(ROOT, 'node_modules/pdfjs-dist/build/'),
  '/vendor/pdfjs/legacy/build/': path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/'),
  '/vendor/pdfjs/legacy/web/': path.join(ROOT, 'node_modules/pdfjs-dist/legacy/web/'),
  '/vendor/pdfjs/web/': path.join(ROOT, 'node_modules/pdfjs-dist/web/'),
  '/vendor/pdfjs/cmaps/': path.join(ROOT, 'node_modules/pdfjs-dist/cmaps/'),
  '/vendor/pdfjs/standard_fonts/': path.join(ROOT, 'node_modules/pdfjs-dist/standard_fonts/'),
  '/vendor/katex/': path.join(ROOT, 'node_modules/katex/dist/'),
};
const VENDOR_FILES = {
  '/vendor/marked.js': path.join(ROOT, 'node_modules/marked/lib/marked.esm.js'),
  '/vendor/purify.js': path.join(ROOT, 'node_modules/dompurify/dist/purify.es.mjs'),
};

// Opens the file once and streams from that descriptor, so a file deleted or a
// drive ejected mid-request ends this response instead of crashing the server.
function sendFile(res, file, extraHeaders = {}) {
  fs.open(file, 'r', (err, fd) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    fs.fstat(fd, (err2, st) => {
      if (err2 || !st.isFile()) {
        fs.close(fd, () => {});
        return sendJson(res, 404, { error: 'not found' });
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
        ...extraHeaders,
      });
      if (!st.size) { fs.close(fd, () => {}); return res.end(); }
      const stream = fs.createReadStream(null, { fd, start: 0, end: st.size - 1, autoClose: true });
      pipeline(stream, res, (e) => {
        if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn(`[file] ${path.basename(file)}: ${e.message}`);
      });
    });
  });
}

// `open <file>` with the default app. Resolves to an error message, or null.
function openWithSystem(file) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile('/usr/bin/open', [file], { timeout: 15000 }, (error, _out, stderr) => {
        resolve(error ? (String(stderr || '').trim() || error.message) : null);
      });
    } catch (error) { return resolve(error.message); }
    child.on('error', (error) => resolve(error.message));
  });
}

function sendJson(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req, limit = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJson = async (req) => JSON.parse((await readBody(req, 10 * 1024 * 1024)).toString('utf8') || '{}');

// base + rel, or null if the result would escape base ("../", or a sibling
// folder that merely shares base's name as a prefix).
function safeJoin(base, rel) {
  const b = path.resolve(base);
  const p = path.normalize(path.join(b, rel));
  return p === b || p.startsWith(b + path.sep) ? p : null;
}

// ---------------------------------------------------------------- prompts

// "a Data Science master's student…" is used as written; a bare field from
// onboarding ("Sociology") becomes "a student or researcher in Sociology".
function readerPhrase(r) {
  r = String(r || '').trim().replace(/[.\s]+$/, '');
  if (!r) return 'a graduate student';
  if (/^(a|an|the|someone|my|i)\b/i.test(r) || /\b(student|researcher|professor|phd|postdoc|scientist|engineer|reader|lecturer)\b/i.test(r)) return r;
  return `a student or researcher in ${r}`;
}

function systemPrompt(cfg) {
  return `You are a reading companion built into a PDF reader. The reader is ${readerPhrase(cfg.reader)}. They are reading an academic paper and have selected something they want help with.

How to answer:
- Answer directly. No preamble, no "Great question", no restating the request.
- Ground the answer in the paper: use the provided page text to say how *this* paper uses a term or what role a passage plays. If the paper uses a term differently from standard usage, say so.
- Plain, precise language. Unpack jargon and notation. A small concrete example helps more than a paraphrase.
- Use Markdown sparingly (short paragraphs, the occasional list or bold term). Write math as LaTeX: $...$ inline, $$...$$ for display.
- Never invent papers, authors, results or quotes. If you're working from general knowledge rather than the provided text, say so briefly. If you don't know, say that.`;
}

const clip = (s, n) => (!s ? '' : s.length > n ? s.slice(0, n) + ' […]' : s);

function buildPrompt(b, lookup, paper) {
  const ctx = b.context || {};
  const head = [
    `PAPER: ${ctx.title || paper?.title || 'Unknown title'}`,
    paper?.authorList?.length ? `AUTHORS: ${paper.authorList.slice(0, 12).join(', ')}` : '',
    paper?.year || paper?.venue ? `PUBLISHED: ${[paper.venue, paper.year].filter(Boolean).join(', ')}` : '',
    paper?.abstract ? `\nABSTRACT (from the reader's Zotero library):\n"""\n${clip(paper.abstract, 3000)}\n"""` : '',
    ctx.firstPage ? `\nOPENING OF THE PAPER (title/abstract area):\n"""\n${clip(ctx.firstPage, 2500)}\n"""` : '',
    ctx.fullText
      ? (b.typed
        ? '\nThe full text of the paper, with [page N] markers, is in your instructions above. Search it for the subject below.'
        : '\nThe full text of the paper is in your instructions above. Use it for context (how terms were introduced, where the argument goes), but focus on the selection below.')
      : '',
    ctx.pageText ? `\n${b.typed ? 'THE PAGE THE READER IS CURRENTLY ON' : 'TEXT AROUND THE SELECTION'} (page ${ctx.pageNum}):\n"""\n${clip(ctx.pageText, 9000)}\n"""` : '',
  ].join('\n');
  // Typed with /d, /e or /r in the ask box instead of selected in the paper.
  const TYPED_LABEL = { define: 'TERM THE READER TYPED (not selected in the paper)', explain: 'WHAT THE READER WANTS EXPLAINED (typed, not selected in the paper)', cite: 'REFERENCE THE READER ASKED ABOUT (typed, e.g. an author and year, or a reference number)' };
  const sel = b.typed
    ? `${TYPED_LABEL[b.mode] || 'TYPED BY THE READER'}:\n"""\n${clip(b.selection, 1000)}\n"""`
    : `SELECTED TEXT (page ${ctx.pageNum ?? '?'}):\n"""\n${clip(b.selection, 4000)}\n"""`;

  switch (b.mode) {
    case 'define':
      if (b.typed) return `${head}\n\n${sel}\n\nThe reader typed this term instead of selecting it, so first check the paper. If the paper uses it, say where (pages, like "used on p. 3 and p. 7") and give its meaning as used here (1–3 sentences), then the broader/standard meaning if it differs, and a tiny example if it helps. If the paper doesn't use it, say that plainly, give the general meaning, and name the closest related concept the paper does use (with its page). Keep it under ~200 words.`;
      return `${head}\n\n${sel}\n\nThe reader wants to know what this term or phrase means. Give its meaning as used in this paper first (1–3 sentences), then the broader/standard meaning if it differs or adds something, and a tiny example if it helps. Keep it under ~150 words.`;
    case 'explain':
      if (b.typed) return `${head}\n\n${sel}\n\nThe reader wants this explained in the context of this paper. Teach it: build the idea up step by step in plain language, unpack any notation, add a concrete example, and connect it to where it shows up in the paper (cite pages like (p. 7)). If the paper doesn't discuss it, say so, explain it generally, and relate it to what the paper is about. Aim for 150–350 words.`;
      return `${head}\n\n${sel}\n\nThe reader doesn't fully understand this passage. Explain it in plain language: walk through what it says step by step, unpack any notation or jargon, and say what role it plays in the paper's argument. If it's abstract, add a concrete example. Aim for 150–350 words.`;
    case 'cite': {
      const r = b.reference || {};
      const metaText = (m) => m
        ? `Metadata (from ${m.source}):\n  Title: ${m.title}\n  Authors: ${m.authors.slice(0, 8).join(', ')}${m.authors.length > 8 ? ', et al.' : ''}\n  Year: ${m.year ?? '?'}\n  Venue: ${m.venue || '?'}\n  Abstract: ${m.abstract ? clip(m.abstract, 2500) : '(no abstract available)'}`
        : 'Metadata: none found.';
      const works = (r.entries || []).length
        ? r.entries.map((e, i) => `REFERENCED WORK ${i + 1}\nEntry in this paper's reference list: ${clip(e, 800)}\n${metaText(lookup?.[i])}`).join('\n\n')
        : r.section
          ? `No entry could be matched automatically. Here is the paper's reference list — identify which entry (or entries) the selection refers to:\n"""\n${clip(r.section, 14000)}\n"""`
          : 'The reference list could not be extracted from this PDF.';
      return `${head}\n\n${sel}\n\n${works}\n\nThe reader wants to know what the referenced work is actually about. Structure your answer as:\n**What it is** — one line: authors, year, title.\n**What it's about** — its question, approach and main finding (3–6 sentences). Base this on the abstract when given; if you're relying on general knowledge, say so, and if you don't recognise the work, say that rather than guessing.\n**Why it's cited here** — ${b.typed ? 'find where this paper cites it (give the page) and' : 'based on the sentence around the citation,'} what this paper is using it for (1–3 sentences).\nIf several works are cited together, cover each briefly.`;
    }
    case 'ask':
      return `${head}\n\n${sel}\n\nQUESTION ABOUT THE SELECTION:\n${b.question}`;
    case 'paper':
    default:
      if (ctx.fullText) {
        const meta = [
          `PAPER: ${ctx.title || paper?.title || 'Unknown title'}`,
          paper?.authorList?.length ? `AUTHORS: ${paper.authorList.slice(0, 12).join(', ')}` : '',
          paper?.year || paper?.venue ? `PUBLISHED: ${[paper.venue, paper.year].filter(Boolean).join(', ')}` : '',
        ].filter(Boolean).join('\n');
        return `${meta}\n\nThe full text of the paper is in your instructions above. The reader is currently on page ${ctx.pageNum ?? '?'}.\n\nQUESTION ABOUT THE PAPER:\n${b.question}\n\nAnswer from the paper's text. When you point to something specific, cite the page like (p. 7).`;
      }
      return `${head}\n\nQUESTION ABOUT THE PAPER (the reader is currently on page ${ctx.pageNum ?? '?'}):\n${b.question}`;
  }
}

// ---------------------------------------------------------------- claude bridge

const MODELS = ['opus', 'sonnet', 'haiku'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// PDF text can contain NUL and other control characters, which can't be passed
// as a command-line argument (and mean nothing to Claude anyway).
const stripControl = (t) => t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

const WEB_TOOLS = 'WebSearch,WebFetch';
const WEB_NOTE = `\n\nWEB SEARCH IS AVAILABLE. Search only when it's worth it: when you're not confident, or when the answer may have changed recently (an author's latest work, newest related papers, current state of a dataset or tool). If you already know something well-established (a classic paper, a standard method, a well-known critique), answer directly without searching. Don't narrate your searching; just answer. If you did search, end with a short "Sources" list of the links you relied on.`;

function runClaude({ prompt, sessionId, model, effort, paperText, web, onDelta, onSession, onTool, onDone, onError }) {
  const cfg = loadConfig();
  if (paperText) paperText = stripControl(paperText);
  prompt = stripControl(prompt);
  const args = [
    '-p',
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', web ? WEB_TOOLS : '',
    ...(web ? ['--allowedTools', WEB_TOOLS] : []),
    '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands',
    // The paper lives in the system prompt: it's identical for every question about
    // this paper, so Claude can reuse it from cache instead of re-reading it.
    '--system-prompt', systemPrompt(cfg) + (web ? WEB_NOTE : '') + (paperText ? `\n\nTHE PAPER THE READER HAS OPEN (full text extracted from the PDF, with [page N] markers):\n"""\n${paperText}\n"""` : ''),
    '--model', MODELS.includes(model) ? model : cfg.model,
    ...(EFFORTS.includes(effort) ? ['--effort', effort] : []),
  ];
  if (sessionId) args.push('--resume', sessionId);
  const bin = claudeBin();
  const child = spawn(bin, args, { cwd: CLAUDE_CWD, env: claudeEnv(bin), stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let stderr = '';
  let finished = false;
  let gotText = false;
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) onSession(ev.session_id);
      else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_start' && ev.event.content_block?.type === 'tool_use') {
        onTool?.(ev.event.content_block.name);
      }
      else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
        gotText = true;
        onDelta(ev.event.delta.text);
      } else if (ev.type === 'result') {
        finished = true;
        const u = ev.usage || {};
        console.log(`[usage] ${new Date().toISOString()} new=${u.input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0} out=${u.output_tokens ?? 0}`);
        if (ev.is_error) onError(ev.result || 'Claude returned an error');
        else {
          if (!gotText && ev.result) onDelta(ev.result);
          onDone({
            input: u.input_tokens ?? 0,
            cacheWrite: u.cache_creation_input_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0,
            output: u.output_tokens ?? 0,
            searches: u.server_tool_use?.web_search_requests ?? 0,
          });
        }
      }
    }
  });
  child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
  child.on('error', (e) => {
    finished = true;
    onError(e.code === 'ENOENT' ? 'Could not find the `claude` CLI. Install Claude Code, then check it in Settings.' : e.message, e.code === 'ENOENT' ? 'claude_not_found' : undefined);
  });
  child.on('close', (code) => {
    if (!finished) onError(stderr.trim() || `claude exited with code ${code}`);
  });
  child.stdin.on('error', (e) => console.warn('[claude] stdin:', e.message)); // e.g. EPIPE if it exits early
  child.stdin.end(prompt);
  return () => { if (!finished) child.kill('SIGTERM'); };
}

async function handleAsk(req, res) {
  const b = await readJson(req);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let closed = false;
  let kill = () => {};
  res.on('close', () => { closed = true; kill(); });

  // Which Claude answers: the Claude Code CLI or the API (key in secrets.json).
  const backend = loadConfig().backend;
  const apiKey = backend === 'api' ? S.getSecret('anthropicApiKey') : null;
  if (!backend || (backend === 'api' && !apiKey)) {
    send('error', { message: 'Set up Claude in Settings', code: 'no_backend' });
    return res.end();
  }
  // A follow-up has to go to the backend that started the thread.
  if (b.sessionId && String(b.sessionId).startsWith('api_') !== (backend === 'api')) {
    send('error', { message: 'This thread was started with a different Claude setup. Ask it as a new question.', code: 'session_backend_mismatch' });
    return res.end();
  }

  let prompt;
  if (b.sessionId) {
    // Follow-up inside an existing thread: Claude already has the context.
    prompt = b.question;
  } else {
    let lookups = [];
    if (b.mode === 'cite') {
      const entries = b.reference?.entries?.length ? b.reference.entries.slice(0, 5) : b.reference?.selectionIsEntry ? [b.selection] : [];
      b.reference = { ...b.reference, entries };
      if (entries.length) {
        send('status', { text: entries.length > 1 ? `Looking up ${entries.length} references…` : 'Looking up the reference…' });
        lookups = await Promise.all(entries.map((e) => lookupReference(e)));
        if (closed) return;
        send('lookup', lookups);
        send('status', { text: lookups.some(Boolean) ? 'Found it. Reading…' : 'No metadata found — asking Claude…' });
      } else {
        send('status', { text: 'Matching the citation…' });
      }
    }
    prompt = buildPrompt(b, lookups, b.paperId ? getPaper(b.paperId) : null);
  }

  const callbacks = {
    onSession: (id) => send('session', { id }),
    // Any text before a search is narration ("Let me look that up"): drop it.
    onTool: (name) => {
      send('restart', {});
      send('status', { text: name === 'WebFetch' ? 'Reading a page…' : 'Searching the web…' });
    },
    onDelta: (text) => send('delta', { text }),
    onDone: (usage) => { send('usage', usage); send('done', {}); res.end(); },
    onError: (msg, code) => { send('error', code ? { message: msg, code } : { message: msg }); res.end(); },
  };
  const common = { prompt, sessionId: b.sessionId, model: b.model, effort: b.effort, paperText: b.context?.fullText || null, web: !!b.web };

  if (backend === 'api') {
    let mod;
    try { mod = await import('./anthropic.js'); } catch (e) {
      return callbacks.onError(`The API backend isn't available: ${e.message}`, 'api_unavailable');
    }
    if (closed) return;
    const cfg = loadConfig();
    const model = MODELS.includes(b.model) ? b.model : cfg.model;
    kill = mod.runAnthropic({
      ...common,
      ...callbacks,
      apiKey,
      sessionsDir: SESSIONS_DIR,
      system: systemPrompt(cfg) + (common.web ? WEB_NOTE : ''),
      paperText: common.paperText ? stripControl(common.paperText) : null,
      prompt: stripControl(prompt),
      model,
      effort: EFFORTS.includes(b.effort) ? b.effort : undefined,
    }) || (() => {});
    return;
  }
  kill = runClaude({ ...common, ...callbacks });
}

// ---------------------------------------------------------------- saved annotations

const SAVED_LISTS = { threads: THREADS_DIR, highlights: HIGHLIGHTS_DIR, memos: MEMOS_DIR };
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const isString = (value) => typeof value === 'string';
const optionalString = (value) => value == null || isString(value);
const isPage = (value) => Number.isSafeInteger(value) && value > 0;
const optionalTimestamp = (value) => value == null || Number.isFinite(value);
// Paper fields the reader may PATCH. Page numbers and counts are bounded integers.
const MAX_PAGES = 100000;
const isPageCount = (value) => isPage(value) && value <= MAX_PAGES;
function validPaperField(key, value) {
  if (key === 'page' || key === 'numPages') return isPageCount(value);
  if (key === 'lastOpened') return value === null || (Number.isFinite(value) && value >= 0);
  if (key === 'title') return isString(value) && value.trim().length > 0 && value.length <= 1000;
  if (key === 'authors') return isString(value) && value.length <= 2000;
  if (key === 'titleSource') return ['filename', 'pdf', 'zotero', 'user'].includes(value);
  return false;
}
const validReference = (entry) => isObject(entry) && isString(entry.title) &&
  (entry.authors == null || (Array.isArray(entry.authors) && entry.authors.every(isString)));
const validLookup = (value) => value == null || (Array.isArray(value)
  ? value.every((entry) => entry == null || validReference(entry)) : validReference(value));

function validSavedList(kind, list) {
  if (!Array.isArray(list)) return false;
  const ids = new Set();
  return list.every((item) => {
    if (!isObject(item) || !isString(item.id) || !item.id || ids.has(item.id) ||
        !optionalTimestamp(item.createdAt) || !(item.page == null || isPage(item.page))) return false;
    ids.add(item.id);
    if (kind === 'memos') return isString(item.text) && optionalTimestamp(item.updatedAt);
    if (kind === 'highlights') {
      return isPage(item.page) && isString(item.text) && optionalString(item.note) &&
        Array.isArray(item.rects) && item.rects.length > 0 && item.rects.every((rect) =>
          isObject(rect) && isPage(rect.page) && [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite));
    }
    return optionalString(item.selection) && optionalString(item.mode) && validLookup(item.lookup) &&
      Array.isArray(item.exchanges) && item.exchanges.every((exchange) =>
        isObject(exchange) && optionalString(exchange.q) && optionalString(exchange.a));
  });
}

function savedListFile(kind, id) {
  return path.join(SAVED_LISTS[kind], id + '.json');
}

function readSavedList(kind, id) {
  let content;
  try { content = fs.readFileSync(savedListFile(kind, id), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Couldn't read the saved ${kind}.`, { cause: error });
  }
  let list;
  try { list = JSON.parse(content); } catch {}
  if (!validSavedList(kind, list)) throw new Error(`The saved ${kind} are corrupt. They were left untouched.`);
  return list;
}

// ---------------------------------------------------------------- notes file

function noteSource(paper) {
  if (paper.source !== 'zotero') return 'Source: `' + tildify(path.join(libraryDir(), paper.file)) + '`';
  const group = zotero()?.libraries.find((l) => l.libraryID === paper.libraryID)?.groupID;
  return `Zotero: [open item](zotero://select/${group ? `groups/${group}` : 'library'}/items/${paper.key})`;
}

function notesPathFor(relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) ||
      relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Invalid notes filename');
  }
  let file = notesDir();
  for (const part of relative.split('/')) {
    file = path.join(file, part);
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error('Notes paths cannot use symbolic links');
  }
  return file;
}

const noteOwner = (paper) => `<!-- inline:paper:${paper.id} -->`;

function readOwnedNotes(paper) {
  const name = recordFor(paper.id)?.notesFile;
  if (!name) return null;
  const file = notesPathFor(name);
  let markdown;
  try { markdown = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const claimedByAnother = Object.entries(db.papers).some(([id, rec]) => id !== paper.id && rec.notesFile === name);
  const marker = markdown.match(/^<!-- inline:paper:[\w-]+ -->/);
  const headerEnd = firstSectionAt(markdown);
  const header = markdown.slice(0, headerEnd < 0 ? undefined : headerEnd);
  const source = noteSource(paper);
  const legacyOwner = header.split(/\r?\n/).some((line) =>
    line === source || (paper.source === 'zotero' && line.startsWith(source + ' · DOI: ')) ||
    (paper.source === 'local' && line === recordFor(paper.id).legacyNoteSource));
  if (claimedByAnother || !(marker ? marker[0] === noteOwner(paper) : legacyOwner)) {
    throw new Error('The existing Markdown file could not be verified as belonging to this paper. It was left untouched.');
  }
  return { file, markdown };
}

function ensureNotesFile(paper) {
  const rec = recordFor(paper.id);
  const existing = readOwnedNotes(paper);
  if (existing) return existing;
  const byline = paper.authorList?.length ? paper.authorList.join(', ') + (paper.year ? ` (${paper.year})` : '') : paper.authors;
  const doi = paper.source === 'zotero' && paper.doi ? ` · DOI: [${paper.doi}](https://doi.org/${paper.doi})` : '';
  const markdown = `${noteOwner(paper)}\n# ${paper.title}\n\n${byline ? `_${byline}_\n\n` : ''}${noteSource(paper)}${doi}\n\n`;
  for (;;) {
    const name = rec.notesFile || notesFileFor(paper);
    const file = notesPathFor(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, markdown, { flag: 'wx' }); }
    catch (error) {
      if (error.code === 'EEXIST' && !rec.notesFile) continue;
      throw error;
    }
    rec.notesFile = name;
    saveDbNow();
    return { file, markdown };
  }
}

function replaceNotesFile(file, markdown) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, markdown, { flag: 'wx', mode: fs.statSync(file).mode & 0o777 });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function withNoteOwner(paper, markdown) {
  const marker = noteOwner(paper);
  return markdown.startsWith(marker) ? markdown : marker + '\n' + markdown;
}

function migrateLegacyNotes() {
  for (const rec of Object.values(db.papers)) {
    if (!rec.notesFile) continue;
    try {
      const paper = getPaper(rec.id);
      const current = paper && readOwnedNotes(paper);
      if (!current) continue;
      const marked = withNoteOwner(paper, current.markdown);
      if (marked !== current.markdown) replaceNotesFile(current.file, marked);
    } catch (error) {
      console.warn('[notes] Could not verify or migrate notes for', rec.id, error.message);
    }
  }
}

function writeNotes(paper, current, markdown) {
  if (markdown === current.markdown) {
    const marked = withNoteOwner(paper, markdown);
    if (marked !== markdown) replaceNotesFile(current.file, marked);
    return;
  }
  // Journal the pending sync before replacing the local file, so an exit
  // immediately after writing the notes cannot strand the edit.
  const rec = recordFor(paper.id);
  const previous = rec.notionPending;
  const pending = queueNotionSync(paper.id);
  try {
    replaceNotesFile(current.file, withNoteOwner(paper, markdown));
  } catch (error) {
    if (pending) { rec.notionPending = previous; saveDbNow(); }
    throw error;
  }
  if (pending) armNotionSync(paper.id);
}

// Where the first section of a notes file starts: a section's marker comes
// before its "## " heading, so this never lands inside a managed section.
function firstSectionAt(md) {
  const cands = ['<!-- inline:notes -->', '<!-- inline:highlights -->', '<!-- inline:questions -->'].map((m) => md.indexOf(m)).filter((i) => i >= 0);
  const sec = md.indexOf('\n## ');
  if (sec >= 0) cands.push(sec + 1);
  return cands.length ? Math.min(...cands) : -1;
}

const HL_START = '<!-- inline:highlights -->';
const HL_END = '<!-- /inline:highlights -->';

// Keeps a "Highlights & notes" section at the top of the paper's notes file
// in sync with its highlights. Saved Claude answers stay below it, untouched.
// Zotero's own annotations on the paper's PDF (read-only), in reading order.
const zoteroAnnotationsFor = (paper) => (paper.source === 'zotero' ? zotero()?.annotations?.get(paper.id) || [] : []);

const ZOTERO_SUB = '### From Zotero';
const ZOTERO_KIND = { highlight: '', underline: ' · underline', note: ' · note' };

function syncHighlightsToNotes(paper, list, zann = zoteroAnnotationsFor(paper)) {
  const existing = readOwnedNotes(paper);
  if (!list.length && !zann.length && !existing) return null;
  const current = existing || ensureNotesFile(paper);
  let md = current.markdown;
  const items = [...list].sort((a, b) => a.page - b.page || (a.rects?.[0]?.y ?? 0) - (b.rects?.[0]?.y ?? 0));
  const quote = (t) => t.trim().split('\n').map((l) => '> ' + l).join('\n');
  // Annotations made in Zotero, below Inline's own (edited in Zotero, never here).
  const fromZotero = zann.length
    ? `${ZOTERO_SUB}\n\n` +
      zann.map((z) => `**p. ${z.pageIndex + 1}${ZOTERO_KIND[z.type] || ''}**\n\n${z.text ? quote(z.text) + '\n\n' : ''}${z.comment ? z.comment + '\n\n' : ''}`).join('')
    : '';
  const body = items.length || fromZotero
    ? `${HL_START}\n## Highlights & notes\n\n` +
      items.map((h) => `**p. ${h.page}**\n\n${quote(h.text)}\n\n${h.note?.trim() ? h.note.trim() + '\n\n' : ''}`).join('') +
      fromZotero +
      `${HL_END}`
    : '';
  const a = md.indexOf(HL_START), b = md.indexOf(HL_END);
  if (a >= 0 && b > a) {
    const rest = md.slice(b + HL_END.length);
    md = md.slice(0, a) + (body || '') + (body ? rest : rest.replace(/^\s*---\s*/, ''));
    if (!body) md = md.replace(/\n{3,}/g, '\n\n');
  } else if (body) {
    const notesEnd = md.indexOf(NOTES_END);
    if (notesEnd >= 0) {
      // Right below the "## Notes" section.
      const at = notesEnd + NOTES_END.length;
      md = md.slice(0, at) + '\n\n---\n\n' + body + md.slice(at);
    } else {
      const at = firstSectionAt(md);
      md = at >= 0
        ? md.slice(0, at) + body + '\n\n---\n\n' + md.slice(at)
        : md.trimEnd() + '\n\n' + body + '\n';
    }
  }
  writeNotes(paper, current, md);
  return current.file;
}

// Called when a Zotero paper is opened: if its Zotero annotations changed
// since the notes file was last written, rewrite the Highlights section (and
// sync it to Notion). Papers that are never opened are never touched.
const annotationsHash = (zann) => crypto.createHash('sha1')
  .update(JSON.stringify(zann.map((z) => [z.key, z.type, z.text, z.comment, z.pageIndex, z.sortIndex]))).digest('hex').slice(0, 16);

function refreshZoteroNotes(paper, zann) {
  const rec = recordFor(paper.id);
  const hash = zann.length ? annotationsHash(zann) : null;
  const existing = readOwnedNotes(paper);
  const inFile = existing?.markdown.includes(ZOTERO_SUB);
  if ((rec.zoteroHash || null) === hash && (!hash || inFile)) return;
  if (!hash && !inFile) { delete rec.zoteroHash; saveDb(); return; }
  const list = readSavedList('highlights', paper.id);
  syncHighlightsToNotes(paper, list, zann);
  if (hash) rec.zoteroHash = hash; else delete rec.zoteroHash;
  saveDb();
}

const NOTES_START = '<!-- inline:notes -->';
const NOTES_END = '<!-- /inline:notes -->';

// Keeps a "## Notes" section (free-standing notes about the paper) at the top
// of the notes file, above "Highlights & notes" and any saved Claude answers.
function syncMemosToNotes(paper, list) {
  const existing = readOwnedNotes(paper);
  const notes = list.filter((n) => n.text?.trim());
  if (!notes.length && !existing) return null;
  const current = existing || ensureNotesFile(paper);
  let md = current.markdown;
  const fmtDate = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const body = notes.length
    ? `${NOTES_START}\n## Notes\n\n` +
      [...notes].sort((a, b) => a.createdAt - b.createdAt)
        .map((n) => `*${n.page ? `p. ${n.page} · ` : ''}${fmtDate(n.createdAt)}*\n\n${n.text.trim()}\n\n`).join('') +
      NOTES_END
    : '';
  const a = md.indexOf(NOTES_START), b = md.indexOf(NOTES_END);
  if (a >= 0 && b > a) {
    const rest = md.slice(b + NOTES_END.length);
    md = md.slice(0, a) + body + (body ? rest : rest.replace(/^\s*---\s*/, ''));
    if (!body) md = md.replace(/\n{3,}/g, '\n\n');
  } else if (body) {
    // Above the highlights section, or above the first section, or at the end.
    const at = firstSectionAt(md);
    md = at >= 0 ? md.slice(0, at) + body + '\n\n---\n\n' + md.slice(at) : md.trimEnd() + '\n\n' + body + '\n';
  }
  writeNotes(paper, current, md);
  return current.file;
}

const Q_START = '<!-- inline:questions -->';
const Q_END = '<!-- /inline:questions -->';

// Keeps a "## Companion" section mirroring the companion panel: every answer
// (Define, Explain, Reference, Ask, and questions about the paper) with its
// quote and follow-ups, oldest first. It sits below Notes and Highlights.
const COMPANION_LABEL = { define: 'Define', explain: 'Explain', cite: 'Reference', ask: 'Ask', paper: 'Question' };

function companionMarkdown(t) {
  const quote = (s) => s.trim().split('\n').map((l) => '> ' + l).join('\n');
  const parts = [];
  if (t.mode !== 'paper') parts.push(`**${COMPANION_LABEL[t.mode] || 'Answer'}${t.page ? ` · p. ${t.page}` : ''}**`);
  if (t.selection && t.mode !== 'paper') parts.push(quote(t.selection));
  if (t.mode === 'cite') {
    const lookups = (Array.isArray(t.lookup) ? t.lookup : t.lookup ? [t.lookup] : []).filter(Boolean);
    for (const l of lookups) {
      const who = (l.authors || []).slice(0, 3).join(', ') + ((l.authors || []).length > 3 ? ' et al.' : '');
      parts.push(`**Cited work:** ${l.title}${l.year ? ` (${l.year})` : ''}${who ? ` — ${who}` : ''}${l.url ? ` · [link](${l.url})` : ''}`);
    }
  }
  t.exchanges.filter((x) => x.a?.trim()).forEach((x, i) => {
    // The first answer of Define/Explain/Reference has no typed question.
    if (x.q?.trim() && (i > 0 || t.mode === 'ask' || t.mode === 'paper')) parts.push(`**Q:** ${x.q.trim()}`);
    parts.push(x.a.trim());
  });
  return parts.join('\n\n');
}

function syncCompanionToNotes(paper, threads) {
  const existing = readOwnedNotes(paper);
  const items = (threads || [])
    .filter((t) => t.exchanges?.some((x) => x.a?.trim()))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!items.length && !existing) return null;
  const current = existing || ensureNotesFile(paper);
  let md = current.markdown;
  const body = items.length ? `${Q_START}\n## Companion\n\n${items.map(companionMarkdown).join('\n\n***\n\n')}\n\n${Q_END}` : '';
  const a = md.indexOf(Q_START), b = md.indexOf(Q_END);
  if (a >= 0 && b > a) {
    const rest = md.slice(b + Q_END.length);
    md = md.slice(0, a) + body + (body ? rest : rest.replace(/^\s*---\s*/, ''));
    if (!body) md = md.replace(/\n{3,}/g, '\n\n');
  } else if (body) {
    // Right after Highlights, else after Notes, else above the first section.
    const after = [HL_END, NOTES_END].map((m) => [m, md.indexOf(m)]).find(([, i]) => i >= 0);
    if (after) {
      const at = after[1] + after[0].length;
      md = md.slice(0, at) + '\n\n---\n\n' + body + md.slice(at);
    } else {
      const at = firstSectionAt(md);
      md = at >= 0 ? md.slice(0, at) + body + '\n\n---\n\n' + md.slice(at) : md.trimEnd() + '\n\n' + body + '\n';
    }
  }
  writeNotes(paper, current, md);
  return current.file;
}

// ---------------------------------------------------------------- Notion sync

const notionTimers = new Map();
const notionRuns = new Map(); // paperId -> promise of the running sync

const normalizeNotionId = (id) => String(id).replace(/-/g, '').toLowerCase();

function queueNotionSync(id) {
  const cfg = loadNotionConfig(S.notionConfig());
  if (!cfg) return null;
  const rec = recordFor(id);
  const pending = { parentPageId: normalizeNotionId(cfg.parentPageId), revision: crypto.randomUUID() };
  const previous = rec.notionPending;
  rec.notionPending = pending;
  try { saveDbNow(); }
  catch (error) { rec.notionPending = previous; throw error; }
  return pending;
}

function cancelNotionTimer(id) {
  clearTimeout(notionTimers.get(id));
  notionTimers.delete(id);
}

function armNotionSync(id, delay = 8000) {
  cancelNotionTimer(id);
  notionTimers.set(id, setTimeout(() => {
    notionTimers.delete(id);
    runNotionSync(id).catch((error) => console.warn('[notion]', error.message));
  }, delay));
}

function retryPendingNotion() {
  const cfg = loadNotionConfig(S.notionConfig());
  if (!cfg) return;
  const parent = normalizeNotionId(cfg.parentPageId);
  for (const [id, rec] of Object.entries(db.papers)) {
    if (rec.notionPending?.parentPageId === parent && !notionRuns.has(id) && !notionTimers.has(id)) {
      armNotionSync(id, 0);
    }
  }
}

function runNotionSync(id) {
  const prev = notionRuns.get(id) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const cfg = loadNotionConfig(S.notionConfig());
    const rec = db.papers[id];
    const pending = rec?.notionPending;
    if (!cfg || !pending || pending.parentPageId !== normalizeNotionId(cfg.parentPageId)) return;
    const paper = getPaper(id);
    if (!paper) return;
    rec.notion ||= {};
    if (rec.notion.parentPageId && normalizeNotionId(rec.notion.parentPageId) !== pending.parentPageId) rec.notion = {};
    rec.notion.parentPageId = cfg.parentPageId;
    try {
      const current = readOwnedNotes(paper);
      if (!current) throw new Error('The local notes file is unavailable.');
      await syncPaper(cfg, paper, current.markdown, rec.notion, saveDbNow);
      if (rec.notionPending === pending) delete rec.notionPending;
      console.log('[notion] synced', id);
    } catch (e) {
      rec.notion.error = e.status === 404 || e.code === 'object_not_found'
        ? "Can't reach the Reading notes page. Is it still shared with the Inline integration?"
        : e.code === 'unauthorized' ? 'The Notion key was rejected. It may have been regenerated.' : e.message;
      console.warn('[notion]', e.message);
    }
    saveDbNow();
  });
  const tracked = run.finally(() => { if (notionRuns.get(id) === tracked) notionRuns.delete(id); });
  notionRuns.set(id, tracked);
  return tracked;
}

function notionStatus(id) {
  const rec = db.papers[id];
  const st = rec?.notion || {};
  const file = rec?.notesFile ? path.join(notesDir(), rec.notesFile) : null;
  return {
    configured: !!loadNotionConfig(S.notionConfig()),
    hasNotes: !!(file && fs.existsSync(file)),
    pending: !!rec?.notionPending,
    syncing: notionRuns.has(id),
    syncedAt: st.syncedAt || null,
    url: st.url || null,
    error: st.error || null,
  };
}

// ---------------------------------------------------------------- settings

// What the Settings panel and onboarding show. Never includes a secret.
function settingsView() {
  const c = loadConfig();
  const key = S.getSecret('anthropicApiKey');
  const z = c.zotero.enabled ? zotero() : null;
  const libExists = (() => { try { return fs.statSync(c.libraryDir).isDirectory(); } catch { return false; } })();
  if (libExists) syncLibrary();
  return {
    onboarded: c.onboarded,
    mode: MODE,
    url: `http://localhost:${PORT}`,
    reader: S.getSettings().reader ?? S.legacyConfig().reader ?? '',
    model: c.model,
    ai: {
      backend: c.backend,
      cli: { path: c.claudeBin || null },
      api: { hasKey: !!key, keyHint: S.keyHint(key) },
    },
    library: { dir: c.libraryDir, exists: libExists, paperCount: libExists ? Object.values(db.papers).filter(localVisible).length : 0 },
    notes: { dir: c.notesDir },
    zotero: { enabled: c.zotero.enabled, dir: z?.dir || (c.zotero.enabled ? zoteroDirNow() : c.zotero.dir), paperCount: z ? z.papers.length : 0 },
    notion: S.notionInfo(),
  };
}

const fail = (res, status, error, message, field) => sendJson(res, status, { error, message, ...(field ? { field } : {}) });

// An absolute folder path from the reader (with ~), or null.
function cleanDir(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const p = S.expandHome(v.trim());
  return path.isAbsolute(p) ? path.resolve(p) : null;
}
// Never inside the app itself (in the packaged app ROOT is in the bundle).
const insideRoot = (p) => MODE === 'packaged' && (p === ROOT || p.startsWith(ROOT + path.sep));

async function patchSettings(req, res) {
  const b = await readJson(req);
  const patch = {};
  if ('reader' in b) patch.reader = String(b.reader ?? '').trim().slice(0, 300);
  if ('onboarded' in b) patch.onboarded = !!b.onboarded;
  if ('model' in b) {
    if (!MODELS.includes(b.model)) return fail(res, 400, 'bad_model', 'Unknown model', 'model');
    patch.model = b.model;
  }
  for (const [k, label] of [['libraryDir', 'papers'], ['notesDir', 'notes']]) {
    if (!(k in b)) continue;
    const dir = cleanDir(b[k]);
    if (!dir || insideRoot(dir)) return fail(res, 400, 'bad_dir', `Choose a folder for your ${label}`, k);
    try {
      await fsp.mkdir(dir, { recursive: true });
      if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
      await fsp.access(dir, fs.constants.W_OK);
    } catch (e) {
      return fail(res, 400, 'bad_dir', `Can't use ${tildify(dir)}: ${e.code === 'EACCES' || e.code === 'EPERM' ? 'Inline is not allowed to write there' : e.message}`, k);
    }
    patch[k] = dir;
  }
  if (b.zotero && typeof b.zotero === 'object') {
    const z = {};
    if ('enabled' in b.zotero) z.enabled = !!b.zotero.enabled;
    if ('dir' in b.zotero) {
      if (b.zotero.dir == null || b.zotero.dir === '') z.dir = null;
      else {
        const dir = cleanDir(b.zotero.dir);
        if (!dir || !fs.existsSync(path.join(dir, 'zotero.sqlite'))) return fail(res, 400, 'bad_dir', "That folder doesn't contain a Zotero library (zotero.sqlite)", 'zotero.dir');
        z.dir = dir;
      }
    }
    patch.zotero = z;
  }
  if ('libraryDir' in patch || 'notesDir' in patch || 'zotero' in patch) migrateLegacyNotes();
  S.updateSettings(patch);
  if ('libraryDir' in patch) invalidateWalk();
  return sendJson(res, 200, settingsView());
}

async function setAiBackend(req, res) {
  const b = await readJson(req);
  if (b.backend === 'cli') {
    const d = await detectClaude(S.config().claudeBin);
    if (d.found) S.updateSettings({ ai: { claudeBin: d.path } });
    if (!d.found) return fail(res, 400, 'claude_not_found', "Couldn't find Claude Code on this Mac.");
    if (d.loggedIn === false) return fail(res, 400, 'not_logged_in', 'Claude Code is installed but not signed in. Run `claude` in Terminal and sign in.');
    S.updateSettings({ ai: { backend: 'cli' } });
    return sendJson(res, 200, { ...settingsView(), claude: d });
  }
  if (b.backend === 'api') {
    const key = typeof b.apiKey === 'string' && b.apiKey.trim() ? b.apiKey.trim() : S.getSecret('anthropicApiKey');
    if (!key) return fail(res, 400, 'invalid_key', 'Paste an API key', 'apiKey');
    let mod;
    try { mod = await import('./anthropic.js'); } catch (e) {
      return fail(res, 500, 'api_unavailable', `The API backend isn't available: ${e.message}`);
    }
    let v;
    try { v = await mod.verifyKey(key); } catch (e) { v = { ok: false, error: 'network', message: e.message }; }
    if (!v?.ok) {
      const code = v?.error === 'network' ? 'network' : 'invalid_key';
      return fail(res, 400, code, v?.message || (code === 'network' ? "Couldn't reach Anthropic" : 'That key was rejected'), 'apiKey');
    }
    S.setSecret('anthropicApiKey', key);
    S.updateSettings({ ai: { backend: 'api' } });
    return sendJson(res, 200, settingsView());
  }
  return fail(res, 400, 'bad_backend', 'backend must be "cli" or "api"', 'backend');
}

async function setNotion(req, res) {
  const b = await readJson(req);
  const token = typeof b.token === 'string' && b.token.trim() ? b.token.trim() : S.notionConfig()?.token;
  if (!token) return fail(res, 400, 'bad_token', 'Paste your Notion key', 'token');
  const v = await verifyNotion(token, b.page || b.pageUrl || '');
  if (!v.ok) return fail(res, v.error === 'network' ? 502 : 400, v.error, v.message, v.field || (v.error === 'bad_token' ? 'token' : v.error === 'network' ? undefined : 'page'));
  S.setSecret('notionToken', token);
  S.updateSettings({ notion: { parentPageId: v.pageId, pageTitle: v.pageTitle, pageUrl: v.pageUrl, disconnected: false } });
  retryPendingNotion();
  return sendJson(res, 200, { ok: true, ...settingsView() });
}

// ---------------------------------------------------------------- router

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);
  const m = p.match(/^\/api\/papers\/([\w-]{3,40})(?:\/([\w-]+))?$/);

  // Only Inline's own page may talk to the server: other websites you visit
  // can't trigger actions (or spend your Claude usage) via localhost requests.
  const host = String(req.headers.host || '');
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return sendJson(res, 403, { error: 'forbidden host' });
  const origin = req.headers.origin;
  if (req.method !== 'GET' && req.method !== 'HEAD' && origin && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(origin)) {
    return sendJson(res, 403, { error: 'forbidden origin' });
  }

  if (p === '/api/ping') return sendJson(res, 200, { ok: true, app: 'inline', version: VERSION, home: HOME, mode: MODE, pid: process.pid });

  if (p === '/api/update' && req.method === 'GET') return sendJson(res, 200, await updater.status());

  if (p === '/api/settings' && req.method === 'GET') return sendJson(res, 200, settingsView());
  if (p === '/api/settings' && req.method === 'PATCH') return patchSettings(req, res);
  if (p === '/api/settings/ai' && req.method === 'POST') return setAiBackend(req, res);
  if (p === '/api/settings/ai/key' && req.method === 'DELETE') {
    S.setSecret('anthropicApiKey', null);
    if (loadConfig().backend === 'api') S.updateSettings({ ai: { backend: null } });
    return sendJson(res, 200, settingsView());
  }
  if (p === '/api/settings/notion' && req.method === 'POST') return setNotion(req, res);
  if (p === '/api/settings/notion' && req.method === 'DELETE') {
    S.setSecret('notionToken', null);
    S.updateSettings({ notion: { parentPageId: null, pageTitle: null, pageUrl: null, disconnected: true } });
    return sendJson(res, 200, settingsView());
  }
  if (p === '/api/setup/claude/detect' && req.method === 'POST') {
    const d = await detectClaude(S.config().claudeBin);
    if (d.found && d.path !== S.config().claudeBin) S.updateSettings({ ai: { claudeBin: d.path } });
    return sendJson(res, 200, d);
  }
  if (p === '/api/setup/zotero/detect' && req.method === 'POST') {
    const c = loadConfig().zotero;
    return sendJson(res, 200, { candidates: detectZotero(c.dir) });
  }
  if (p === '/api/setup/pick-folder' && req.method === 'POST') {
    const b = await readJson(req);
    const PROMPTS = { library: 'Choose your papers folder', notes: 'Choose where Inline saves your notes', zotero: 'Choose your Zotero data folder (the one with zotero.sqlite)' };
    const r = await pickFolder({ prompt: PROMPTS[b.purpose] || 'Choose a folder', defaultPath: b.defaultPath });
    if (r.busy) return fail(res, 409, 'busy', 'A folder dialog is already open');
    if (r.error) return fail(res, 500, 'picker_failed', r.error);
    return sendJson(res, 200, r.cancelled ? { cancelled: true } : { path: r.path });
  }

  // Rebuilds every paper's notes file from its saved data and syncs each to Notion.
  if (p === '/api/backfill' && req.method === 'POST') {
    const ids = new Set();
    for (const dir of [THREADS_DIR, HIGHLIGHTS_DIR, MEMOS_DIR]) for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) ids.add(f.slice(0, -5));
    const results = [];
    for (const id of ids) {
      if (!/^[\w-]{3,40}$/.test(id)) continue;
      const paper = getPaper(id);
      if (!paper) { results.push({ id, skipped: 'paper not found' }); continue; }
      try {
        // Validate all source lists before changing any section of the notes.
        const memos = readSavedList('memos', id);
        const highlights = readSavedList('highlights', id);
        const threads = readSavedList('threads', id);
        syncMemosToNotes(paper, memos);
        syncHighlightsToNotes(paper, highlights);
        syncCompanionToNotes(paper, threads);
        const record = recordFor(id);
        const notes = record.notesFile || null;
        if (notes && queueNotionSync(id)) {
          cancelNotionTimer(id);
          await runNotionSync(id);
        }
        results.push({ id, title: paper.title.slice(0, 60), notes,
          notion: record.notion?.error || (record.notion?.syncedAt && !record.notionPending ? 'synced' : '-') });
      } catch (error) {
        results.push({ id, skipped: error.message });
      }
    }
    return sendJson(res, 200, results);
  }
  // Browsers ask for /favicon.ico on their own (e.g. for bookmarks).
  if (p === '/favicon.ico') return sendFile(res, path.join(ROOT, 'public', 'favicon-32.png'), { 'Content-Type': 'image/png' });

  if (p === '/api/quit' && req.method === 'POST') {
    sendJson(res, 200, { ok: true });
    console.log('Quit requested from the app');
    setTimeout(() => { saveDbNow(); process.exit(0); }, 150);
    return;
  }

  if (p === '/api/tree' && req.method === 'GET') {
    syncLibrary();
    return sendJson(res, 200, tree());
  }

  if (p === '/api/items' && req.method === 'GET') {
    syncLibrary();
    return sendJson(res, 200, listItems(url.searchParams.get('node') || 'recent', (url.searchParams.get('q') || '').trim()));
  }

  if (p === '/api/folders' && req.method === 'POST') {
    const { parent = 'local', name } = await readJson(req);
    if (parent !== 'local' && !parent.startsWith('local:')) return sendJson(res, 400, { error: 'Folders can only be made under Local files' });
    const rel = path.posix.join(parent === 'local' ? '' : parent.slice(6), seg(name || 'New folder'));
    const dir = safeJoin(libraryDir(), rel);
    if (!dir) return sendJson(res, 400, { error: 'bad name' });
    await fsp.mkdir(dir, { recursive: true });
    invalidateWalk();
    syncLibrary();
    return sendJson(res, 200, { id: `local:${rel}` });
  }

  if (p === '/api/move' && req.method === 'POST') {
    const { id, to } = await readJson(req);
    const paper = getPaper(id);
    if (!paper || paper.source !== 'local') return sendJson(res, 400, { error: 'Only local files can be moved' });
    if (to !== 'local' && !(to?.startsWith('local:') && localFolders.includes(to.slice(6)))) return sendJson(res, 400, { error: 'Unknown folder' });
    const destDir = to === 'local' ? '' : to.slice(6);
    const name = path.basename(paper.file);
    let rel = path.posix.join(destDir, name);
    if (rel === paper.file) return sendJson(res, 200, paperView(paper));
    const lib = libraryDir();
    for (let i = 2; fs.existsSync(path.join(lib, rel)); i++) rel = path.posix.join(destDir, name.replace(/\.pdf$/i, ` (${i}).pdf`));
    const from = safeJoin(lib, paper.file), to2 = safeJoin(lib, rel);
    if (!from || !to2 || !fs.existsSync(from)) return sendJson(res, 400, { error: 'missing', message: "The file isn't in the papers folder any more" });
    await fsp.rename(from, to2);
    paper.file = rel;
    invalidateWalk();
    saveDb();
    return sendJson(res, 200, paperView(paper));
  }

  if (p === '/api/upload' && req.method === 'POST') {
    const raw = String(req.headers['x-filename'] || 'paper.pdf');
    let name = path.basename(decodeURIComponent(raw)).replace(/[\/\\:*?"<>|]+/g, '_');
    if (!name.toLowerCase().endsWith('.pdf')) name += '.pdf';
    const folder = decodeURIComponent(String(req.headers['x-folder'] || 'local'));
    const destDir = folder.startsWith('local:') && localFolders.includes(folder.slice(6)) ? folder.slice(6) : '';
    const body = await readBody(req);
    if (body.slice(0, 5).toString() !== '%PDF-') return sendJson(res, 400, { error: 'Not a PDF' });
    let rel = path.posix.join(destDir, name);
    const lib = libraryDir();
    await fsp.mkdir(path.join(lib, destDir), { recursive: true });
    for (let i = 2; fs.existsSync(path.join(lib, rel)); i++) rel = path.posix.join(destDir, name.replace(/\.pdf$/i, ` (${i}).pdf`));
    await fsp.writeFile(path.join(lib, rel), body);
    invalidateWalk();
    syncLibrary();
    const added = Object.values(db.papers).find((x) => x.source === 'local' && x.file === rel);
    return sendJson(res, 200, paperView(added));
  }

  if (p === '/api/ask' && req.method === 'POST') return handleAsk(req, res);

  // Only harmless values: never secrets.
  if (p === '/api/config' && req.method === 'GET') { const c = loadConfig(); return sendJson(res, 200, { model: c.model, reader: c.reader }); }

  if (m) {
    const paper = getPaper(m[1]);
    if (!paper) return sendJson(res, 404, { error: 'unknown paper' });
    const sub = m[2];
    if (!sub && req.method === 'GET') {
      const z = paper.source === 'zotero' ? zotero() : null;
      const lib = z?.libraries.find((l) => l.libraryID === paper.libraryID);
      return sendJson(res, 200, {
        ...paperView(paper),
        zoteroLink: z ? `zotero://select/${lib?.groupID ? `groups/${lib.groupID}` : 'library'}/items/${paper.key}` : null,
      });
    }
    if (!sub && req.method === 'PATCH') {
      const b = await readJson(req);
      const rec = recordFor(paper.id);
      const keys = paper.source === 'zotero' ? ['page', 'numPages', 'lastOpened', 'title'] : ['page', 'numPages', 'title', 'authors', 'titleSource', 'lastOpened'];
      if (!isObject(b)) return fail(res, 400, 'invalid_patch', 'Expected an object.');
      const bad = keys.find((k) => k in b && !validPaperField(k, b[k]));
      if (bad) return fail(res, 400, 'invalid_patch', `Invalid ${bad}.`);
      for (const k of keys) if (k in b) rec[k] = b[k];
      saveDb();
      return sendJson(res, 200, paperView(getPaper(paper.id)));
    }
    if (sub === 'pdf') {
      const file = pdfPath(paper);
      if (!file || (paper.source === 'local' && (paper.missing || !localOnline))) return sendJson(res, 404, { error: 'missing', message: "This paper's file isn't in the papers folder any more." });
      return sendFile(res, file);
    }
    if (sub === 'bibtex') return sendJson(res, 200, { bibtex: bibtex(paper) });
    if (sub === 'hide' && req.method === 'POST') {
      // Only for a paper whose file is gone. The record, highlights and notes are kept,
      // and the paper comes back by itself if the file reappears.
      if (paper.source !== 'local' || !paper.missing) return fail(res, 400, 'not_missing', 'Only papers whose file is missing can be hidden.');
      paper.hiddenMissing = true;
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (sub === 'zotero-annotations' && req.method === 'GET') {
      // Read-only: Zotero's annotations on this PDF, from the fresh copy of its database.
      const zann = zoteroAnnotationsFor(paper);
      try { refreshZoteroNotes(paper, zann); } catch (e) { console.warn('[zotero] notes update failed:', e.message); }
      return sendJson(res, 200, zann);
    }
    if (sub === 'thumb') {
      const file = path.join(THUMBS_DIR, paper.id + '.png');
      if (req.method === 'POST') { await fsp.writeFile(file, await readBody(req, 10 * 1024 * 1024)); return sendJson(res, 200, { ok: true }); }
      return sendFile(res, file, { 'Cache-Control': 'max-age=86400' });
    }
    if (Object.hasOwn(SAVED_LISTS, sub)) {
      if (req.method === 'PUT') {
        const raw = await readBody(req, (sub === 'memos' ? 5 : 20) * 1024 * 1024);
        let list;
        try { list = JSON.parse(raw.toString('utf8')); } catch {}
        if (!validSavedList(sub, list)) return fail(res, 400, 'invalid_annotations', `Invalid ${sub}.`);
        // An unreadable or corrupt file must never be treated as an empty list.
        readSavedList(sub, paper.id);
        S.writeJsonAtomic(savedListFile(sub, paper.id), list);
        const updateNotes = { threads: syncCompanionToNotes, memos: syncMemosToNotes, highlights: syncHighlightsToNotes };
        try {
          const notesPath = updateNotes[sub](paper, list);
          return sendJson(res, 200, { ok: true, path: notesPath });
        } catch (error) {
          console.warn('[notes]', error.message);
          return sendJson(res, 200, { ok: true, path: null,
            warning: 'Saved locally, but the Markdown notes could not be updated.' });
        }
      }
      if (req.method === 'GET') return sendJson(res, 200, readSavedList(sub, paper.id));
    }
    if (sub === 'notion') {
      if (req.method === 'POST' && readOwnedNotes(paper) && queueNotionSync(paper.id)) {
        cancelNotionTimer(paper.id);
        await runNotionSync(paper.id);
      }
      return sendJson(res, 200, notionStatus(paper.id));
    }
    if (sub === 'opennotes' && req.method === 'POST') {
      const { file } = ensureNotesFile(paper);
      const error = await openWithSystem(file);
      if (error) {
        console.warn('[notes] open failed:', error);
        return fail(res, 500, 'open_failed', "Couldn't open the notes file. It is saved at " + tildify(file));
      }
      return sendJson(res, 200, { ok: true, path: file });
    }
    if (sub === 'notes') {
      if (req.method === 'POST') {
        const { markdown } = await readJson(req);
        if (typeof markdown !== 'string' || !markdown.trim()) return fail(res, 400, 'invalid_markdown', 'A note needs text.');
        const current = ensureNotesFile(paper);
        writeNotes(paper, current, current.markdown + markdown.trim() + '\n\n---\n\n');
        return sendJson(res, 200, { ok: true, path: current.file });
      }
      const current = readOwnedNotes(paper);
      if (!current) return sendJson(res, 200, { markdown: '', path: null, willBe: notesPathFor(notesFileFor(paper)) });
      return sendJson(res, 200, { markdown: current.markdown, path: current.file });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  // vendor + static
  if (VENDOR_FILES[p]) return sendFile(res, VENDOR_FILES[p]);
  for (const [prefix, dir] of Object.entries(VENDOR)) {
    if (p.startsWith(prefix)) {
      const f = safeJoin(dir, p.slice(prefix.length));
      return f ? sendFile(res, f) : sendJson(res, 403, { error: 'forbidden' });
    }
  }
  const pub = path.join(ROOT, 'public');
  const f = safeJoin(pub, p === '/' ? 'index.html' : p.slice(1));
  if (f && fs.existsSync(f) && fs.statSync(f).isFile()) return sendFile(res, f);
  return sendFile(res, path.join(pub, 'index.html'));
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
    else res.end();
  });
});

// Flush the library database before exiting (the app sends SIGTERM on Quit).
let exiting = false;
function shutdown(sig) {
  if (exiting) return;
  exiting = true;
  console.log(`${sig}: saving and exiting`);
  try { saveDbNow(); } catch (e) { console.error('saving library failed:', e.message); }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Started by the Mac app: exit when the app is gone (even after a crash).
const PARENT = Number(process.env.INLINE_PARENT_PID) || 0;
if (PARENT) {
  setInterval(() => {
    try { process.kill(PARENT, 0); } catch (e) { if (e.code === 'ESRCH') shutdown('parent exited'); }
  }, 5000).unref();
}

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  syncLibrary();
  migrateLegacyNotes();
  retryPendingNotion();
  console.log(`Inline running at http://localhost:${PORT}`);
  console.log(`Data folder: ${HOME} (${MODE})`);
  console.log(`Papers folder: ${libraryDir()}`);
});
