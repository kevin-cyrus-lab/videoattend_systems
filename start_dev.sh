#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AI_PYTHON="$ROOT_DIR/ai/.venv/bin/python"

if [ ! -x "$AI_PYTHON" ]; then
  echo "Python virtualenv not found at ai/.venv. Creating it with uv..."
  (cd "$ROOT_DIR/ai" && uv venv .venv --python 3.13 && uv pip install --python .venv/bin/python flask flask-cors numpy opencv-python python-dotenv)
fi

if [ ! -f "$ROOT_DIR/.env" ]; then
  echo "Notice: .env not found. Using .env.example defaults (camera credentials must be configured via .env or Settings UI)."
fi

PIDS=()

cleanup() {
  echo ""
  echo "Shutting down VideoAttend services..."
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "Starting Python AI Server (port 5050)..."
(cd "$ROOT_DIR/ai" && exec "$AI_PYTHON" face_server.py) &
PIDS+=($!)

sleep 2

echo "Starting Node.js Backend Server (port 3000)..."
(cd "$ROOT_DIR/server" && exec node index.js) &
PIDS+=($!)

sleep 1

echo "Starting React Vite Frontend (port 5173)..."
(cd "$ROOT_DIR/client" && exec npm run dev) &
PIDS+=($!)

echo ""
echo "VideoAttend services running:"
echo "  Frontend Dashboard : http://localhost:5173"
echo "  Backend API        : http://localhost:3000/api/ping"
echo "  AI Face Engine     : http://127.0.0.1:5050/status"
echo "Press Ctrl+C to stop all services."

wait
