#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="/home/kishor/sensenova-v5-editor"
LOG_DIR="$BASE_DIR/logs"
PID_FILE="$LOG_DIR/editor.pid"
HOST="${EDITOR_HOST:-127.0.0.1}"
PORT="${EDITOR_PORT:-8120}"

mkdir -p "$LOG_DIR" "$BASE_DIR/data"

if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "SenseNova V5 Editor is already running (PID $(cat "$PID_FILE")) at http://$HOST:$PORT"
  exit 0
fi

export SENSENOVA_MODE="${SENSENOVA_MODE:-mock}"
export SENSENOVA_ALLOW_LIVE_GPU_SWITCH="${SENSENOVA_ALLOW_LIVE_GPU_SWITCH:-0}"
export SENSENOVA_ALLOW_CREATE_RUNTIME="${SENSENOVA_ALLOW_CREATE_RUNTIME:-0}"

setsid nohup "$BASE_DIR/.venv/bin/uvicorn" editor.server:app \
  --app-dir "$BASE_DIR" \
  --host "$HOST" \
  --port "$PORT" \
  --log-level info \
  < /dev/null > "$LOG_DIR/editor.log" 2>&1 &
echo $! > "$PID_FILE"

for _ in $(seq 1 20); do
  if curl -sf "http://$HOST:$PORT/health" >/dev/null 2>&1; then
    echo "SenseNova V5 Editor STARTED (PID $(cat "$PID_FILE")) — http://$HOST:$PORT (auth required on /mcp and /v1/*)"
    exit 0
  fi
  sleep 0.25
done

echo "ERROR: SenseNova V5 Editor failed to start; check $LOG_DIR/editor.log" >&2
exit 1
