import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncPaper } from '../notion.js';

const cfg = { token: 'mock', parentPageId: 'parent' };
const paper = { title: 'Fixture' };
const text = (block) => block?.paragraph?.rich_text?.map((part) => part.text.content).join('');
const paragraph = (content) => ({ type: 'paragraph', paragraph: { rich_text: [{ text: { content } }] } });

function fixture(t, { existing = true } = {}) {
  const pageId = 'page';
  const blocks = existing ? [
    { ...paragraph('Synced from Inline · before'), id: 'header' },
    { ...paragraph('Old first block'), id: 'old-first' },
    { ...paragraph('Old second block'), id: 'old-second' },
    { type: 'divider', id: 'divider' },
    { ...paragraph('Add your own notes below this line.'), id: 'footer' },
    { ...paragraph('Personal note'), id: 'personal' },
  ] : [];
  let state = existing ? { pageId, headerId: 'header', blockIds: ['old-first', 'old-second'] } : {};
  let disk = structuredClone(state);
  let blockNumber = 0;
  const counts = { create: 0, append: 0 };
  const faults = { beforeAppend: null, afterAppend: null, afterDelete: null, failListing: false };

  const makeBlock = (block) => ({ ...block, id: `new-${++blockNumber}`, created_by: { id: 'integration' } });
  const response = (data, status = 200) => Response.json(data, { status });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { pathname, searchParams } = new URL(url);
    const body = opts.body && JSON.parse(opts.body);
    if (pathname === '/v1/pages' && opts.method === 'POST') {
      counts.create++;
      blocks.push(...body.children.map(makeBlock));
      return response({ id: pageId, url: 'https://example.invalid/page' });
    }
    if (pathname === '/v1/pages/page' && opts.method === 'GET') return response({ id: pageId });
    if (pathname === '/v1/blocks/page/children') {
      if (opts.method === 'GET') {
        if (faults.failListing) throw new Error('listing interrupted');
        const offset = Number(searchParams.get('start_cursor'));
        const size = Number(searchParams.get('page_size'));
        const hasMore = offset + size < blocks.length;
        return response({
          results: blocks.slice(offset, offset + size),
          has_more: hasMore,
          next_cursor: hasMore ? String(offset + size) : null,
        });
      }
      assert.equal(opts.method, 'PATCH');
      counts.append++;
      if (faults.beforeAppend === counts.append) throw new Error('request interrupted');
      const atStart = body.position?.type === 'start';
      if (atStart) assert.equal(opts.headers['Notion-Version'], '2026-03-11');
      const after = atStart ? -1 : blocks.findIndex((b) => b.id === body.after);
      assert.ok(atStart || after >= 0);
      const created = body.children.map(makeBlock);
      blocks.splice(after + 1, 0, ...created);
      if (faults.afterAppend === counts.append) throw new Error('append response lost');
      return response({ results: created });
    }
    const id = pathname.split('/').at(-1);
    const index = blocks.findIndex((b) => b.id === id);
    if (index < 0) return response({ message: 'missing' }, 404);
    if (opts.method === 'PATCH') return response(Object.assign(blocks[index], body));
    assert.equal(opts.method, 'DELETE');
    blocks.splice(index, 1);
    if (faults.afterDelete === id) throw new Error('delete response lost');
    return response({});
  });

  return {
    blocks, counts, faults,
    sync(md) { return syncPaper(cfg, paper, md, state, () => { disk = structuredClone(state); }); },
    restart() { state = structuredClone(disk); },
    saved() { return disk; },
  };
}

const lines = Array.from({ length: 101 }, (_, i) => `New paragraph ${i + 1}`);
const markdown = lines.join('\n\n');

function assertReplaced(f, expected) {
  const { blocks } = f;
  const divider = blocks.findIndex((b) => b.id === 'divider');
  assert.deepEqual(blocks.slice(1, divider).map(text), expected);
  assert.deepEqual(blocks.slice(divider).map((b) => b.id), ['divider', 'footer', 'personal']);
  assert.equal(text(blocks.at(-1)), 'Personal note');
  assert.deepEqual(f.saved().blockIds, blocks.slice(1, divider).map((b) => b.id));
  assert.equal(f.saved().upload, undefined);
  assert.equal(f.saved().pendingDeleteIds, undefined);
}

test('an interrupted second upload preserves the old blocks and replaces them on retry', async (t) => {
  const f = fixture(t);
  f.faults.beforeAppend = 2;
  await assert.rejects(f.sync(markdown), /request interrupted/);
  assert.deepEqual(f.saved().blockIds, ['old-first', 'old-second']);
  assert.equal(f.saved().upload.blockIds.length, 98);
  f.restart();
  await f.sync(markdown);
  assertReplaced(f, lines);
});

test('an uploaded batch whose response was lost is recovered across list pages', async (t) => {
  const f = fixture(t);
  f.faults.afterAppend = 2;
  await assert.rejects(f.sync(markdown), /append response lost/);
  f.restart();
  await f.sync(markdown);
  assertReplaced(f, lines);
});

test('an interrupted deletion retries retired blocks without appending a new generation', async (t) => {
  const f = fixture(t);
  f.faults.afterDelete = 'old-second';
  await assert.rejects(f.sync(markdown), /delete response lost/);
  assert.equal(f.saved().pendingDeleteIds[0], 'old-second');
  assert.equal(f.saved().blockIds.length, lines.length);
  f.restart();
  await f.sync(markdown);
  assert.equal(f.counts.append, 2);
  assertReplaced(f, lines);
});

test('a newly created page survives failure to retrieve its header', async (t) => {
  const f = fixture(t, { existing: false });
  f.faults.failListing = true;
  await assert.rejects(f.sync('New paragraph'), /listing interrupted/);
  assert.equal(f.saved().pageId, 'page');
  f.restart();
  f.faults.failListing = false;
  await f.sync('New paragraph');
  assert.equal(f.counts.create, 1);
  assert.equal(text(f.blocks[1]), 'New paragraph');
});

test('a deleted sync header is restored on the same page without touching personal notes', async (t) => {
  const f = fixture(t);
  f.blocks.shift();
  await f.sync('Replacement content');
  assert.equal(f.counts.create, 0);
  assert.equal(f.saved().pageId, 'page');
  assert.equal(f.saved().headerId, f.blocks[0].id);
  assert.match(text(f.blocks[0]), /^Synced from Inline/);
  assertReplaced(f, ['Replacement content']);
});

test('a lost replacement-header response reuses the inserted header on retry', async (t) => {
  const f = fixture(t);
  f.blocks.shift();
  f.faults.afterAppend = 1;
  await assert.rejects(f.sync('Replacement content'), /append response lost/);
  const replacement = f.blocks[0].id;
  f.restart();
  await f.sync('Replacement content');
  assert.equal(f.counts.create, 0);
  assert.equal(f.saved().headerId, replacement);
  assertReplaced(f, ['Replacement content']);
});
