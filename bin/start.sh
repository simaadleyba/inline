#!/bin/zsh
# Starts the Inline server in the background (if it isn't running already).
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8110}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$PATH"
ping() { curl -sf -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/ping"; }
ping && exit 0
cd "$DIR" || exit 1
mkdir -p data
nohup node "$DIR/server.js" >> data/server.log 2>&1 &
for i in {1..60}; do ping && exit 0; sleep 0.1; done
echo "Inline didn't start — see $DIR/data/server.log" >&2
exit 1
