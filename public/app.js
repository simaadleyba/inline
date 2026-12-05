import './theme.js';
import { showLibrary, lastNode } from './library.js';
import { openReader, closeReader } from './reader.js';
import { toast } from './util.js';
import { checkUpdate } from './updates.js';
import { tabsInit, tabsShow, tabsDrop } from './tabs.js';
import { initOnboarding, showSettings, hideSettings, takePendingOpts } from './onboarding.js';

const lib = document.getElementById('library');
const reader = document.getElementById('reader');
const settings = document.getElementById('settings-page');

async function route() {
  const read = location.hash.match(/^#\/read\/([\w-]+)/);
  const node = location.hash.match(/^#\/lib\/(.+)$/);
  const set = location.hash.match(/^#\/settings(?:\/(\w+))?/);
  if (!set) hideSettings();
  settings.hidden = !set;
  try {
    if (set) {
      closeReader();
      lib.hidden = true;
      reader.hidden = true;
      tabsShow('settings');
      document.title = 'Settings — Inline';
      await showSettings(set[1], takePendingOpts());
    } else if (read) {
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

checkUpdate();
setInterval(checkUpdate, 6 * 3600 * 1000);
