#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="/home/kishor/sensenova-v5-editor"
PID_FILE="$BASE_DIR/logs/editor.pid"

if [[ ! -f "$PID_FILE" ]]; then
  echo "SenseNova V5 Editor is not running (no PID file)."
  exit 0
fi

PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  for _ in $(seq 1 20); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID" 2>/dev/null || true
  fi
  echo "SenseNova V5 Editor STOPPED (PID $PID)."
else
  echo "SenseNova V5 Editor PID $PID was already stopped."
fi
rm -f "$PID_FILE"
