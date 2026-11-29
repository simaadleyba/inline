// One-way sync of a paper's notes to a Notion subpage.
//
// Page layout:
//   [header: "Synced from Inline · <time>"]      ← kept, text updated each sync
//   [Inline's content: info, abstract, notes, highlights, saved answers]
//   [divider] [footer: "Add your own notes below…"]
//   [anything the reader adds in Notion]          ← never touched
//
// Each sync removes the content blocks Inline created last time and writes
// fresh ones right after the header, so edits made below the footer survive.

import fs from 'node:fs';

const API = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';

// Accepts a config object ({ token, parentPageId }) or, for older callers, the
// path of a JSON file holding one. Returns null unless both are set.
export function loadNotionConfig(src) {
  let c = src;
  if (typeof src === 'string') {
    try { c = JSON.parse(fs.readFileSync(src, 'utf8')); } catch { return null; }
  }
  return c && c.token && c.parentPageId ? c : null;
}

// The page id from a Notion link ("https://www.notion.so/Reading-notes-<32 hex>?pvs=4"),
// a bare id, or a dashed UUID. Returns the dashed form, or null.
export function parsePageId(link) {
  const s = String(link || '').trim();
  if (!s) return null;
  let hay = s;
  try { const u = new URL(s); hay = u.pathname + (u.searchParams.get('p') ? '/' + u.searchParams.get('p') : ''); } catch {}
  const ids = [...hay.matchAll(/(?<![0-9a-f])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})(?![0-9a-f])/gi)];
  if (!ids.length) return null;
  const h = ids[ids.length - 1][1].replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Checks a token and that the page is shared with its integration. Read-only.
// → { ok:true, pageId, pageTitle, pageUrl } | { ok:false, error:'bad_token'|'bad_link'|'not_shared'|'network', message }
export async function verifyNotion(token, link) {
  const cfg = { token };
  try {
    await call(cfg, 'GET', '/users/me');
  } catch (e) {
    if (e.status === 401 || e.code === 'unauthorized') return { ok: false, error: 'bad_token', message: 'Notion rejected that secret. Copy it again from the integration page.' };
    if (!e.status) return { ok: false, error: 'network', message: `Couldn't reach Notion: ${e.message}` };
    return { ok: false, error: 'bad_token', message: e.message };
  }
  const pageId = parsePageId(link);
  if (!pageId) return { ok: false, error: 'bad_link', message: "That doesn't look like a Notion page link. Use ••• → Copy link on the page." };
  try {
    const page = await call(cfg, 'GET', `/pages/${pageId}`);
    const titleProp = Object.values(page.properties || {}).find((p) => p.type === 'title');
    const pageTitle = (titleProp?.title || []).map((t) => t.plain_text || '').join('').trim() || 'Untitled';
    return { ok: true, pageId: page.id || pageId, pageTitle, pageUrl: page.url || null };
  } catch (e) {
    if (e.status === 404 || e.status === 403 || e.code === 'object_not_found' || e.code === 'restricted_resource') {
      return { ok: false, error: 'not_shared', message: 'The integration can\'t see that page yet. On the page, open ••• → Connections and add your integration.' };
    }
    if (e.status === 401) return { ok: false, error: 'bad_token', message: 'Notion rejected that secret.' };
    if (e.status === 400) return { ok: false, error: 'bad_link', message: 'That link is not a regular Notion page (databases are not supported). Use a normal page.' };
    if (!e.status) return { ok: false, error: 'network', message: `Couldn't reach Notion: ${e.message}` };
    return { ok: false, error: 'not_shared', message: e.message };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(cfg, method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Notion-Version': VERSION, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 429) { await sleep((Number(r.headers.get('retry-after')) || 1) * 1000); continue; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data.message || `Notion ${r.status}`);
      err.status = r.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }
  throw new Error('Notion is rate-limiting requests; try again in a minute');
}

// ---------------------------------------------------------------- markdown → Notion blocks

const MAX_TEXT = 1900;

function textItem(content, ann = {}, link = null) {
  const out = [];
  for (let i = 0; i < content.length; i += MAX_TEXT) {
    out.push({ type: 'text', text: { content: content.slice(i, i + MAX_TEXT), link: link ? { url: link } : null }, annotations: { bold: false, italic: false, code: false, ...ann } });
  }
  return out;
}

const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : null);

// Inline markdown: **bold**, *italic* / _italic_, `code`, [text](url), $math$
function richText(src) {
  const out = [];
  const re = /\*\*([^*]+)\*\*|(?<![\w*])\*([^*\n]+)\*(?!\*)|(?<![\w_])_([^_\n]+)_(?!\w)|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\$([^$\n]+)\$/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push(...textItem(src.slice(last, m.index)));
    if (m[1] != null) out.push(...textItem(m[1], { bold: true }));
    else if (m[2] != null) out.push(...textItem(m[2], { italic: true }));
    else if (m[3] != null) out.push(...textItem(m[3], { italic: true }));
    else if (m[4] != null) out.push(...textItem(m[4], { code: true }));
    else if (m[5] != null) out.push(...textItem(m[5], {}, safeUrl(m[6])));
    else if (m[7] != null) out.push({ type: 'equation', equation: { expression: m[7] } });
    last = re.lastIndex;
  }
  if (last < src.length) out.push(...textItem(src.slice(last)));
  return out.slice(0, 100); // Notion's limit per block
}

const block = (type, text, extra = {}) => ({ object: 'block', type, [type]: { rich_text: richText(text), ...extra } });

