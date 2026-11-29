// Read-only view of the local Zotero library.
// Zotero keeps zotero.sqlite locked while it runs, so we read a fresh copy
// whenever the original changes. Nothing is ever written back to Zotero.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const FIELDS = ['title', 'date', 'publicationTitle', 'proceedingsTitle', 'conferenceName', 'bookTitle', 'websiteTitle', 'repository', 'university', 'DOI', 'abstractNote', 'url',
  // for BibTeX and the paper's source link
  'volume', 'issue', 'pages', 'publisher', 'place', 'institution', 'ISSN', 'ISBN', 'series', 'number', 'reportNumber', 'archiveID', 'extra', 'citationKey', 'thesisType'];

// One cache per data folder: { stamp, dir, libraries, collections, papers, byId }
const caches = new Map();

export function zoteroDir(cfg) {
  return cfg.zoteroDir ? cfg.zoteroDir.replace(/^~/, os.homedir()) : path.join(os.homedir(), 'Zotero');
}

function stampOf(dir, base) {
  const parts = [dir, base || ''];
  for (const f of ['zotero.sqlite', 'zotero.sqlite-wal']) {
    try { const s = fs.statSync(path.join(dir, f)); parts.push(s.mtimeMs, s.size); } catch { parts.push(0); }
  }
  return parts.join(':');
}

