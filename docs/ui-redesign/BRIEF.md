# UI redesign: implementation brief (Reader, Library, Settings)

For the agent implementing this (Codex or Claude Code). Read `AGENTS.md` first; its rules win over anything here.

**Goal:** make the three screens look and behave like the approved mockups (open them in a browser and click around), **without losing or changing any existing capability**:

- Reading screen: `mockup-reading-v2.3.html`
- Library: `mockup-library-v2.html` (see "Library" below)
- Settings: `mockup-settings.html` (see "Settings" below)

The mockups are demos with fake data; build their look on top of the real code. `PARITY.md` lists every capability that must still work. The owner uses Inline every day on real research data, so a regression is worse than an unfinished restyle.

## Scope

### In scope (the only behaviour changes)

1. **Document tabs.** Several papers open at once, shown as tabs across the top.
2. **App theme: light and dark.** A toggle in the left toolbar. Today the app is dark only.
3. **Paper-aware glass.** Floating controls (page/zoom pill, ask bar, selection menu, left toolbar) use translucent "liquid glass". Their tint follows the **paper colour** (light pages → light glass, dark pages → dark glass), **not** the app theme. This is a firm decision; a version where glass followed the theme was tried and rejected.
4. **Relocation and restyle** of every existing control as mapped below.
5. **Library:** collapsible left sidebar, and a Cards / List view toggle (both new, small).
6. **Settings** becomes a full page that opens as a tab, with one new section, **Appearance**. Everything else in Settings is a redesign of what exists.

### Out of scope

- No new features beyond the three above. No changes to `server.js`, the API, data formats, notes files, Notion sync, Zotero reading, `mac/main.swift`, or prompts.
- **Continuous scroll already exists** (PDF.js viewer). Don't rebuild the viewer.
- **Right sidebar collapse already exists** (`setCollapsed` in `reader.js`, with careful re-fit logic). Keep that logic; only restyle and move the toggle button.
- Don't copy the mockups' demo behaviour (fake papers, fake toasts, `/summarize`, `/cite`, three effort levels, fake version numbers). Where the mockup and the current app disagree on *what a control does*, the current app wins.

## Architecture rules

