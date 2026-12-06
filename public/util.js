export async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(url, init);
  if (!r.ok) {
    const e = new Error(`${r.status} ${url}`);
    e.status = r.status;
    try { e.userMessage = (await r.json())?.message; } catch {}
    throw e;
  }
  return r.json();
}

let toastTimer;
export function toast(msg, ms = 2200) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// A paper's BibTeX entry, fetched ahead of time (when its menu opens or the
// paper loads) so the copy can happen right inside the click.
const bib = new Map(); // id -> { promise, text }
export function prefetchBibtex(id, fresh = false) {
  let e = bib.get(id);
  if (!e || fresh) {
    e = { text: null };
    e.promise = api(`/api/papers/${id}/bibtex`).then((r) => (e.text = r.bibtex));
    e.promise.catch(() => bib.get(id) === e && bib.delete(id));
    bib.set(id, e);
  }
  return e;
}

export async function copyBibtex(id) {
  const e = prefetchBibtex(id);
  try {
    if (e.text != null) await copyText(e.text);
    else {
      try {
        // Safari only allows async clipboard writes handed over as a promise.
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': e.promise.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      } catch {
        await copyText(await e.promise);
      }
    }
    toast('BibTeX copied to clipboard');
  } catch (err) {
    console.warn('copy BibTeX failed', err);
    toast("Couldn't copy BibTeX");
  }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch (err) { if (!legacyCopy(text)) throw err; }
}

// Fallback for browsers/webviews that refuse the Clipboard API.
function legacyCopy(text) {
  const prev = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  prev?.focus?.({ preventScroll: true });
  return ok;
}

// "Paper ↗": the paper's original source, or a disabled link when there is none.
export function setSourceLink(a, url) {
  a.classList.toggle('disabled', !url);
  a.setAttribute('aria-disabled', !url);
  if (url) {
    a.href = url;
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
    a.title = `Open the paper${host ? ` at ${host}` : ''} in a new tab`;
  } else {
    a.removeAttribute('href');
    a.title = 'No DOI, arXiv or source link for this paper';
  }
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function autosize(ta) {
  if (!ta.offsetParent) return; // hidden: can't measure, keep CSS height
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight + 2, 160) + 'px';
}

// POST /api/ask and dispatch server-sent events to handlers.
export async function streamAsk(body, handlers, signal) {
  const r = await fetch('/api/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok || !r.body) throw new Error(`Request failed (${r.status})`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = /^data: (.*)$/m.exec(chunk)?.[1];
      if (ev) handlers[ev]?.(data ? JSON.parse(data) : null);
    }
  }
}
