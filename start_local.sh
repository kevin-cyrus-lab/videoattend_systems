#!/bin/bash
set -e

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="$HOME/.local/node-v24.22.2-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node binary not found in PATH or $HOME/.local/node-v24.22.2-darwin-arm64/bin"
  exit 1
fi

AI_PY="$ROOT_DIR/ai/.venv/bin/python"
if [ ! -x "$AI_PY" ]; then
  echo "ERROR: Python virtualenv not found at $AI_PY"
  exit 1
fi

PIDS=()
CLEANED=0
cleanup() {
  if [ "$CLEANED" -eq 1 ]; then
    return
  fi
  CLEANED=1
  echo ""
  echo "Stopping CampusVision services..."
  for pid in "${PIDS[@]}"; do
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "1/3 Starting Python AI Engine on http://127.0.0.1:5050 ..."
(cd "$ROOT_DIR/ai" && exec "$AI_PY" face_server.py) &
PIDS+=($!)

echo "2/3 Starting Node Backend on http://localhost:3000 ..."
(cd "$ROOT_DIR/server" && exec node index.js) &
PIDS+=($!)

echo "3/3 Starting React Dashboard on http://localhost:5173 ..."
(cd "$ROOT_DIR/client" && exec npm run dev -- --host) &
PIDS+=($!)

echo ""
echo "All 3 CampusVision services starting! Open: http://localhost:5173"
echo "Press Ctrl + C to stop everything."
wait
