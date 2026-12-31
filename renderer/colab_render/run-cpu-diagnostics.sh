#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PYTHONPATH="$ROOT:${PYTHONPATH:-}"
exec "$ROOT/.venv/bin/python" -m colab_render.cli diagnose \
  --cpu-only \
  --timeout 300 \
  --heartbeat-seconds 90 \
  --heartbeat-interval 10 \
  --access-token-file /run/user/1000/colab_access_token \
  --wipe-ephemeral-token \
  "$@"
