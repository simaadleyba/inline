// "A new version is available": checks the GitHub repo's latest release each
// time Inline starts, then every few hours while it runs. Only installed (packaged) apps ask; running from the source
// folder is always current. Nothing is downloaded or installed automatically:
// the app shows a banner with a link to the right installer.
import fs from 'node:fs';

export const REPO = 'simaadleyba/inline';
const FEED = process.env.INLINE_UPDATE_FEED || `https://api.github.com/repos/${REPO}/releases/latest`;
const EVERY = 6 * 3600 * 1000; // re-check this often while Inline keeps running
const RETRY = 3600 * 1000;     // after a failed check (offline), try again in an hour

// "v0.10.1" > "0.9.3"; anything after a "-" (0.3.0-beta) counts as older than the plain version.
export function isNewer(a, b) {
  const parse = (v) => {
    const [main, pre] = String(v).replace(/^v/i, '').split('-');
    return { n: main.split('.').map((x) => parseInt(x, 10) || 0), pre: !!pre };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i++) {
    const d = (x.n[i] || 0) - (y.n[i] || 0);
    if (d) return d > 0;
  }
  return !x.pre && y.pre;
}

export function makeUpdater({ version, mode, cacheFile }) {
  // The test feed also switches checks on outside the packaged app.
  const enabled = mode === 'packaged' || !!process.env.INLINE_UPDATE_FEED;
  let state = null;
  try { state = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  let running = null;
  // The saved answer is only a fallback for when GitHub can't be reached: a
  // restart always asks again, so a release published since the last check
  // shows up the next time Inline is opened.
  let checkedThisRun = false;

  async function check() {
    try {
      const r = await fetch(FEED, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Inline-update-check' },
        signal: AbortSignal.timeout(8000),
      });
      if (r.status === 404) { state = { checkedAt: Date.now(), latest: null }; } // no release published yet
      else if (!r.ok) throw new Error(`GitHub ${r.status}`);
      else {
        const j = await r.json();
        if (j.draft || j.prerelease) throw new Error('not a full release');
        state = {
          checkedAt: Date.now(),
          latest: String(j.tag_name || '').replace(/^v/i, '') || null,
          name: j.name || null,
          url: j.html_url || `https://github.com/${REPO}/releases/latest`,
          assets: (j.assets || []).map((a) => ({ name: a.name, url: a.browser_download_url })),
        };
      }
    } catch {
      state = { ...(state || {}), checkedAt: Date.now() - EVERY + RETRY };
    }
    checkedThisRun = true;
    try { fs.writeFileSync(cacheFile, JSON.stringify(state)); } catch {}
  }

  function view() {
    const latest = state?.latest || null;
    const available = enabled && !!latest && isNewer(latest, version);
    // Link straight to this Mac's installer when the release has it.
    const want = process.arch === 'arm64' ? /applesilicon|arm64/i : /intel|x64|x86/i;
    const asset = state?.assets?.find((a) => /\.dmg$/i.test(a.name) && want.test(a.name));
    return {
      current: version,
      latest,
      available,
      url: state?.url || `https://github.com/${REPO}/releases/latest`,
      download: available ? asset?.url || null : null,
    };
  }

  return {
    async status() {
      if (!enabled) return view();
      if (!checkedThisRun || !state || Date.now() - state.checkedAt > EVERY) {
        running ||= check().finally(() => { running = null; });
        await running;
      }
      return view();
    },
  };
}
