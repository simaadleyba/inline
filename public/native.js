// Bridge to the Mac app (WKWebView, messageHandlers.inline). In a regular
// browser the same calls fall back to the server.
//
// Native protocol: postMessage({ id, cmd, ...args }); the app answers with
// window.inlineNativeReply(id, result).

// The app injects window.inlineNativeInfo as a user script and exposes
// messageHandlers.inline; calls need the handler, so both must be there.
const bridge = () => window.webkit?.messageHandlers?.inline;
export const isNativeApp = () => !!(bridge() && window.inlineNativeInfo);

let seq = 0;
const pending = new Map(); // id -> resolve

window.inlineNativeReply = (id, result) => {
  const done = pending.get(String(id));
  if (!done) return;
  pending.delete(String(id));
  done(result);
};

function callNative(cmd, args = {}) {
  const id = `n${Date.now().toString(36)}${++seq}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    bridge().postMessage({ id, cmd, ...args });
  });
}

let picking = false;

// Ask for a folder. Resolves to { path }, { cancelled: true } or { busy: true }
// (a chooser is already open); throws on other failures.
export async function pickFolder(purpose, defaultPath) {
  const prompt = { zotero: 'Choose your Zotero data folder', notes: 'Choose your notes folder' }[purpose] || 'Choose your papers folder';
  if (isNativeApp()) {
    if (picking) return { busy: true };
    picking = true;
    try {
      const r = await callNative('pickFolder', { prompt, defaultPath: defaultPath || '' });
      if (typeof r === 'string') return r ? { path: r } : { cancelled: true };
      if (r?.path) return { path: r.path };
      return { cancelled: true };
    } finally {
      picking = false;
    }
  }
  const r = await fetch('/api/setup/pick-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose, defaultPath: defaultPath || undefined }),
  });
  if (r.status === 409) return { busy: true };
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.message || body.error || `Folder chooser failed (${r.status})`);
  if (body.path) return { path: body.path };
  return { cancelled: true };
}

// Open Inline's address in the default browser (native app only).
// Copy Inline's browser address. The app writes the clipboard natively (WKWebView
// can refuse page clipboard writes); resolves true when it was copied.
export async function copyBrowserLink() {
  if (!isNativeApp()) return false;
  const r = await Promise.race([callNative('copyBrowserLink'), new Promise((res) => setTimeout(() => res(null), 3000))]);
  return r == null ? true : r !== false && !r?.error;
}

export function openInBrowser(url) {
  if (isNativeApp()) {
    bridge().postMessage({ id: `n${++seq}`, cmd: 'openInBrowser', url });
    return;
  }
  window.open(url || location.origin, '_blank', 'noopener');
}
