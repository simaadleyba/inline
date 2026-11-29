# Inline

A local PDF reading companion: read papers from Zotero or a folder of PDFs, select a passage and have Claude define it, explain it, trace it to its reference, or answer questions with the whole paper as context. Highlights and notes are saved as Markdown and can sync to Notion. Public repo: github.com/simaadleyba/inline.

The owner uses Inline every day for research. **Her library, highlights, notes and Notion pages are real research data.** The rules below exist to protect them.

## How it fits together

- **Server:** plain Node (ES modules, no framework, Node 22.13+ for `node:sqlite`). `server.js` serves the UI and the API on `127.0.0.1:8110`.
- **UI:** static files in `public/` (PDF.js viewer, `reader.js`, `highlights.js`, `library.js`, `onboarding.js` for first-run setup and Settings, `native.js` for the Mac app bridge). Vendor libraries are served from `node_modules` under `/vendor/`; there is no build step.
- **Data home:** `settings.js` splits code (`ROOT`) from data (`HOME = INLINE_HOME || ROOT`).
  - Run from source, data lives in this folder: `data/`, `notes/`, `library/`, `config.json`, `settings.json`, `secrets.json` (mode 600), `cache/`.
  - The installed app uses `~/Library/Application Support/Inline`, `~/Documents/Inline Papers` and `~/Documents/Inline/Notes`.
- **Claude:** `server.js` runs the official CLI, `claude -p --output-format stream-json …`, with the full paper text in the system prompt so it is prompt-cached. `setup.js` finds the CLI and checks sign-in with `claude auth status --json`. `anthropic.js` is the optional API-key backend (`@anthropic-ai/sdk`, models `claude-{opus,sonnet,haiku}-5-5`). Inline never touches Claude credentials.
- **Zotero:** `zotero.js` reads a copy of `zotero.sqlite` (read-only, refreshed when the file changes), including annotations made in Zotero's PDF reader (`itemAnnotations` types 1, 2, 5). Inline never writes to Zotero.
- **Notion:** `notion.js` does a one-way sync of each paper's notes file to a sub-page of the user's reading-notes page. Content below the page's footer line is the user's own and is never touched.
- **Other:** `lookup.js` (reference lookup: Crossref, OpenAlex, arXiv, Europe PMC, Semantic Scholar), `cite.js` (BibTeX), `update.js` (GitHub release check, installed app only).
- **Mac app:** `mac/main.swift` is an AppKit + WKWebView shell with the `inline://` URL scheme. It bundles official Node and the app files. `bin/build-app.sh` builds `dist/Inline-AppleSilicon.dmg` and `dist/Inline-Intel.dmg`. These are ad-hoc signed, not notarized, so users click "Open Anyway" once per version.
- **The owner's own setup:** `/Applications/Inline.app` was installed with `bin/build-app.sh --dev`. It runs *this folder's* `server.js` with *this folder's* data (`defaults` keys `ServerDir`/`HomeDir` on `app.inline.Inline`). Code changes reach her when she quits and reopens Inline. Changes to `mac/` need `bin/build-app.sh --dev` again.

## Rules

1. **Never write to the live Inline.** Port 8110 is the owner's running Inline on her real data. Read-only GETs are fine. Don't POST/PUT/PATCH/DELETE to it, don't stop or restart it without asking, and don't start a dev server on 8110 (`.claude/launch.json` runs `npm start` on 8110, so don't use it while her Inline is running).
2. **Test on a copy.** Copy `config.json`, `data/` and `notes/` to a scratch folder and run `INLINE_HOME=<scratch> PORT=81xx node server.js`. Before anything could sync, disconnect Notion in the copy: delete the copied `data/notion.json` and put `{"notion":{"disconnected":true}}` in its `settings.json`. A fresh empty `INLINE_HOME` gives the first-run onboarding. PUT endpoints (`/highlights`, `/memos`, `/threads`) replace whole lists. A test `PUT []` once wiped a real highlight.
3. **Back up first.** Back up `data/` and `notes/` before anything that touches her live install.
4. **Never commit private files.** That means `config.json`, `notes/`, `data/`, `library/`, `settings.json`, `secrets.json`, `cache/` or `dist/` (all gitignored). Don't put personal details in tracked files; the repo is public.
5. **Ask before pushing or publishing.** Ask before `git push`, before creating a GitHub release, and before anything that publishes. Committing locally is fine.
6. **Run Claude Code via the CLI.** Keep using the official `claude` CLI and never read, copy or forward Claude login tokens.

## Releasing

1. Run `npm version X.Y.Z --no-git-tag-version`, then commit "Release X.Y.Z".
2. Run `bin/build-app.sh` to build both DMGs. Check that each `.build/*/Inline.app` reports the new `CFBundleShortVersionString`.
3. Ask, then `git push` and `gh release create vX.Y.Z dist/Inline-AppleSilicon.dmg dist/Inline-Intel.dmg --title "Inline X.Y.Z"`. Keep those file names: the update box links straight to them. Release notes start with how to update (Replace, then Open Anyway) and then say what's new in plain words.
4. Installed apps check GitHub when they open and every 6 hours, then show "Inline X.Y.Z is available".

## Planned next

- An "Open in Zotero" button on each Zotero highlight in the Highlights tab. It opens Zotero's reader at that annotation (`zotero://open-pdf/library/items/<attachmentKey>?page=N&annotation=<key>`) to edit or delete it there.
- A Zotero health line in Settings → Library, e.g. "Zotero: 246 papers · 118 highlights and notes on 9 papers".
- Highlights made on a paper's other PDF attachments: list them even though they can't be drawn on the PDF Inline shows.
- Zotero text annotations (type 6) shown like sticky notes.
- The app should replace an older running Inline (a version mismatch in `/api/ping`) instead of reusing it.
- A short "What's new" note the first time a new version opens.

## Open issue

A tester on 0.3.1 (confirmed via `/api/ping`) doesn't see her Zotero highlights; on the owner's Mac they work, including live. Still to find out: were they made in Zotero's own reader (not Preview or another app), and is the item's PDF the one Inline opens? `GET /api/papers/<id>/zotero-annotations` on her machine shows what Inline finds.
