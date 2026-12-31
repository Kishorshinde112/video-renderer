#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$ROOT/render-colab.sh" \
  --board "$ROOT/boards/smoke_t4_5s.json" \
  --gpu T4 \
  --t4-only \
  --no-retry \
  --no-gpu-upgrade \
  --timeout 600 \
  --retrieval-timeout 120 \
  --transfer jupyter \
  --wipe-ephemeral-token \
  "$@"
