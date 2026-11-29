#!/bin/zsh
# Stops the Inline server.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
pkill -f "node $DIR/server.js" && echo "Inline stopped" || echo "Inline wasn't running"
