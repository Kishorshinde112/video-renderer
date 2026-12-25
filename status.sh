#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="/home/kishor/sensenova-v5-editor"
PID_FILE="$BASE_DIR/logs/editor.pid"
TOKEN_FILE="${EDITOR_TOKEN_FILE:-$BASE_DIR/data/editor.token}"
HOST="${EDITOR_HOST:-127.0.0.1}"
PORT="${EDITOR_PORT:-8120}"

echo "=== SenseNova V5 AI Video Editor Status ==="
if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  PID="$(cat "$PID_FILE")"
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://$HOST:$PORT/health" || echo 'ERR')"
  echo "Editor: RUNNING (PID $PID) HTTP $CODE (http://$HOST:$PORT)"
  if [[ -f "$TOKEN_FILE" ]]; then
    echo ""
    echo "=== Runtime & Actual V5 Backend Health (Read-Only) ==="
    TOKEN="$(cat "$TOKEN_FILE")"
    curl -sf -H "Authorization: Bearer $TOKEN" "http://$HOST:$PORT/v1/runtime/status" \
      | "$BASE_DIR/.venv/bin/python" -m json.tool || echo "(status unavailable)"
  fi
else
  echo "Editor: STOPPED"
fi
