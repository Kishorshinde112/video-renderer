# Video Studio V5 Renderer (`renderer/`)

This directory contains the **Video Studio V5** REST API, stateless MCP server, Python 2D/3D GPU renderer, and Google Colab GPU orchestrator backed up from the Instabox VPS.

For complete installation, environment configuration, MCP setup, and usage instructions, see the root [`README.md`](../README.md).

## Subdirectories

- `src/` — Node.js server (`server.js`), legacy catalog compiler (`compile.js`, `spec.js`, `jobs.js`), and V5 engine (`src/v5/`)
- `renderer_v5/` — Python GPU renderer (`render_frames.py`, `render_still.py`, `gpu_compositor.py`, `audio_mix.py`, `inspect_media.py`, `visual_audit.py`, `engine3d_v5/`)
- `engine3d/` — Shared ModernGL 3D scene/actor/geometry engine
- `colab_render/` — Google Colab REST API GPU orchestrator & orphan-runtime watchdog
- `services/unified-mcp-gateway/` — Dockerized unified MCP gateway for native multimodal pass-through
- `tools/studio-mcp-proxy.mjs` — Zero-dependency `stdio` ↔ Streamable HTTP MCP proxy
- `deploy/systemd/` & `deploy/cloudflared/` — Sanitized service & tunnel templates
- `docs/v5/` — Detailed technical docs (`API_REFERENCE.md`, `openapi-v5.json`, `TIMELINE_SPEC_V5.md`, `MCP_CAPABILITY_MAP.md`, etc.)
- `tests/` & `benchmarks/` — Automated test suites and GPU benchmarks

## Quick Start

```bash
npm ci
python3 -m venv .venv-gl && .venv-gl/bin/pip install -r requirements.txt
cp .env.example .env && chmod 600 .env   # Fill in secrets
bash start-staging.sh                    # Starts on http://127.0.0.1:8788
curl -s http://127.0.0.1:8788/health
```
