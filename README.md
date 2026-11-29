# Inline

A local PDF reader for research papers, with Claude in the margin. Select text in a paper and:

| Key | Action | What you get |
|---|---|---|
| `D` | Define | What the term means **in this paper**, then the general meaning if it differs |
| `E` | Explain | The passage in plain language, with notation unpacked |
| `R` | Reference | Select a citation (`[12]`, `[3]–[5]`, `Hardt et al., 2016`, or a whole bibliography entry). It's matched to the reference list, looked up on Crossref / OpenAlex / arXiv / Semantic Scholar, and explained: what the paper is, what it found, and why it's cited here |
| `A` | Ask | Your own question about the selection |

Right-click a selection to get the same toolbar. Every answer has a follow-up box that continues the same conversation, plus **Copy** and **Save**. The box at the top of the panel takes questions about the whole paper (`/` focuses it). Highlights, memos and saved answers are written to one Markdown notes file per paper, and can optionally be synced to a Notion page.

Inline runs on your Mac. It's a small Node server on `localhost` with a web UI, available two ways:

- the **Inline app**, a native window, and
- **any browser** at <http://localhost:8110> (Chrome, Safari, Firefox, Dia, ...) while Inline is running.

## Install the app

Download the disk image for your Mac from the [Releases page](https://github.com/simaadleyba/inline/releases/latest). Step-by-step instructions, including the one-time "Open Anyway" step, are in [INSTALL.md](INSTALL.md).

The first time it opens, a short setup asks how to connect to Claude, where your papers are, and (optionally) which Notion page to sync to. You can change all of it later under **Settings** (the gear in the sidebar, or `⌘,` in the app).

## How it talks to Claude

Pick one during setup:

- **Claude Code (recommended if you have a Claude plan).** Inline runs the `claude` command-line tool, so answers use your Claude subscription. Setup checks whether it's installed and signed in (`claude auth status`, which spends nothing) and shows the Terminal commands to install it and sign in if it isn't. Claude Code needs a paid Claude plan.
- **Anthropic API key.** Paste a key from [console.anthropic.com](https://console.anthropic.com/settings/keys). It's checked by listing models, which costs nothing. Questions are then billed per use to your API account, separately from any Claude plan. The paper's text is prompt-cached, so follow-up questions about the same paper are much cheaper than the first one.

Both support Opus, Sonnet and Haiku, an effort setting, and optional web search for questions that need current information.

## Your library

- **Papers folder.** Choose any folder (default `~/Documents/Inline Papers`). PDFs are read where they are, and subfolders become folders in the sidebar. Renaming or moving files inside the folder in Finder keeps their highlights and notes. Dragging PDFs into Inline or using **Upload** copies them into the folder.
- **Zotero.** If you use Zotero, Inline finds your Zotero data folder and shows your library and collections, read-only. Zotero can stay open. Each paper gets **Zotero ↗**, **Paper ↗** (DOI / arXiv / URL) and **BibTeX** buttons, and its abstract and metadata are given to Claude as context.

**Search** covers both. **Recently read** collects whatever you've opened.

## Notion (optional)

Create an internal integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations), share a page with it (••• → Connections), and paste the integration secret and the page link into Settings. Inline then keeps one sub-page per paper in sync with its notes file.

## Privacy

Everything stays on your Mac: your PDFs, notes, highlights, reading history, settings and keys. The server only listens on `127.0.0.1` and rejects requests from other websites. Text leaves your machine only when you ask a question: the selection, the surrounding page text and the paper's extracted text go to Claude (through Claude Code or the API), and reference lookups query Crossref, OpenAlex, arXiv and Semantic Scholar. Notion sync, if you turn it on, sends your notes to your Notion page. The installed app asks GitHub whether a newer release exists when it starts and every few hours (it sends nothing about you or your papers). Secrets are stored in a `secrets.json` readable only by your user account and are never sent back to the browser.

Where things live:

| | App | Running from source |
|---|---|---|
| Settings, keys, reading data | `~/Library/Application Support/Inline` | this folder (`settings.json`, `secrets.json`, `data/`) |
| Papers | the folder you chose | the folder you chose (default `library/`) |
| Notes | `~/Documents/Inline/Notes` (changeable) | `notes/` (changeable) |
| Server log | `…/Application Support/Inline/data/server.log` | `data/server.log` |

## Run from source

Requires Node.js 22.13 or newer.

```sh
npm install
npm start            # http://localhost:8110
```

`bin/start.sh` starts it in the background and `bin/stop.sh` stops it. Set `PORT` to use another port. When run from source, settings and data live in this folder. `config.example.json` shows the legacy `config.json` format (`model`, `reader`, optional `zoteroDir` or `"zotero": false`), which is still read if present.

## Build the app

Needs the Xcode Command Line Tools (`xcode-select --install`) and Node + npm.

```sh
bin/build-app.sh                 # dist/Inline-AppleSilicon.dmg and dist/Inline-Intel.dmg
bin/build-app.sh --arch arm64    # one architecture only (arm64 or x64)
bin/build-app.sh --dev           # installs /Applications/Inline.app running this folder's server
```

The packaged app contains an official Node.js build (version and checksums pinned in the script), a copy of the app files with production dependencies, and a small AppKit/WebKit shell (`mac/main.swift`, compiled with `swiftc`). Only the files listed in the script are copied, never `config.json`, `data/`, `notes/` or `library/`. The app is ad-hoc signed, not notarized, which is why the first launch needs "Open Anyway".

`--dev` builds a lightweight app without bundled Node that runs `server.js` from this folder with this folder's data (it finds Node in the usual places, or set `INLINE_NODE`). It's configured with `defaults write app.inline.Inline ServerDir <folder>` and `HomeDir <folder>`. Delete both keys to go back to the packaged behavior.

The app reuses an Inline server that's already running with the same data folder (for example `npm start`). If port 8110 is taken by another program, it uses 8111. Closing the window keeps the server running for browser tabs, and **Quit** stops it. The browser's "Inline isn't running" page has a **Start Inline** button (`inline://start`) that starts it in the background.

## Releasing a new version

1. Bump `"version"` in `package.json` (for example `0.3.0`).
2. `bin/build-app.sh` to build both disk images.
3. On GitHub, create a release with the tag `v0.3.0` and attach `dist/Inline-AppleSilicon.dmg` and `dist/Inline-Intel.dmg` (keep those file names: the update box links straight to the right one).

Installed apps notice the new release within a day and show an update box. Apps run from source (and `--dev`) never show it.

## Keys

`D` `E` `R` `A` with a selection · `Esc` back to library · `I` dark pages · pinch, `⌘+` / `⌘−`, or `+` `-` to zoom (`0` fits the width) · `⌘F` find in the paper (`↩` / `⇧↩` or `⌘G` / `⇧⌘G` for next / previous) · `/` ask about the paper

In the app: `⌘,` Settings · `⇧⌘B` open in your browser · `⌘R` reload · `⌘W` close the window (Inline keeps running) · `⌘Q` quit