export function markdownToBlocks(md) {
  const lines = md
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?sub>/g, '_')
    .split('\n');
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push(block('paragraph', para.join(' '))); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) { flush(); continue; }
    if (t.startsWith('$$')) {
      flush();
      let expr = t.slice(2);
      if (expr.endsWith('$$') && expr.length > 2) expr = expr.slice(0, -2);
      else { while (++i < lines.length && !lines[i].trim().endsWith('$$')) expr += '\n' + lines[i]; if (i < lines.length) expr += '\n' + lines[i].trim().slice(0, -2); }
      blocks.push({ object: 'block', type: 'equation', equation: { expression: expr.trim() } });
      continue;
    }
    let m;
    if ((m = t.match(/^(#{1,3})\s+(.*)$/))) { flush(); blocks.push(block(`heading_${Math.min(3, m[1].length)}`, m[2])); continue; }
    if (/^(-{3,}|\*{3,})$/.test(t)) { flush(); blocks.push({ object: 'block', type: 'divider', divider: {} }); continue; }
    if (t.startsWith('>')) {
      flush();
      const q = [t.replace(/^>\s?/, '')];
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('>')) q.push(lines[++i].trim().replace(/^>\s?/, ''));
      blocks.push(block('quote', q.join('\n')));
      continue;
    }
    if ((m = t.match(/^[-*]\s+(.*)$/))) { flush(); blocks.push(block('bulleted_list_item', m[1])); continue; }
    if ((m = t.match(/^\d+[.)]\s+(.*)$/))) { flush(); blocks.push(block('numbered_list_item', m[1])); continue; }
    para.push(t);
  }
  flush();
  return blocks;
}

// ---------------------------------------------------------------- page content

function infoBlocks(paper) {
  const out = [];
  const people = paper.authorList?.length ? paper.authorList.join(', ') : paper.authors;
  if (people) out.push(block('paragraph', `_${people}_`));
  const pub = [paper.venue, paper.year].filter(Boolean).join(' · ');
  const links = [paper.doi ? `[DOI](https://doi.org/${paper.doi})` : '', safeUrl(paper.url || '') && !paper.doi ? `[Link](${paper.url})` : ''].filter(Boolean).join(' · ');
  if (pub || links) out.push(block('paragraph', [pub, links].filter(Boolean).join('  ·  ')));
  if (paper.abstract) {
    out.push({ object: 'block', type: 'toggle', toggle: { rich_text: richText('**Abstract**'), children: [block('paragraph', paper.abstract)] } });
  }
  return out;
}

// The notes file without its own header (title, byline, source line).
function notesBody(md) {
  const lines = md.split('\n');
  let i = 0;
  while (i < lines.length && (/^# /.test(lines[i]) || /^_.*_$/.test(lines[i].trim()) || /^(Zotero|Source):/.test(lines[i]) || !lines[i].trim())) i++;
  return lines.slice(i).join('\n').replace(/^\s*---\s*\n/, '');
}

const stamp = () => new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const headerBlock = () => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: `Synced from Inline · ${stamp()}` }, annotations: { italic: true, color: 'gray' } }] } });

// ---------------------------------------------------------------- sync

// `state` is the paper's stored sync state ({ pageId, headerId, blockIds, url }); it is updated in place.
export async function syncPaper(cfg, paper, md, state) {
  const content = [...infoBlocks(paper), ...(md ? markdownToBlocks(notesBody(md)) : [])];
  while (content.length && content[content.length - 1].type === 'divider') content.pop(); // the footer has its own

  if (state.pageId) {
    try {
      // Refresh the header (also confirms the page and header still exist).
      await call(cfg, 'PATCH', `/blocks/${state.headerId}`, { paragraph: headerBlock().paragraph });
    } catch (e) {
      if (e.status === 404 || /archived/i.test(e.message)) Object.assign(state, { pageId: null, headerId: null, blockIds: [] });
      else throw e;
    }
  }

  if (!state.pageId) {
    const page = await call(cfg, 'POST', '/pages', {
      parent: { page_id: cfg.parentPageId },
      properties: { title: { title: [{ type: 'text', text: { content: paper.title.slice(0, 1900) } }] } },
      children: [
        headerBlock(),
        { object: 'block', type: 'divider', divider: {} },
        { object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'Add your own notes below this line. Inline updates everything above it and never touches what you write here.' }, annotations: { italic: true, color: 'gray' } }] } },
      ],
    });
    const kids = await call(cfg, 'GET', `/blocks/${page.id}/children?page_size=10`);
    Object.assign(state, { pageId: page.id, url: page.url, headerId: kids.results[0].id, blockIds: [] });
  }
  const oldIds = state.blockIds || [];
  state.blockIds = [];

  // Write the fresh content right after the header, 100 blocks per request.
  let after = state.headerId;
  for (let i = 0; i < content.length; i += 100) {
    const r = await call(cfg, 'PATCH', `/blocks/${state.pageId}/children`, { children: content.slice(i, i + 100), after });
    const ids = r.results.map((b) => b.id);
    // The response lists the page's children from the insertion point; keep just the new ones.
    const created = ids.slice(0, Math.min(100, content.length - i));
    state.blockIds.push(...created);
    after = created[created.length - 1] || after;
  }
  // Only now remove what Inline wrote last time, so the page is never blank
  // mid-sync. Blocks the reader already deleted in Notion are skipped.
  for (const id of oldIds) {
    try { await call(cfg, 'DELETE', `/blocks/${id}`); } catch (e) { if (e.status !== 404 && !/archived/i.test(e.message)) throw e; }
  }
  state.syncedAt = Date.now();
  state.error = null;
  return state;
}
