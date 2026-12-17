#!/bin/sh
set -e

AI_URL="${AI_SERVER_URL:-http://127.0.0.1:5050}"
AI_PID=""

cleanup() {
  if [ -n "$AI_PID" ] && kill -0 "$AI_PID" 2>/dev/null; then
    kill "$AI_PID" 2>/dev/null || true
    wait "$AI_PID" 2>/dev/null || true
  fi
}
trap cleanup INT TERM

case "$AI_URL" in
  http://127.0.0.1*|http://localhost*)
    if [ "${DISABLE_LOCAL_AI:-false}" != "true" ]; then
      echo "Starting bundled CampusVision Python AI engine on port ${AI_PORT:-5050}..."
      /opt/ai-venv/bin/python /app/ai/face_server.py &
      AI_PID="$!"
    fi
    ;;
  *)
    echo "Using external AI_SERVER_URL=$AI_URL (skipping bundled AI process)"
    ;;
esac

cd /app/server
exec node index.js
