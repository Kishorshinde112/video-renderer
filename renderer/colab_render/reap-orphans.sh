#!/usr/bin/env bash
set -euo pipefail
ROOT="${COLAB_RENDER_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
LOG="${COLAB_WATCHDOG_LOG:-$ROOT/watchdog.log}"
ADC_PATH="${COLAB_ADC_PATH:-/data/state/secrets/colab_adc.json}"
mkdir -p "$(dirname "$LOG")"
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Match active render CLI processes.
if pgrep -f "colab_render\.cli.*(--board|[[:space:]]render([[:space:]]|$))|render-colab\.sh" >/dev/null 2>&1; then
  echo "$TS SKIP active_render_in_progress" >> "$LOG"
  exit 0
fi
OUT="$(cd "$ROOT" && .venv/bin/python -m colab_render.cli recover --adc-path "$ADC_PATH" 2>&1)" || {
  echo "$TS ERROR recover_failed" >> "$LOG"
  exit 1
}
SUMMARY="$(echo "$OUT" | tr '\n' ' ' | cut -c1-400)"
echo "$TS OK $SUMMARY" >> "$LOG"
