// "A new version is available" banner. The server asks GitHub at most once a
// day and only for installed apps, so this is a cheap local call. Dismissing
// hides it until the next version comes out. The banner sits under the tabs
// bar (library and reader alike); --banner-h makes the screens below it shift down.
import { esc } from './util.js';

const gh = (x) => (/^https:\/\/github\.com\//.test(x || '') ? x : 'https://github.com/simaadleyba/inline/releases/latest');

function setOffset() {
  const el = document.getElementById('update-banner');
  document.documentElement.style.setProperty('--banner-h', el ? el.offsetHeight + 'px' : '0px');
}

// force: show it even if dismissed (the "Check for updates" button). Returns the server's answer, or null on failure.
export async function checkUpdate({ force = false } = {}) {
  let u;
  try { u = await (await fetch('/api/update', { cache: 'no-store' })).json(); } catch { return null; }
  if (!u?.available) return u || {};
  let seen = null;
  try { seen = localStorage.getItem('inline.updateDismissed'); } catch {}
  if ((seen === u.latest && !force) || document.getElementById('update-banner')) return u;
  const el = document.createElement('div');
  el.id = 'update-banner';
  el.setAttribute('role', 'status');
  const link = esc(gh(u.download || u.url)), notes = esc(gh(u.url));
  el.innerHTML = `
    <span class="ub-dot" aria-hidden="true"></span>
    <div class="ub-text"><strong>Inline ${esc(u.latest)} is available</strong><span>You have ${esc(u.current)}. Download it and drag it into Applications; your notes and settings stay.</span></div>
    <a class="ub-go" href="${link}" target="_blank" rel="noopener">Download</a>
    <a class="ub-notes" href="${notes}" target="_blank" rel="noopener">What's new</a>
    <button class="ub-close" type="button" aria-label="Dismiss">×</button>`;
  el.querySelector('.ub-close').onclick = () => {
    try { localStorage.setItem('inline.updateDismissed', u.latest); } catch {}
    el.remove();
    setOffset();
  };
  document.body.append(el);
  setOffset();
  return u;
}
addEventListener('resize', setOffset);