- **No build step, no framework, no new dependencies.** Plain ES modules in `public/`, as today.
- **No remote resources.** The mockup loads Google Fonts; the app must not. Use the existing `--sans` stack. Real pages are PDF.js canvases, so the mockup's serif "paper" styling doesn't apply.
- **Keep element IDs that JS depends on**, or rename them in the JS in the same commit. `reader.js`, `highlights.js`, `memos.js` look up many IDs (`page-input`, `page-count`, `zoom-in`, `zoom-out`, `zoom-fit`, `invert`, `find-open`, `find-bar`, `open-zotero`, `open-source`, `copy-bibtex`, `doc-title`, `back`, `paper-ask`, `ask-chip`, `cmd-menu`, `model-btn`, `model-menu`, `threads`, `threads-bar`, `hl-list`, `hl-count`, `memo-new`, `memo-list`, `notion-row`, `open-notes-file`, `panel`, `panel-toggle`, `resizer`, `sel-toolbar`, `back-pill`, `toast`, `tab-companion`, `tab-highlights`, `tab-notes`, `panel-title`). Grep before removing anything.
- **Hard-coded header offsets.** `reader.js` (`showToolbar`: 54/56) and `highlights.js` (`showTip`, `showPop`: 54) clamp popups below a 54 px header. Update them to the new header height (tabs bar + doc header) or read it from the DOM.
- **WKWebView (Mac app).** Use `-webkit-backdrop-filter` alongside `backdrop-filter`. Test in Safari as the closest stand-in. Clipboard (BibTeX copy) and `window.open` behave differently in WKWebView; don't change how they are called.
- **localStorage keys** use the existing `store` helper (`inline:` prefix). Existing keys (`darkPages`, `scale`, `panelCollapsed`, `panelW`, `model`, `effort`, `web`, and the library's keys) must keep their names and meaning so the owner's settings survive the update. New keys: `inline:theme` (`light` | `dark` | `system`), `inline:tabs`, `inline:libView` (`cards` | `list`), `inline:libSidebarCollapsed`.

## Document tabs: how to build them safely

The reader is built around **one** open paper (`S` in `reader.js`, one PDF.js viewer, `openReader(id)` / `closeReader()`). Keep it that way.

- A tab is just a paper ID. The tab list (`[{ id, title }]`, plus which is active) lives in `inline:tabs`.
- **Switching tabs = navigating** to `#/read/<id>`, which runs the existing `closeReader()` → `openReader(id)` path. That path already saves the page, flushes conversations, highlights and notes, and restores the page on reopen. Don't keep several viewers or `S` objects alive.
- Opening a paper from the Library adds a tab (or activates it if already open). The `+` button goes to the Library to pick a paper.
- Closing the active tab opens its neighbour; closing the last tab goes to the Library. Closing a tab never deletes anything.
- A tab whose paper is missing (moved/deleted PDF, `paper.missing`) is dropped with the existing toast, not left broken.
- Tab title = `paper.title`, updated on rename and when the title is guessed from the PDF. Tooltip = authors · venue (what the title tooltip shows today).
- Known limitation, same as today: leaving a paper aborts an answer that is still streaming. Don't change that in this PR; mention it in the PR.
- Keyboard: `Esc` still goes to the Library (unchanged). Optional: ⌘1–9 to switch tabs, only if it doesn't collide with the model picker's 1–3 keys (those only fire while the model menu is open).

## Theme and glass

- Theme via CSS variables: `:root[data-theme="light"]` and `:root[data-theme="dark"]`, as the mockup does. Move today's colours (`styles.css :root`) into the dark set unchanged, so **dark mode looks like today's colours** in the new layout. Default theme: dark (today's look), saved in `inline:theme`.
- Everything restyles with the theme: reader, sidebar cards, menus, selection toolbar, toast, update banner, Library, Settings/onboarding overlay (`onboarding.css`), stopped screen.
- Paper colour = the existing **dark pages** setting (`darkPages`, `I` key, `.dark-pages` on `#viewer`). It is independent of theme: light pages in dark theme and dark pages in light theme are both allowed. Put a class on `<body>` or `#reader` when pages are dark and use it to switch the glass tint (mockup: `body.page-dark`).

## Element mapping (current → new)

| Current (index.html / JS) | New place and look (mockup) | Notes |
|---|---|---|
| `#back` "← Library" in top bar | Library button at the far left of the tabs bar (`#btn-library`) | Same action: `toLibrary()`. |
| `#doc-title` (editable, in top bar) | Title shown in the active tab | **Renaming must still work**: double-click the active tab title to edit (contenteditable, Enter to save, same PATCH + `prefetchBibtex`). No title in the doc header. |
| `#page-input` / `#page-count` | Centered glass pill: ‹ page / count › | Keep the editable page number (type + Enter). Add prev/next buttons (new, trivial: `currentPageNumber ± 1`). |
| `#zoom-out` `#zoom-fit` `#zoom-in` | Same pill, after a separator | **Keep Fit** (fit width); the mockup omits it. Pinch, ⌘± and ⌘0 unchanged. |
| `#invert` (dark pages ◐) | Light/Dark paper segmented control in the pill | Same `darkPages` setting and `I` shortcut; segmented control shows its state. |
| Pill position | Centered over the paper; re-centres when either sidebar opens/collapses or is resized | Floating, one glass layer, no inner borders. |
| `#find-open` | Left toolbar, Find icon | ⌘F, ⌘G, ⇧⌘G unchanged. Find bar (`#find-bar`) stays functionally identical, restyled as glass near the top of the paper; update `keepMatchVisible()` if its position changes. |
| (new) | Left toolbar, Theme toggle | `inline:theme`. |
| Notion status (`#notion-row` in Notes tab) | Left toolbar Notion icon **plus** the existing row in Notes | Icon tooltip shows the same status text as `refreshNotion()`; click opens the Notes tab. Keep the row (Sync now, Open ↗, errors) in the Notes tab. |
| `#open-zotero` "Zotero ↗" | Left toolbar Zotero icon | Hidden when `paper.zoteroLink` is empty, as today. |
| `#open-source` "Paper ↗" | Left toolbar "Original" icon | Same `setSourceLink()` behaviour. |
| `#copy-bibtex` | Left toolbar BibTeX icon | Same `copyBibtex()`; same toast. |
| Right rail (`.rail`, icon buttons) | Full-width square tabs at the top of the right sidebar: Companion · Highlights · Notes | Keep `switchTab()`; keep the highlight count (`#hl-count`) on the Highlights tab. |
| `#panel-toggle` | Sidebar toggle at the right end of the doc header (consistent icon) | Same `setCollapsed()`, same animation/re-fit logic, same `panelCollapsed` key. When collapsed, the toggle must stay visible so it can reopen. |
| `#resizer` | Kept on the sidebar's left edge | Same min/max and `panelW`. |
| `#paper-ask` (top of Companion tab) | Bottom glass ask bar, centered on the paper: input in the middle, web-search globe + model picker on the right | Same submit logic (Enter asks about the paper), **same slash commands** `/d` `/e` `/r` with the chip and menu (no visible "/" button, per design). Answers still appear as cards in the Companion tab. `/` key still focuses it. Hint text can go. |
| Model picker (`#model-btn`, `#model-menu`) | In the ask bar; menu opens upward | Models labelled Deep (Opus 5.5) / Balanced (Sonnet 5.5) / Fast (Haiku 5.5). **Keep all five effort levels** (Low…Max; the mockup shows three). Keep the 1–3 keys, Escape, and the web-search explanation. |
| Web search toggle (inside model menu today) | Globe button in the ask bar | Same `picker.web` / `web` key. Also keep it in the menu or drop it there, either is fine. |
| `#sel-toolbar` | Glass selection menu with icons + labels: Highlight, Note, Define, Explain, Reference, Ask, Search web | Same `act(mode)`, same H/N/D/E/R/A/S keys, right-click opens it at the cursor, follows scroll. Tint follows paper colour. |
| Threads (`#threads`, cards) | Margin answer cards (mockup style: tag, quote, answer, footer) | All card behaviour kept: fold/unfold, collapse-all bar, follow-up box, page link, model label, usage line, lookup card, error + Retry + Set up AI, right-click menu (Copy, Show in reference list, Delete + Undo). |
| Highlights tab (`#hl-list`) | Mockup highlight list style | All behaviour kept, including the Zotero group. |
| Notes tab (`#memo-new`, `#memo-list`) | Mockup note card style | All behaviour kept. |
| `#back-pill` | Restyled as glass, near the top of the paper | Same behaviour. |
| Highlight popover, Zotero tip, card menu, toast | Restyled to theme/glass | Same behaviour. |

The left toolbar is a thin floating glass strip and is not collapsible in V2.3. The right sidebar is collapsible.

## Library (`mockup-library-v2.html`)

Same data and actions as today (`library.js`, `#library` in `index.html`); new layout and style. The tabs bar from the reader is shown here too (with the Library button active), so open papers stay one click away.

| Current | New place and look | Notes |
|---|---|---|
| Top bar brand "Inline" | Gone; the tabs bar sits at the top | |
| (none) | Tabs bar with open papers and `+` | Same tab list as the reader (`inline:tabs`). Clicking a tab opens that paper; × closes it. |
| `#sidebar` with `#tree` | Collapsible left sidebar: "Local files" and "Zotero" sections with the folder/collection tree | Same tree data (`/api/tree`), same expand/collapse, same drop targets for moving papers. New: collapse toggle in the header (`inline:libSidebarCollapsed`). |
| `#settings` (sidebar) | Sidebar footer "Settings" | Opens the Settings page (see below). |
| `#quit` (sidebar) | Sidebar footer "Quit Inline" | Same `/api/quit` + stopped screen. |
| `#crumbs` | Breadcrumbs in the library header, next to the sidebar toggle | Same links. |
| `#lib-search` | Search field in the header | Same debounce, Esc clears, searches all papers. |
| `#sort` `<select>` | Custom sort menu (Recently read / Date added / Title / Year) | Same `sort` key and sort functions. Keyboard accessible. |
| (none) | Cards / List view toggle | **New.** Cards = grid as today. List = rows with a small thumbnail, title, authors, status. Saved in `inline:libView`. Both views keep every card behaviour below. |
| `#new-folder` | "New folder" button | Same inline-name flow, only in Local files. |
| `#add-pdf` + `#file-input` | "Add PDF" button | Same upload, multiple files, toasts. |
| (none) | Theme toggle in the header | Same `inline:theme` as everywhere. |
| `#folders` tiles | Folder tiles above the papers | Same click-to-open, drop-to-move on local folders, counts. |
| `#grid` cards | Glass-info paper cards: real thumbnail (`/api/papers/:id/thumb`; the mockup's fake page preview is just a stand-in), progress bar, title, authors, status line, source label | Same status text (`status(p)`), note count, missing state, drag to move (local only), lazy thumbnail generation. |
| `#card-menu` | Glass context menu: "Go to Paper ↗", "Copy BibTeX" | Same actions. |
| `#drop-overlay` | Restyled overlay "Drop PDFs to add them here / Files will be added to the current folder" | Same behaviour. |
| `#update-banner` (body-level, app.js) | Banner at the top of the library stage | Same `/api/update` data, Download, What's new, dismiss key `inline.updateDismissed`. Must still appear when a paper is open (keep it visible in the reader too, or at least don't lose it). |

## Settings (`mockup-settings.html`)

Today Settings is an overlay (`onboarding.js` → `openSettings()`, styled by `onboarding.css`) with tabs AI / Library / Notion / About you / Open in your browser. The redesign is a **full page that opens as a tab** in the tabs bar ("Settings ×"), with a left section list and the panel on the right. **All section logic, flows and API calls stay as they are**; reuse the existing panel functions (`aiSummary`, `aiPanel`, `libraryPanel`, `notionSummary`, `notionPanel`, `aboutPanel`, `browserPanel`) and restyle their markup. Only **Appearance** is new.

- Route: `#/settings` (optionally `#/settings/<section>`). Closing the Settings tab returns to where you were. Every existing entry point must open it: Library "Settings" button, the Mac app's ⌘, (`window.inlineOpenSettings(section)`), the `inline:settings` event (used by "Set up AI" / "Open AI settings" on answer errors, with `{ section, flow }`), and Esc/× closes it.
- **First-run onboarding stays an overlay flow** (welcome → AI → library → Notion → done). Restyle it to the new theme but don't turn it into the Settings page.
- After saving library/Zotero settings, the library still re-renders (`onChange`), and an open paper is left alone.

| Current | New | Notes |
|---|---|---|
| Overlay header "Settings" + × | Page header with sidebar toggle, breadcrumb "Settings / <section>", theme quick-toggle | |
| `.ob-tabs` | Left sidebar section list: AI, Library, Notion, About you, Open in your browser, **Appearance** | Footer: "Inline <version>" (from `/api/ping` `version`), "Check for updates", "Quit Inline". |
| AI summary / flow | AI panel: connection card (Claude Code path, or API key masked + "billed per use"), Change, Remove API key; the Yes/No + install + API key flow | Same states and endpoints, including detect/sign-in/"Check again" steps the mockup doesn't show. |
| (model/effort only in the reader picker) | AI panel "Default model" cards (Deep/Balanced/Fast) and "Default effort" | **Same setting as the reader picker** (`model`, `effort` keys), not a second one. Show all five effort levels. |
| Library panel | Library panel: Zotero Yes/No, detected Zotero folder radio + "Choose another folder…", Papers folder, Notes folder, Save | Same detection, native/server folder pickers, validation and save. |
| Notion summary / flow | Notion panel: "Connected to “<page>”" card, Open in Notion ↗, Change page or key, Disconnect (click twice to confirm); not-connected state with Connect Notion; the key → page connect flow; Obsidian "coming soon" note | Same endpoints and confirm step. **Fix requested by the owner:** add more vertical space between the "Connected to …" title and the "Highlights and notes sync to a page per paper inside it." line, and make that sentence slightly larger than in the mockup. |
| About you | About you: "What do you study?" textarea + Save | Same field (max 600) and save. |
| Open in your browser | Same text, URL, Copy link, Open in Browser | Copy uses the native bridge in the Mac app (`copyBrowserLink`); Open in Browser only in the Mac app, as today. |
| (none) | **Appearance (new):** App theme Light / Dark / System; Default paper colour Light / Dark with previews | Theme = `inline:theme`; System follows `prefers-color-scheme` live. Paper colour = the existing global `darkPages` setting (the same one the reader toggles). Change the mockup's hint to "Can also be switched while reading" (it is global, not per paper). |
| (none) | "Check for updates" | Calls `/api/update` and shows "You're up to date" or the update banner. No server changes; in a source checkout it may report nothing, which is fine. |

## Workflow (data safety)

1. Never work in or write to the owner's live folder or port 8110 (AGENTS.md rules 1, 7). Work in a fresh clone or a worktree on a new branch, e.g. `reading-screen-redesign`.
2. Test on a scratch copy exactly as AGENTS.md rule 2 says: `INLINE_HOME=<scratch> PORT=81xx node server.js`, Notion disconnected in the copy, `notesDir`/`libraryDir` pinned inside the scratch folder. Never send PUT/POST/PATCH/DELETE to 8110.
3. Small, reviewable commits, each leaving the app working. Suggested order:
   1. Theme variables (dark = today's colours) + light theme, no layout change.
   2. New layout: tabs bar shell, doc header with pill, left toolbar, relocated controls (IDs kept).
   3. Right sidebar tabs and card restyle.
   4. Bottom ask bar + model picker.
   5. Glass + paper-aware tint, selection menu.
   6. Document tabs behaviour.
   7. Library redesign.
   8. Settings page redesign + Appearance section (incl. the Notion spacing fix).
   9. Light theme for remaining overlays (onboarding, toasts, banner, stopped page).
4. Go through **every item in `PARITY.md`** (all three screens) on the scratch instance, in both themes and both paper colours, in Safari (WebKit) and Chrome. Tick each box in the PR description; for anything you could not test, say so plainly.
5. Never commit private files (AGENTS.md rule 4). Don't touch `config.json`, `notes/`, `data/`, `library/`, `settings.json`, `secrets.json`, `ROADMAP.md`.
6. Push the branch and open a PR against `main` using the PR template. Never push to `main`, never force-push, never merge. The owner reviews; Claude Code reviews the PR against `PARITY.md`; the owner says when to merge.
7. Bump the service-worker cache name in `public/sw.js` only if you change `offline.html`.
