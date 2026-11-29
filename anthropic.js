// Inline — Claude API backend (for people who use an API key instead of Claude Code).
// Same callbacks as runClaude() in server.js, so handleAsk can dispatch on the backend.

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';

export const API_MODELS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

// All three current models accept every level; the app uses the same names.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_EFFORT = 'medium';
const MAX_TOKENS = 64000;
const MAX_CONTINUATIONS = 5; // pause_turn resumes per question
const SESSION_RE = /^api_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Server-side refusal fallback exists for Opus and Sonnet, not Haiku.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const hasFallbacks = (modelId) => modelId !== API_MODELS.haiku;

// Web tools: dynamic-filtering versions where the model supports them, basic ones on Haiku.
function webTools(modelId) {
  const basic = modelId === API_MODELS.haiku;
  return [
    { type: basic ? 'web_search_20250305' : 'web_search_20260209', name: 'web_search', max_uses: 5 },
    { type: basic ? 'web_fetch_20250910' : 'web_fetch_20260209', name: 'web_fetch', max_uses: 5 },
  ];
}
const TOOL_NAMES = { web_search: 'WebSearch', web_fetch: 'WebFetch' };

const client = (apiKey, opts = {}) => new Anthropic({ apiKey, ...opts });

function resolveModel(model) {
  if (API_MODELS[model]) return API_MODELS[model];
  if (Object.values(API_MODELS).includes(model)) return model;
  return API_MODELS.sonnet;
}

// ---------------------------------------------------------------- key check

export async function verifyKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return { ok: false, error: 'invalid_key', message: 'Paste an API key first.' };
  }
  try {
    // Listing models spends no tokens.
    await client(apiKey.trim(), { maxRetries: 0, timeout: 15000 }).models.list({ limit: 1 });
    return { ok: true };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) {
      return { ok: false, error: 'invalid_key', message: 'That API key was rejected. Check that you copied the whole key and that it hasn\'t been deleted.' };
    }
    if (e instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, error: 'permission', message: 'This key doesn\'t have permission to use the API. Check the key\'s workspace and your Console billing.' };
    }
    if (e instanceof Anthropic.APIConnectionError) {
      return { ok: false, error: 'network', message: 'Couldn\'t reach api.anthropic.com. Check your internet connection.' };
    }
    if (e instanceof Anthropic.APIError) {
      return { ok: false, error: 'network', message: `The API answered with an error (${e.status ?? 'unknown'}). Try again in a moment.` };
    }
    return { ok: false, error: 'network', message: e?.message || String(e) };
  }
}

// ---------------------------------------------------------------- sessions

const sessionFile = (dir, id) => path.join(dir, id + '.json');

async function loadSession(dir, id) {
  if (!id || !SESSION_RE.test(id)) return null;
  try { return JSON.parse(await fsp.readFile(sessionFile(dir, id), 'utf8')); } catch { return null; }
}

async function saveSession(dir, id, data) {
  await fsp.mkdir(dir, { recursive: true });
  const file = sessionFile(dir, id);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data));
  await fsp.rename(tmp, file);
}

// After a mid-output fallback, blocks before the last `fallback` block that the
// next model can't take back (thinking, tool calls without results) must be left out.
function echoable(content) {
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback < 0) return content;
  const resultIds = new Set(content.filter((b) => b.tool_use_id).map((b) => b.tool_use_id));
  return content.filter((b, i) => {
    if (i >= lastFallback) return true;
    if (b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'tool_use') return false;
    if (b.type === 'server_tool_use' && !resultIds.has(b.id)) return false;
    return true;
  });
}

function paperBlock(paperText) {
  return `THE PAPER THE READER HAS OPEN (full text extracted from the PDF, with [page N] markers):\n"""\n${paperText}\n"""`;
}

function systemBlocks(system, paperText) {
  // The paper is identical for every question about it: cache it for an hour
  // (reading sessions often have gaps longer than five minutes between questions).
  const blocks = [{ type: 'text', text: system || 'You are a reading companion built into a PDF reader.' }];
  if (paperText) blocks.push({ type: 'text', text: paperBlock(paperText) });
  blocks[blocks.length - 1].cache_control = { type: 'ephemeral', ttl: '1h' };
  return blocks;
}

function refusalMessage(msg) {
  const cat = msg.stop_details?.category;
  return 'Claude declined to answer this one' + (cat ? ` (safety filter: ${cat})` : '') +
    '. Try rephrasing the question, or ask about a different part of the paper.';
}

