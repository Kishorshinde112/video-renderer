#!/usr/bin/env bash
# Start Video Studio V5 Renderer (REST + MCP).
# Reads configuration from .env (or ENV_FILE) if present.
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
export STUDIO_V5_ENABLED="${STUDIO_V5_ENABLED:-1}"
export STUDIO_RENDER_BACKEND="${STUDIO_RENDER_BACKEND:-colab}"
export STUDIO_ALLOW_REAL_GPU="${STUDIO_ALLOW_REAL_GPU:-1}"
export STUDIO_ALLOW_BLENDER="${STUDIO_ALLOW_BLENDER:-0}"
export PUBLIC_URL="${PUBLIC_URL:-http://127.0.0.1:${PORT}}"
export STUDIO_DATA_DIR="${STUDIO_DATA_DIR:-$ROOT/data}"

mkdir -p "$STUDIO_DATA_DIR"
exec node src/server.js
