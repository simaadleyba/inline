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

// What a pasted value looks like, so the usual mix-ups get a clear message
// before anything is sent to Notion. (Notion advises against validating the
// token format itself; this only spots values that are clearly something else.)
// → 'token' | 'integration' | 'database' | 'link' | 'other'
export function notionInputKind(value) {
  const s = String(value || '').trim();
  if (!s) return 'other';
  if (/^(ntn_|secret_)\S{10,}$/i.test(s)) return 'token';
  const looksUrl = /^https?:\/\//i.test(s) || /^([\w-]+\.)*notion\.(so|com|site)(\/|$)/i.test(s);
  if (!looksUrl) return 'other';
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return 'other'; }
  const host = u.hostname.toLowerCase();
  if (!/(^|\.)notion\.(so|com|site)$/.test(host)) return 'link';
  // The developer pages: where the key is made and managed, plus the API docs.
  // e.g. notion.so/profile/integrations/internal/…, notion.so/my-integrations/…,
  //      app.notion.com/developers/connections/…, developers.notion.com/…
  if (host === 'developers.notion.com') return 'integration';
  if (/^\/(profile\/integrations|my-integrations|developers|integrations)(\/|$)/i.test(u.pathname)) return 'integration';
  if (/\/integrations\/(internal|public)\//i.test(u.pathname)) return 'integration';
  // A database view (?v=…) rather than a page; ?p=… is a page opened on top of one.
  if (u.searchParams.has('v') && !u.searchParams.has('p')) return 'database';
  return 'link';
}

const NOT_SHARED = 'Your key works, but it can\'t see that page yet. Open the page in Notion, click ••• in the top-right corner → Connections → + Add connection, pick the connection you made for Inline, and confirm. If it is already listed there, check that the page is in the same workspace as the connection.';

// Checks a token and that the page is shared with its integration. Read-only.
// With an empty link it stops after checking the token and answers no_link,
// which the setup screens use to check the key on its own.
// → { ok:true, pageId, pageTitle, pageUrl }
//   | { ok:false, error, message, field? } with error one of
//     bad_token | link_in_token                         (field 'token')
//     no_link | bad_link | integration_link | token_in_link | database_link | not_shared   (field 'page')
//     network
export async function verifyNotion(token, link) {
  const tk = notionInputKind(token);
  if (tk !== 'token' && tk !== 'other') {
    return { ok: false, error: 'link_in_token', field: 'token', message: "That's a link, not the key. The key is a long code that starts with ntn_, shown as API token on your connection's Configuration tab." };
  }
  const lk = notionInputKind(link);
  if (lk === 'token') return { ok: false, error: 'token_in_link', field: 'page', message: "That's your Notion key, not a page link. Paste the link of the page where your notes should go." };
  if (lk === 'integration') return { ok: false, error: 'integration_link', field: 'page', message: "That's the link to your Notion key's settings page. Paste the link of the page where your notes should go: open that page in Notion, then Share → Copy link." };
  if (lk === 'database') return { ok: false, error: 'database_link', field: 'page', message: "That's a database, not a page. Make a normal page (e.g. “Reading notes”) and paste its link." };

  const cfg = { token: String(token || '').trim() };
  try {
    await call(cfg, 'GET', '/users/me');
  } catch (e) {
    if (e.status === 401 || e.code === 'unauthorized') return { ok: false, error: 'bad_token', field: 'token', message: "Notion rejected that key. Copy the API token again from your connection's Configuration tab." };
    if (!e.status) return { ok: false, error: 'network', message: `Couldn't reach Notion: ${e.message}` };
    return { ok: false, error: 'bad_token', field: 'token', message: e.message };
  }
  if (!String(link || '').trim()) return { ok: false, error: 'no_link', field: 'page', message: 'Paste the link to your notes page.' };
  const pageId = parsePageId(link);
  if (!pageId) return { ok: false, error: 'bad_link', field: 'page', message: "That doesn't look like a Notion page link. Open the page in Notion and use Share → Copy link." };
  try {
    const page = await call(cfg, 'GET', `/pages/${pageId}`);
    const titleProp = Object.values(page.properties || {}).find((p) => p.type === 'title');
    const pageTitle = (titleProp?.title || []).map((t) => t.plain_text || '').join('').trim() || 'Untitled';
    return { ok: true, pageId: page.id || pageId, pageTitle, pageUrl: page.url || null };
  } catch (e) {
    if (e.status === 404 || e.status === 403 || e.code === 'object_not_found' || e.code === 'restricted_resource') {
      return { ok: false, error: 'not_shared', field: 'page', message: NOT_SHARED };
    }
    if (e.status === 401) return { ok: false, error: 'bad_token', field: 'token', message: 'Notion rejected that key.' };
    if (e.status === 400) return { ok: false, error: 'bad_link', field: 'page', message: 'That link is not a regular Notion page (databases are not supported). Use a normal page.' };
    if (!e.status) return { ok: false, error: 'network', message: `Couldn't reach Notion: ${e.message}` };
    return { ok: false, error: 'not_shared', field: 'page', message: e.message };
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
