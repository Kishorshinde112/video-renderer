#!/usr/bin/env bash
# Convenience background launcher for Video Studio (uses .env in this directory).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

ENV_FILE="${ENV_FILE:-$ROOT/.env}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

export PORT="${PORT:-8788}"
export PUBLIC_URL="${PUBLIC_URL:-http://127.0.0.1:${PORT}}"
export STUDIO_DATA_DIR="${STUDIO_DATA_DIR:-$ROOT/data}"

mkdir -p "$STUDIO_DATA_DIR"
pkill -f "node src/server.js" 2>/dev/null || true
nohup node src/server.js > "$ROOT/server.log" 2>&1 &
sleep 2
cat "$ROOT/server.log"
echo "PUBLIC URL: $PUBLIC_URL"
