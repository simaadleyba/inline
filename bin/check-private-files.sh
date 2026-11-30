#!/bin/sh
# Fails if any given path is a private file that must never be committed (see AGENTS.md, rule 4).
# Matches at the repo root and in any subfolder (e.g. a scratch copy).
# Usage: bin/check-private-files.sh <path>...   (paths relative to the repo root)
bad=0
for f in "$@"; do
  base="${f##*/}"
  case "/$f" in
    */data/*|*/notes/*|*/library/*|*/cache/*|*/dist/*|*/.build/*) hit=1 ;;
    *) case "$base" in
         config.json|settings.json|secrets.json|ROADMAP.md|AGENTS.local.md|\
         .env*|*.dmg|*.pem|*.key|*.p12|*.sqlite|*.sqlite3|*.sqlite-*|zotero.sqlite*) hit=1 ;;
         *) case "$f" in .claude/settings.local.json|*/.claude/settings.local.json) hit=1 ;; *) hit=0 ;; esac ;;
       esac ;;
  esac
  if [ "$hit" = 1 ]; then echo "private file must not be committed: $f" >&2; bad=1; fi
done
exit $bad
