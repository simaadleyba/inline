#!/bin/zsh
# Retired: the AppleScript launcher was replaced by a real app.
# This now builds the dev-mode Inline.app (runs this folder's server.js with this folder's data).
exec "$(dirname "$0")/build-app.sh" --dev "$@"
