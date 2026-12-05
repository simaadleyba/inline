# Parity checklist: everything that must still work

Derived from the code on `main` (0.3.1). Covers the reading screen, Library and Settings. Test every item on a **scratch copy** (`INLINE_HOME=<scratch> PORT=81xx`, see AGENTS.md rule 2), never on port 8110. Copy this list into the PR description and tick each item. Mark anything you could not test as **not tested** with the reason.

Test matrix: dark theme + light pages, dark theme + dark pages, light theme + light pages, light theme + dark pages. Browsers: Safari (stand-in for the Mac app's WKWebView) and Chrome. Use at least one Zotero paper with Zotero highlights, one local PDF, one numbered-citation paper and one author-year paper.

## Opening and leaving a paper

- [ ] Clicking a paper in the Library opens it at the page you last read (`paper.page`).
- [ ] Reading position is saved while scrolling (PATCH `page`, `lastOpened`) and on leaving.
- [ ] A moved/deleted PDF shows "This PDF was moved or deleted…" and returns to the Library.
- [ ] A filename-titled paper gets its title guessed from the PDF and updates in the UI (now: the tab).
- [ ] Library button and `Esc` (when nothing else is open) go back to the Library at the last folder.
- [ ] Browser title is "<paper title> — Inline" in the reader and "Inline" in the Library.
- [ ] Opening, switching and closing papers quickly does not show the wrong paper's conversations, highlights or notes (the `readerGeneration` guard).

## Document tabs (new)

- [ ] Opening a paper adds a tab, or activates it if already open.
- [ ] Switching tabs opens that paper at its saved page; its conversations, highlights and notes appear and nothing from the previous paper leaks in.
- [ ] Unsaved edits (a note being typed, a highlight note) are saved when switching tabs.
- [ ] Closing the active tab opens its neighbour; closing the last tab goes to the Library. Nothing is deleted.
- [ ] `+` goes to the Library to pick a paper.
- [ ] Tabs survive a reload and an app restart (`inline:tabs`); a tab for a missing paper is dropped cleanly.
- [ ] Active tab is clearly distinguishable in both themes. Long titles truncate; full title + authors on hover.
- [ ] Renaming (double-click the tab title) saves via PATCH, updates the tab and refreshes the BibTeX cache. Enter saves; empty name reverts.

## Viewer

- [ ] Continuous scroll through all pages; pages render sharply after scrolling and zooming.
- [ ] Page number input: type a number + Enter jumps; out-of-range ignored; field width fits the page count.
- [ ] Prev/next page buttons (new) work at the first/last page without errors.
- [ ] Zoom −/+ buttons, Fit (fit width), ⌘+ / ⌘− / ⌘0, plain + / − / 0 keys.
- [ ] Trackpad pinch: Chrome (ctrl+wheel) and Safari (gesture events), CSS-scaled then re-rendered.
- [ ] Zoom level is remembered across papers (`scale`). Fit-width stays fit-width when the window or a sidebar changes size.
- [ ] Dark pages: control and `I` key toggle it; setting persists (`darkPages`); page images invert; highlights, Zotero highlights, citation underlines, reference flash and find highlights stay visible on dark pages.
- [ ] Page/zoom pill and ask bar stay centred over the paper when the right sidebar is opened, collapsed or resized.
- [ ] PDF internal links (table of contents, figure refs, citation links) work; after following one, the "← Back to p. N" pill appears and returns to the exact spot; it hides after 30 s.

## Find in paper

- [ ] Find icon and ⌘F open the find bar; selected text (≤120 chars) prefills it.
- [ ] Typing searches the whole paper (not just rendered pages), all matches highlighted, count "n / total", "No matches" state.
- [ ] Enter / ⇧Enter, ⌘G / ⇧⌘G, ↑/↓ buttons step through matches; current match is never hidden under the find bar or header.
- [ ] Esc and × close it; Esc closes the find bar before it leaves the paper.

## Selection menu

- [ ] Selecting text in the paper shows the menu above the selection (below it near the top); it never sits under the header/tabs.
- [ ] Right-click on a selection opens the menu at the cursor.
- [ ] The menu follows the selection while scrolling and hides when it scrolls away; mousedown on the page hides it; clicking a button keeps the selection.
- [ ] Highlight (H): creates a highlight, toast "Highlighted".
- [ ] Note (N): creates a highlight and opens its note card for typing.
- [ ] Define (D), Explain (E), Reference (R): open the Companion tab (expanding a collapsed sidebar) and stream an answer card.
- [ ] Ask (A): creates a card with the follow-up box focused, placeholder "Your question about this passage…".
- [ ] Search web (S): opens a Google search for the selection in a new browser tab (also in the Mac app).
- [ ] Esc hides the menu and clears the selection. Shortcut keys don't fire while typing in an input.
- [ ] Menu is readable over light and dark pages (tint follows paper colour).

## Citations and references

- [ ] In-text citations (author-year and numbered `[2, 5]`) are underlined and show the reference on hover.
- [ ] Clicking a citation jumps to and flashes the reference entry; double-click selects instead of jumping.
- [ ] Reference (R) answers show the lookup card (title, authors, year, venue, cited-by, DOI/Link, Open PDF, Scholar).

## Companion (answers)

- [ ] Ask bar: Enter asks about the whole paper; Shift+Enter makes a new line; the box auto-grows; disabled while conversations load.
- [ ] `/` key focuses the ask bar (and opens the Companion tab).
- [ ] Slash commands: typing `/` shows the menu (`/d` Define, `/e` Explain, `/r` Reference), ↑/↓ + Enter/Tab picks, typing `/d ` directly sets the chip, Backspace at start or Esc removes the chip, commands run without a selection.
- [ ] Answers stream in with status text ("Thinking…", "Finding the reference…"), Markdown and KaTeX maths render.
- [ ] A new answer folds older ones; click a folded card to open; header/chevron folds; "N answers · Collapse all / Expand all" bar.
- [ ] Card shows mode tag, page link (jumps to page), model label (+ "· web"), "+N follow-ups", the quoted passage (click to expand).
- [ ] Follow-up box on each card: Enter sends, disabled while busy.
- [ ] Usage line under answers ("in · cached · out · searches") with hover breakdown.
- [ ] Errors: "not connected to Claude" / "can't find Claude Code" show the Set up AI / Open AI settings button (opens Settings → AI) and Retry; backend-mismatch shows "Ask as a new question"; other errors show Retry.
- [ ] Right-click a card: Copy (Markdown), Show in reference list (Reference cards), Delete with Undo toast.
- [ ] Conversations persist per paper and reload after reopening (PUT replaces the whole list: verify nothing is lost after open → ask → switch tab → back).
- [ ] Answers and follow-ups are written to the paper's notes file as before.

## Model picker and web search

- [ ] Picker shows model (Deep/Balanced/Fast = Opus/Sonnet/Haiku 5.5), effort, and web state; the choice persists (`model`, `effort`, `web`).
- [ ] All five effort levels: Low, Medium, High, Extra high, Max.
- [ ] Keys 1–3 pick a model while the menu is open; Esc and clicking outside close it.
- [ ] Web search toggle (globe) persists and only applies to questions (Ask and the ask bar), not Define/Explain/Reference; the explanation text is still reachable.
- [ ] Menu is fully visible when opening from the bottom bar (opens upward, not clipped).

## Highlights tab

- [ ] Highlight count badge on the tab.
- [ ] Inline highlights drawn on the page; clicking one opens the popover (Add/Edit note, Explain, Remove); note markers open the card.
- [ ] List: page link and quote jump to and flash the passage; note textarea autosaves (Enter blurs, Esc blurs); Explain; ✕ removes with Undo toast.
- [ ] Zotero paper: Zotero highlights, underlines and sticky notes drawn in Zotero colours; hover tip shows comment; click pins it ("Edit in Zotero").
- [ ] "From Zotero" group in the list (read-only hint, jump, Explain); refreshes when returning to the window after editing in Zotero.
- [ ] Highlights persist and appear in the notes file.

## Notes tab and Notion

- [ ] New note: Enter saves, Shift+Enter new line; note records the current page; list edits autosave; emptied note is removed on blur; page link jumps; delete with Undo.
- [ ] "Open notes file" opens the Markdown file (toast with file name).
- [ ] Notion row: "Syncing…", "Synced · N ago", errors, "Not synced yet", "Syncs once you add…"; Open ↗ (app.notion.com link); Sync now. Refreshes every 5 s while the tab is shown.
- [ ] Left toolbar Notion icon shows the same status and leads to it.
- [ ] Notion is **disconnected in the scratch copy**: do not test real syncing. Check only that the UI states render.

## Paper tools (left toolbar)

- [ ] Zotero icon opens the item in Zotero; hidden for non-Zotero papers.
- [ ] Original icon opens the paper's source (`setSourceLink` behaviour, incl. local files).
- [ ] BibTeX icon copies BibTeX (prefetched, so it works in WKWebView) with toast; also from the Library card menu.
- [ ] Theme toggle switches light/dark instantly and persists (`inline:theme`); default is dark.
- [ ] Tooltips on every icon.

## Right sidebar

- [ ] Companion / Highlights / Notes tabs switch content; actions that show an answer open the Companion tab and expand a collapsed sidebar.
- [ ] Collapse/expand animates without the pages clipping or jumping, and the paper re-fits at the end; state persists (`panelCollapsed`).
- [ ] The toggle is always reachable when collapsed.
- [ ] Drag-resize (min 300 px, leaves ≥360 px for the paper) persists (`panelW`); no resize while collapsed.
- [ ] `prefers-reduced-motion` disables the slide animation.

## Global

- [ ] Toasts (incl. Undo buttons) readable in both themes and over both paper colours.
- [ ] "Inline X.Y.Z is available" banner renders and dismisses.
- [ ] Stopped / offline page (`offline.html`, `#stopped`) still shows when the server stops and reloads when it's back.
- [ ] Heartbeat reload and service worker still work.

## Mac app (WKWebView)

- [ ] Glass blur works (`-webkit-backdrop-filter`).
- [ ] Folder pickers in Settings (native bridge) still work.
- [ ] External links (Paper ↗, Zotero, Notion, Scholar, web search) open in the default browser.
- [ ] View → Open in Browser / Copy Browser Link / Reload Page still work.
- [ ] If not tested in the actual app, say so in the PR; the owner will test it after review.

## Data safety

- [ ] No changes to `server.js`, API endpoints, notes-file format, Notion sync, Zotero reading or `mac/`.
- [ ] Existing localStorage keys unchanged; owner's settings survive the update.
- [ ] Nothing from AGENTS.md rule 4 in the diff; no remote fonts or scripts added.

## Library screen

- [ ] Tabs bar shows open papers; clicking one opens it; × closes it; Library is marked active.
- [ ] Folder tree: Local files and Zotero sections (collections, Zotero subfolders), expand/collapse, selected folder highlighted, last folder remembered (`lastNode`) and restored.
- [ ] Left sidebar collapses and expands; state persists; content re-flows.
- [ ] Breadcrumbs navigate up.
- [ ] Search all papers (debounced), Esc clears; empty-result message.
- [ ] Sort: Recently read / Date added / Title / Year, persisted (`sort`).
- [ ] Cards / List toggle (new) persists; both views show thumbnail, title, authors, status ("Not started · N pages", "p. X of Y · Z%", "File not found"), note count, source label in mixed views, progress bar.
- [ ] Thumbnails and page counts are generated lazily for new papers and appear without a reload.
- [ ] Clicking a paper opens it (and adds a tab); a missing paper shows its toast instead.
- [ ] Right-click a paper: Go to Paper ↗, Copy BibTeX; menu closes on outside click, Esc, scroll, window blur and navigation.
- [ ] New folder (Local files only): inline name, Enter/blur saves, Esc cancels.
- [ ] Add PDF (multiple), and drag-and-drop PDFs onto the window with the overlay; summary toasts for added/failed files.
- [ ] Drag a local paper onto a local folder tile or tree item moves it ("Moved to …"); Zotero items aren't draggable.
- [ ] Settings button opens Settings; Quit Inline stops the server and shows the stopped screen.
- [ ] Update banner: Download, What's new, dismiss (remembered per version).
- [ ] Theme toggle works here and matches the reader.

## Settings page

- [ ] Opens as a tab from: Library Settings button, ⌘, in the Mac app, "Set up AI"/"Open AI settings" on an answer error (opens the AI section in its change flow). Closing returns to where you were.
- [ ] First-run onboarding (empty `INLINE_HOME`) still runs as its own flow and finishes into the Library.
- [ ] Section list switches sections; breadcrumb shows the section; sidebar collapses.
- [ ] AI: shows current backend (Claude Code path, or masked API key); Change runs the full flow (Yes/No, detect, sign-in, install steps, Check again, Use Claude Code); save API key (validation errors shown); Remove API key; Cancel returns to summary.
- [ ] AI default model and effort change the same setting as the reader's picker (change one, the other reflects it); five effort levels.
- [ ] Library: Zotero Yes/No, detected Zotero folder, Choose another folder (native picker in the Mac app, server picker in a browser, "busy" handled), papers folder, notes folder, Save → "Saved", library re-renders.
- [ ] Notion: connected card, Open in Notion ↗, Change page or key (key → page flow, errors shown), Disconnect needs a second click to confirm; not-connected state with Connect Notion; Obsidian note. **Only test connect/disconnect against the scratch copy, never the real Notion connection.**
- [ ] Notion spacing fix: clear gap between "Connected to …" and the "Highlights and notes sync…" line, which is slightly larger than the mockup.
- [ ] About you: textarea (max 600) + Save → "Saved"; the value is used in prompts as before.
- [ ] Open in your browser: URL shown, Copy link (native copy in the Mac app), Open in Browser (Mac app only).
- [ ] Appearance (new): Light / Dark / System theme applies instantly everywhere and persists; System follows the OS live; default paper colour sets the same global dark-pages setting the reader uses.
- [ ] Footer: correct version number; Check for updates shows up-to-date or the update banner; Quit Inline works.
- [ ] Settings readable and usable in both themes.
