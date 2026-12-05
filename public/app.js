import './theme.js';
import { showLibrary, lastNode } from './library.js';
import { openReader, closeReader } from './reader.js';
import { toast, esc } from './util.js';
import { tabsInit, tabsShow, tabsDrop } from './tabs.js';
import { initOnboarding } from './onboarding.js';

const lib = document.getElementById('library');
const reader = document.getElementById('reader');

async function route() {
  const read = location.hash.match(/^#\/read\/([\w-]+)/);
  const node = location.hash.match(/^#\/lib\/(.+)$/);
  try {
    if (read) {
      lib.hidden = true;
      reader.hidden = false;
      tabsShow('reader', read[1]);
      await openReader(read[1]);
    } else {
      closeReader();
      tabsShow('library');
      reader.hidden = true;
      lib.hidden = false;
      document.title = 'Inline';
      await showLibrary(node ? decodeURIComponent(node[1]) : lastNode());
    }
  } catch (e) {
    if (!e.userMessage) console.error(e);
    if (e.userMessage) toast(e.userMessage, 4200);
    else toast(read ? "Couldn't open that paper" : "Couldn't load the library");
    // A paper that can't be opened (moved or deleted PDF, removed from the library) loses its tab.
    if (read && (e.missing || /^404 /.test(e.message))) tabsDrop(read[1]);
    if (read) location.hash = '#/lib/' + encodeURIComponent(lastNode());
  }
}

tabsInit();
addEventListener('hashchange', route);
route();

// First run: the setup overlay (only when the server says onboarding isn't done).
// Settings changes (library folder, Zotero) re-render the library; an open
// paper is left alone.
initOnboarding({ onChange: () => { if (!lib.hidden) route(); } });

// Offline page: the service worker shows it whenever the server is down.
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// If the server stops while this tab is open, switch to the offline page
// (a reload, which the service worker answers). Checked when you come back
// to the tab and every 20s.
async function alive() {
  try { return (await fetch('/api/ping', { cache: 'no-store' })).ok; } catch { return false; }
}
async function heartbeat() {
  if (document.hidden || window.inlineStopped) return;
  if (!(await alive()) && !(await alive())) location.reload();
}
document.addEventListener('visibilitychange', heartbeat);
setInterval(heartbeat, 20000);

// "A new version is available" banner. The server asks GitHub at most once a
// day and only for installed apps, so this is a cheap local call. Dismissing
// hides it until the next version comes out.
async function checkUpdate() {
  let u;
  try { u = await (await fetch('/api/update', { cache: 'no-store' })).json(); } catch { return; }
  if (!u?.available) return;
  let seen = null;
  try { seen = localStorage.getItem('inline.updateDismissed'); } catch {}
  if (seen === u.latest || document.getElementById('update-banner')) return;
  const el = document.createElement('div');
  el.id = 'update-banner';
  el.setAttribute('role', 'status');
  const gh = (x) => (/^https:\/\/github\.com\//.test(x || '') ? x : 'https://github.com/simaadleyba/inline/releases/latest');
  const link = esc(gh(u.download || u.url)), notes = esc(gh(u.url));
  el.innerHTML = `
    <div class="ub-text"><strong>Inline ${esc(u.latest)} is available</strong><span>You have ${esc(u.current)}. Download it and drag it into Applications; your notes and settings stay.</span></div>
    <a class="ub-go" href="${link}" target="_blank" rel="noopener">Download</a>
    <a class="ub-notes" href="${notes}" target="_blank" rel="noopener">What's new</a>
    <button class="ub-close" type="button" aria-label="Dismiss">×</button>`;
  el.querySelector('.ub-close').onclick = () => {
    try { localStorage.setItem('inline.updateDismissed', u.latest); } catch {}
    el.remove();
  };
  document.body.append(el);
}
checkUpdate();
setInterval(checkUpdate, 6 * 3600 * 1000);
