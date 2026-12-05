// App theme: light | dark | system, saved in `inline:theme` (default dark).
// index.html applies it before first paint; this keeps it in step afterwards.
const KEY = 'inline:theme';
const mq = matchMedia('(prefers-color-scheme: dark)');

export function getTheme() {
  try { const v = JSON.parse(localStorage.getItem(KEY)); if (['light', 'dark', 'system'].includes(v)) return v; } catch {}
  return 'dark';
}

export const effectiveTheme = (t = getTheme()) => (t === 'system' ? (mq.matches ? 'dark' : 'light') : t);

export function applyTheme() {
  document.documentElement.dataset.theme = effectiveTheme();
}

export function setTheme(t) {
  try { localStorage.setItem(KEY, JSON.stringify(t)); } catch {}
  applyTheme();
  dispatchEvent(new CustomEvent('inline:theme', { detail: { theme: t } }));
}

// The quick toggle: flips what you are looking at right now.
export function toggleTheme() { setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'); }

mq.addEventListener('change', () => { if (getTheme() === 'system') applyTheme(); });
addEventListener('storage', (e) => { if (e.key === KEY) applyTheme(); });
applyTheme();
