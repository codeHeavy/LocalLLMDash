#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is required to run the Local LLM Dashboard."
  echo "Install it from https://nodejs.org/ (or brew install node / apt install nodejs)."
  exit 1
fi

PORT="${DASHBOARD_PORT:-8088}"
URL="http://127.0.0.1:${PORT}"

echo "Starting Local LLM Dashboard on ${URL} ..."

if command -v open >/dev/null 2>&1; then
  (sleep 1 && open "$URL") &
elif command -v xdg-open >/dev/null 2>&1; then
  (sleep 1 && xdg-open "$URL") &
fi

exec node server.mjs
