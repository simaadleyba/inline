#!/bin/sh
# Fails if any given path is a private file that must never be committed (see AGENTS.md, rule 4).
# Usage: bin/check-private-files.sh <path>...   (paths relative to the repo root)
bad=0
for f in "$@"; do
  case "$f" in
    config.json|settings.json|secrets.json|ROADMAP.md|AGENTS.local.md|\
    data/*|notes/*|library/*|cache/*|dist/*|.build/*|\
    .env|.env.*|*/.env|*/.env.*|.claude/settings.local.json|\
    *.dmg|*.pem|*.key|*.p12|zotero.sqlite*|*.sqlite|*.sqlite3)
      echo "private file must not be committed: $f" >&2; bad=1 ;;
  esac
done
exit $bad