function apiErrorMessage(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'Your Anthropic API key was rejected. Update it in Settings.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'Your API key isn\'t allowed to use this model. Check your Console workspace and billing.';
  if (e instanceof Anthropic.RateLimitError) return 'Rate limited by the Anthropic API. Wait a moment and try again.';
  if (e instanceof Anthropic.BadRequestError) {
    const m = e.error?.error?.message || e.message;
    if (/credit balance/i.test(m)) return 'Your Anthropic API credit balance is too low. Add credits at console.anthropic.com.';
    return `The API rejected the request: ${m}`;
  }
  if (e instanceof Anthropic.InternalServerError) return 'The Anthropic API is having trouble right now (it may be overloaded). Try again shortly.';
  if (e instanceof Anthropic.APIConnectionError) return 'Couldn\'t reach the Anthropic API. Check your internet connection.';
  if (e instanceof Anthropic.APIError) return `Anthropic API error ${e.status ?? ''}: ${e.message}`.trim();
  return e?.message || String(e);
}

// ---------------------------------------------------------------- ask

export function runAnthropic({ apiKey, sessionsDir, system, paperText, prompt, sessionId, model, effort, web, onDelta, onSession, onTool, onDone, onError }) {
  let killed = false;
  let finished = false;
  let stream = null;
  const done = (fn, ...args) => { if (killed || finished) return; finished = true; fn?.(...args); };

  (async () => {
    // Follow-ups load the stored conversation; an unknown or CLI session id starts fresh.
    let session = await loadSession(sessionsDir, sessionId);
    let id = session ? sessionId : 'api_' + crypto.randomUUID();
    if (!session) {
      session = { model: resolveModel(model), system: system || '', paperText: paperText || '', messages: [], tools: null, dropBlock: false };
      onSession?.(id);
    }
    if (killed) return;

    const modelId = model ? resolveModel(model) : session.model;
    const tools = web ? webTools(modelId) : [];
    const toolsKey = tools.map((t) => t.type).join(',');
    // Thinking blocks are bound to the exact prefix (system + tools + history).
    // If the tool set changes mid-conversation, let the API drop the stale ones
    // instead of rejecting the request, from then on.
    if (session.tools !== null && session.tools !== toolsKey) session.dropBlock = true;
    session.tools = toolsKey;
    session.model = modelId;

    const messages = [...session.messages, { role: 'user', content: prompt }];
    const betas = [];
    if (hasFallbacks(modelId)) betas.push(FALLBACK_BETA);
    if (session.dropBlock) betas.push(BINDING_BETA);

    const api = client(apiKey);
    const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, searches: 0 };
    let final = null;

    for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
      const params = {
        model: modelId,
        max_tokens: MAX_TOKENS,
        system: systemBlocks(session.system, session.paperText),
        messages,
        // Moves the second breakpoint forward as the conversation grows.
        cache_control: { type: 'ephemeral' },
        output_config: { effort: EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT },
        ...(tools.length ? { tools } : {}),
        ...(hasFallbacks(modelId) ? { fallbacks: 'default' } : {}),
        ...(session.dropBlock ? { thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } } : {}),
        ...(betas.length ? { betas } : {}),
      };
      stream = api.beta.messages.stream(params);
      for await (const ev of stream) {
        if (killed) return;
        if (ev.type === 'content_block_start' && ev.content_block?.type === 'server_tool_use' && TOOL_NAMES[ev.content_block.name]) {
          onTool?.(TOOL_NAMES[ev.content_block.name]);
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          onDelta(ev.delta.text);
        }
      }
      final = await stream.finalMessage();
      if (killed) return;
      const u = final.usage || {};
      usage.input += u.input_tokens ?? 0;
      usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
      usage.cacheRead += u.cache_read_input_tokens ?? 0;
      usage.output += u.output_tokens ?? 0;
      usage.searches += u.server_tool_use?.web_search_requests ?? 0;

      if (final.stop_reason === 'refusal') return done(onError, refusalMessage(final), 'refusal');
      messages.push({ role: 'assistant', content: echoable(final.content) });
      // The server-side tool loop paused: send it back as-is and it resumes.
      if (final.stop_reason !== 'pause_turn') break;
    }

    console.log(`[usage api] ${new Date().toISOString()} model=${modelId} new=${usage.input} cache_write=${usage.cacheWrite} cache_read=${usage.cacheRead} out=${usage.output} searches=${usage.searches}`);
    session.messages = messages;
    try { await saveSession(sessionsDir, id, session); } catch (e) { console.error('Could not save API session:', e.message); }
    done(onDone, usage);
  })().catch((e) => {
    if (killed || e instanceof Anthropic.APIUserAbortError) return;
    // The code lets the UI send the reader to Settings when the key stopped working.
    const code = e instanceof Anthropic.AuthenticationError ? 'invalid_key'
      : e instanceof Anthropic.APIConnectionError ? 'network' : undefined;
    if (code) done(onError, apiErrorMessage(e), code);
    else done(onError, apiErrorMessage(e));
  });

  return () => {
    if (finished || killed) return;
    killed = true;
    try { stream?.abort(); } catch {}
  };
}

// Exposed for tests.
export const _internal = { echoable, systemBlocks, resolveModel, SESSION_RE, webTools };