// cfg: { zotero: false to disable, zoteroDir, cacheDir (where the copy is kept),
//        baseAttachmentPath (Zotero's base folder for relative linked files) }
export function loadZotero(cfg) {
  const dir = path.resolve(zoteroDir(cfg));
  const src = path.join(dir, 'zotero.sqlite');
  if (cfg.zotero === false || !fs.existsSync(src)) return null;
  const base = cfg.baseAttachmentPath || null;
  const stamp = stampOf(dir, base);
  const cache = caches.get(dir);
  if (cache && cache.stamp === stamp) return cache;

  // A private copy per data folder, so two servers (or a detect call) never
  // overwrite each other's copy mid-read.
  const tmp = path.join(cfg.cacheDir || path.join(os.tmpdir(), 'inline-zotero'), crypto.createHash('sha1').update(dir).digest('hex').slice(0, 10));
  fs.mkdirSync(tmp, { recursive: true });
  const copy = path.join(tmp, 'zotero.sqlite');
  for (const ext of ['-wal', '-shm']) fs.rmSync(copy + ext, { force: true });
  fs.copyFileSync(src, copy);
  if (fs.existsSync(src + '-wal') && fs.statSync(src + '-wal').size > 0) fs.copyFileSync(src + '-wal', copy + '-wal');

  const db = new DatabaseSync(copy);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const tableExists = (t) => all(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`, t).length > 0;
  const deletedItems = new Set(tableExists('deletedItems') ? all('SELECT itemID FROM deletedItems').map((r) => r.itemID) : []);
  const deletedColls = new Set(tableExists('deletedCollections') ? all('SELECT collectionID FROM deletedCollections').map((r) => r.collectionID) : []);

  // Libraries
  const groups = tableExists('groups') ? all('SELECT libraryID, groupID, name FROM groups') : [];
  const libraries = all('SELECT libraryID, type FROM libraries')
    .filter((l) => l.type === 'user' || l.type === 'group')
    .map((l) => {
      const g = groups.find((x) => x.libraryID === l.libraryID);
      return { libraryID: l.libraryID, name: l.type === 'user' ? 'My Library' : g?.name || `Group ${l.libraryID}`, groupID: g?.groupID ?? null };
    });

  // Collections
  const rawColls = all('SELECT collectionID, collectionName, parentCollectionID, key, libraryID FROM collections').filter((c) => !deletedColls.has(c.collectionID));
  const collById = new Map(rawColls.map((c) => [c.collectionID, c]));
  const collections = rawColls.map((c) => ({
    id: `z:${c.libraryID}:${c.key}`,
    name: c.collectionName,
    parent: c.parentCollectionID && collById.has(c.parentCollectionID)
      ? `z:${c.libraryID}:${collById.get(c.parentCollectionID).key}`
      : `z:${c.libraryID}`,
    libraryID: c.libraryID,
    key: c.key,
    _cid: c.collectionID,
  }));

  // Fields + creators for every item (the library is small enough to load whole)
  const fields = new Map();
  for (const r of all(`SELECT d.itemID, f.fieldName, v.value FROM itemData d JOIN fields f USING(fieldID) JOIN itemDataValues v USING(valueID)
                       WHERE f.fieldName IN (${FIELDS.map(() => '?').join(',')})`, ...FIELDS)) {
    if (!fields.has(r.itemID)) fields.set(r.itemID, {});
    fields.get(r.itemID)[r.fieldName] = r.value;
  }
  const creators = new Map();
  for (const r of all(`SELECT ic.itemID, c.firstName, c.lastName, ct.creatorType AS type FROM itemCreators ic JOIN creators c USING(creatorID)
                       LEFT JOIN creatorTypes ct USING(creatorTypeID) ORDER BY ic.itemID, ic.orderIndex`)) {
    if (!creators.has(r.itemID)) creators.set(r.itemID, []);
    creators.get(r.itemID).push({ first: r.firstName || '', last: r.lastName || '', type: r.type || 'author' });
  }
  const itemTypes = new Map(all('SELECT i.itemID, t.typeName FROM items i JOIN itemTypes t USING(itemTypeID)').map((r) => [r.itemID, r.typeName]));
  const itemColls = new Map();
  for (const r of all('SELECT collectionID, itemID FROM collectionItems')) {
    const c = collections.find((x) => x._cid === r.collectionID);
    if (!c) continue;
    if (!itemColls.has(r.itemID)) itemColls.set(r.itemID, []);
    itemColls.get(r.itemID).push(c.id);
  }

  // Items that have a PDF (first PDF attachment wins). Standalone PDFs count too.
  const rows = all(`SELECT a.itemID AS aid, a.parentItemID AS pid, a.linkMode, a.path, ai.key AS akey, ai.libraryID AS lib, ai.dateAdded AS adAdded,
                           p.key AS pkey, p.dateAdded AS pAdded
                    FROM itemAttachments a JOIN items ai ON ai.itemID = a.itemID
                    LEFT JOIN items p ON p.itemID = a.parentItemID
                    WHERE a.contentType = 'application/pdf' AND a.linkMode IN (0, 1, 2)
                    ORDER BY a.parentItemID, ai.dateAdded`);
  const papers = [];
  const byId = new Map();
  const seenParents = new Set();
  const attachmentOf = new Map(); // PDF attachment itemID -> paper id (the PDF Inline shows)
  for (const r of rows) {
    if (deletedItems.has(r.aid) || (r.pid && deletedItems.has(r.pid))) continue;
    const itemID = r.pid || r.aid;
    if (seenParents.has(itemID)) continue;
    let file = null;
    if (r.path?.startsWith('storage:')) file = path.join(dir, 'storage', r.akey, r.path.slice(8));
    else if (r.linkMode === 2 && r.path?.startsWith('attachments:')) file = base ? path.join(base, r.path.slice(12)) : null;
    else if (r.linkMode === 2 && r.path && path.isAbsolute(r.path)) file = r.path;
    if (!file || !fs.existsSync(file)) continue;
    seenParents.add(itemID);

    const f = fields.get(itemID) || {};
    const people = creators.get(itemID) || [];
    const lasts = people.map((p) => p.last || p.first).filter(Boolean);
    const authors = lasts.length > 2 ? `${lasts[0]} et al.` : lasts.join(' & ');
    const year = (f.date || '').match(/\d{4}/)?.[0] || '';
    const key = r.pid ? r.pkey : r.akey;
    attachmentOf.set(r.aid, `z${r.lib}-${key}`);
    const p = {
      id: `z${r.lib}-${key}`,
      source: 'zotero',
      libraryID: r.lib,
      key,
      attachmentKey: r.akey,
      file,
      title: f.title || path.basename(file, '.pdf'),
      titleSource: 'zotero',
      authors: [authors, year].filter(Boolean).join(' · '),
      authorList: people.map((p) => [p.first, p.last].filter(Boolean).join(' ')),
      year,
      venue: f.publicationTitle || f.proceedingsTitle || f.conferenceName || f.bookTitle || f.websiteTitle || f.repository || f.university || '',
      doi: f.DOI || '',
      abstract: f.abstractNote || '',
      url: f.url || '',
      itemType: r.pid ? itemTypes.get(itemID) || 'document' : 'document',
      bib: f,             // raw Zotero fields, for BibTeX
      creators: people,   // with creator types, for BibTeX
      collections: itemColls.get(itemID) || [],
      addedAt: Date.parse((r.pAdded || r.adAdded || '').replace(' ', 'T') + 'Z') || 0,
    };
    papers.push(p);
    byId.set(p.id, p);
  }
  const annotations = tableExists('itemAnnotations') ? loadAnnotations(all, attachmentOf, deletedItems) : new Map();
  db.close();

  // Counts (direct and including subcollections)
  const children = new Map();
  for (const c of collections) {
    if (!children.has(c.parent)) children.set(c.parent, []);
    children.get(c.parent).push(c);
  }
  const direct = new Map();
  for (const p of papers) for (const c of p.collections) direct.set(c, (direct.get(c) || 0) + 1);
  const deepSet = (id) => {
    const s = new Set(papers.filter((p) => p.collections.includes(id)).map((p) => p.id));
    for (const ch of children.get(id) || []) for (const x of deepSet(ch.id)) s.add(x);
    return s;
  };
  for (const c of collections) { c.count = deepSet(c.id).size; delete c._cid; }

  const fresh = { stamp, dir, libraries, collections, papers, byId, children, annotations };
  caches.set(dir, fresh);
  let nAnn = 0;
  for (const l of annotations.values()) nAnn += l.length;
  console.log(`Zotero: ${papers.length} papers with PDFs, ${collections.length} collections, ${nAnn} annotations`);
  return fresh;
}

// Zotero's own PDF annotations, per paper id, for the PDF attachment Inline
// shows. Highlights, underlines and sticky notes only (image, ink and text-box
// annotations are skipped). position.rects are PDF user-space points
// [x1, y1, x2, y2] with the origin at the bottom left of the page.
const ANNOTATION_TYPES = { 1: 'highlight', 2: 'note', 5: 'underline' };

function loadAnnotations(all, attachmentOf, deletedItems) {
  const out = new Map();
  const rows = all(`SELECT a.itemID, a.parentItemID, a.type, a.text, a.comment, a.color, a.pageLabel, a.sortIndex, a.position,
                           i.key, i.dateModified
                    FROM itemAnnotations a JOIN items i ON i.itemID = a.itemID
                    WHERE a.type IN (1, 2, 5)`);
  for (const r of rows) {
    const paperId = attachmentOf.get(r.parentItemID);
    if (!paperId || deletedItems.has(r.itemID)) continue;
    let pos;
    try { pos = JSON.parse(r.position); } catch { continue; }
    const rects = (Array.isArray(pos?.rects) ? pos.rects : [])
      .filter((q) => Array.isArray(q) && q.length === 4 && q.every(Number.isFinite));
    if (!Number.isInteger(pos?.pageIndex) || pos.pageIndex < 0 || !rects.length) continue;
    if (!out.has(paperId)) out.set(paperId, []);
    out.get(paperId).push({
      key: r.key,
      type: ANNOTATION_TYPES[r.type],
      color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color.toLowerCase() : '#ffd400',
      text: (r.text || '').trim(),
      comment: (r.comment || '').trim(),
      pageIndex: pos.pageIndex,
      pageLabel: r.pageLabel || String(pos.pageIndex + 1),
      rects,
      sortIndex: r.sortIndex || '',
      dateModified: r.dateModified || '',
    });
  }
  for (const list of out.values()) list.sort((a, b) => (a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0));
  return out;
}

// "Biology / Reading group" for a collection id.
export function collectionPath(z, id) {
  const names = [];
  let c = z.collections.find((x) => x.id === id);
  while (c) {
    names.unshift(c.name);
    c = z.collections.find((x) => x.id === c.parent);
  }
  return names;
}
