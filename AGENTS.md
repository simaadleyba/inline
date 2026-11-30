# Inline

Shared instructions for every coding agent on this repo (Claude Code reads this through `CLAUDE.md`, Codex reads it directly). Keep it the single source: edit this file, not a tool-specific copy.

A local PDF reading companion: read papers from Zotero or a folder of PDFs, select a passage and have Claude define it, explain it, trace it to its reference, or answer questions with the whole paper as context. Highlights and notes are saved as Markdown and can sync to Notion. Public repo: github.com/simaadleyba/inline.

The owner uses Inline every day for research. **Her library, highlights, notes and Notion pages are real research data.** The rules below exist to protect them.

## Read these too, if they exist

They are gitignored and only exist in the owner's local folder, never in a clone or a cloud sandbox.

- `AGENTS.local.md`: private context (testers, known reports, how the roadmap is mirrored).
- `ROADMAP.md`: the plan and open issues. Read it before starting work. When you finish an item, move it to "Shipped" with the version; file new bugs under the next patch section and new ideas under the next feature section. Never commit it or copy its contents into tracked files.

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
2. **Test on a copy.** Copy `config.json`, `data/` and `notes/` to a scratch folder and run `INLINE_HOME=<scratch> PORT=81xx node server.js`. Before starting it:
   - Disconnect Notion in the copy: delete the copied `data/notion.json`.
   - Pin the writable folders to the copy. A copied `config.json` can hold absolute `notesDir`/`libraryDir` paths that point back at the real ones. Put `{"notion":{"disconnected":true},"notesDir":"<scratch>/notes","libraryDir":"<scratch>/library"}` in the copy's `settings.json` (it wins over `config.json`).
   - Check where it will write: `INLINE_HOME=<scratch> node -e "import('./settings.js').then(m => console.log(m.config()))"` must show `notesDir` and `libraryDir` inside `<scratch>`.
   A fresh empty `INLINE_HOME` gives the first-run onboarding. PUT endpoints (`/highlights`, `/memos`, `/threads`) replace whole lists. A test `PUT []` once wiped a real highlight.
3. **Back up first.** Back up `data/` and `notes/` before anything that touches her live install.
4. **Never commit private files.** That means `config.json`, `notes/`, `data/`, `library/`, `settings.json`, `secrets.json`, `cache/`, `dist/`, `.build/`, `ROADMAP.md`, `AGENTS.local.md`, `.env*` or `.claude/settings.local.json` (all gitignored). Never commit API keys or tokens. Don't put personal details (names, machines, testers) in tracked files; the repo is public. CI and the pre-commit hook enforce this, but don't rely on them.
5. **Ask before pushing or publishing.** Ask before `git push`, before creating a GitHub release, and before anything that publishes. Committing locally is fine. Never push to `main` directly: every change goes through a pull request (see below).
6. **Inline talks to Claude through the official CLI.** Keep using the official `claude` CLI in the app, and never read, copy or forward Claude login tokens, API keys or `secrets.json`.
7. **Work in a separate git worktree.** The installed Inline runs this folder's checked-out code directly, so never switch branches here. For code changes, make a worktree (`git worktree add ../inline-<topic> -b <branch>`), work and test there, and keep `main` checked out in this folder.

## Setup for a new clone

```sh
npm install
git config core.hooksPath .githooks   # secret + private-file check before each commit
brew install gitleaks                 # the hook uses it if it's installed
```

## Pull requests and review

Two agents work on this repo: Claude Code and Codex. Each one's pull requests are reviewed by the other. The owner decides what merges.

1. **Branch.** Work in a worktree on a new branch (rule 7). Name it after the change, e.g. `fix-zotero-old-highlights`.
2. **Commit and ask.** Commit locally, then ask the owner before pushing the branch.
3. **Open a PR** against `main` using the template in `.github/pull_request_template.md`. Fill in every section.
4. **Cross-review.**
   - A PR from Claude is reviewed by Codex when the owner asks it (in the Codex app, or with an `@codex review` comment if the Codex GitHub app is installed). Codex reads the PR with `gh pr diff <n>` and posts its review on the PR.
   - A PR from Codex is reviewed by Claude when the owner asks. Claude posts its review on the PR the same way.
   - The reviewer checks correctness, the rules above (especially data safety and private files), and that no secret or personal detail is in the diff. Address review comments with new commits on the same branch.
5. **Merge only on the owner's word.** When the owner says to merge a specific PR, the agent merges it with `gh pr merge <n> --squash --delete-branch`. Never merge on a reviewer's approval alone, and never merge with failing checks.
6. **Update the owner's folder.** After a merge, ask before running `git pull --ff-only` in the owner's main folder: it changes the code her running Inline uses (she sees it after reopening Inline). Then update `ROADMAP.md` there.

### What to report

In the PR description (template) and again in your reply to the owner after merging:

- **What changed**, in plain words, and why.
- **How it was tested**: the scratch `INLINE_HOME` and port used, what you clicked or called, what you saw. Say plainly what was not tested.
- **Data safety**: whether the change can touch notes, highlights, Zotero or Notion, and how that was checked.
- **Roadmap**: which `ROADMAP.md` items this closes or affects.
- **Private files**: confirm nothing from rule 4 is in the diff.

## Releasing

A release is a PR like any other change.

1. In a worktree branch, run `npm version X.Y.Z --no-git-tag-version`, commit "Release X.Y.Z", and open a PR. Merge it when the owner says so.
2. From up-to-date `main`, run `bin/build-app.sh` to build both DMGs. Check that each `.build/*/Inline.app` reports the new `CFBundleShortVersionString`.
3. Ask, then `gh release create vX.Y.Z dist/Inline-AppleSilicon.dmg dist/Inline-Intel.dmg --title "Inline X.Y.Z"`. Keep those file names: the update box links straight to them. Release notes start with how to update (Replace, then Open Anyway) and then say what's new in plain words.
4. Installed apps check GitHub when they open and every 6 hours, then show "Inline X.Y.Z is available".
