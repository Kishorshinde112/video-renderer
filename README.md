# Video Renderer — Video Studio V5 & SenseNova AI Video Editor

An AI-native video rendering backend and orchestration suite combining:

1. **Video Studio V5 Renderer (`renderer/`)** — Node.js REST API + native **MCP server** (`Streamable HTTP`) driving a GPU-accelerated 2D/3D Python renderer (`ModernGL`, `EGL`, procedural audio mixing, frame-exact QC, visual inspection), plus a **Google Colab GPU Orchestrator** (`renderer/colab_render/`) and a Dockerized **Unified MCP Gateway** (`renderer/services/unified-mcp-gateway/`).
2. **SenseNova V5 AI Video Editor (`editor/`)** — An always-on Python MCP agent harness with OAuth 2.1 + PKCE + DCR, GPU lifecycle management, and editing skills (`skills/`). See [`START_STOP.md`](./START_STOP.md) for editor-specific details.

---

## Architecture Overview

```mermaid
flowchart LR
    AI["AI Clients\n(Antigravity, Claude,\nChatGPT, Cursor, n8n)"]
    GW["Unified MCP Gateway\n(Docker :8790)"]
    ED["SenseNova V5 Editor\n(Python MCP :8120)"]
    VS["Video Studio V5 Server\n(Node.js REST + MCP :8788)"]
    PY["Python 2D/3D Renderer\n(ModernGL, Audio Mix, QC)"]
    COLAB["Google Colab GPU\n(T4 / L4 / A100)"]
    N8N["n8n Workflows\n(Optional)"]

    AI -->|"Bearer / OAuth 2.1"| GW
    AI -->|"Direct MCP / REST"| VS
    AI -->|"OAuth 2.1 + PKCE"| ED
    GW -->|"Multimodal inspect +\nMCP Resources"| VS
    GW -->|"Control tools"| N8N
    ED -->|"V5 MCP client"| VS
    VS -->|"2D stills, validation,\nasset mgmt"| PY
    VS -->|"GPU render jobs"| COLAB
```

### Repository Layout

| Path | Description |
|---|---|
| `renderer/` | **Video Studio V5** Node.js REST + MCP server (backed up from Instabox VPS) |
| `renderer/src/server.js` | HTTP server entrypoint (`/health`, `/mcp`, legacy `/api/*`, delegates `/v1/*`) |
| `renderer/src/v5/` | V5 engine: `router.js`, `schema.js`, `validator.js`, `store.js`, `auth.js`, `colab_bridge.js`, `render_worker.js`, `mcp_multimodal.js`, `output_qc.js`, `ai_guide.js` |
| `renderer/renderer_v5/` | Python GPU renderer: `render_frames.py`, `render_still.py`, `gpu_compositor.py`, `audio_mix.py`, `phase9_fx.py`, `phase11_fx.py`, `inspect_media.py`, `visual_audit.py`, `engine3d_v5/` |
| `renderer/engine3d/` | Shared ModernGL 3D scene/actor/geometry engine (`gl.py`, `scene.py`, `geom.py`, `actors.py`, `kits.py`) |
| `renderer/colab_render/` | Google Colab REST API GPU orchestrator (`cli.py`, `orchestrator.py`, `packager.py`, `remote_worker.py`, `jupyter_client.py`, `reap-orphans.sh`) |
| `renderer/services/unified-mcp-gateway/` | Dockerized unified MCP gateway preserving native `ImageContent`/`AudioContent`/`ResourceLink` blocks |
| `renderer/tools/studio-mcp-proxy.mjs` | Zero-dependency `stdio` ↔ Streamable HTTP proxy for desktop MCP clients |
| `renderer/deploy/` | Sanitized `systemd` unit templates and Cloudflare Tunnel config example |
| `renderer/docs/v5/` | Deep technical specs (`API_REFERENCE.md`, `openapi-v5.json`, `TIMELINE_SPEC_V5.md`, `MCP_CAPABILITY_MAP.md`, etc.) |
| `renderer/tests/` & `renderer/benchmarks/` | Automated test suites and GPU benchmark scripts |
| `editor/` | SenseNova V5 AI Video Editor MCP server & harness |
| `skills/` | AI editing style & workflow skill prompts |
| `deploy/` | Docker Compose & Cloudflare Tunnel guide for `editor/` |
| `scripts/` | Helper scripts (including standalone Colab auth) |

---

## Key Features

- **Dual API Surface:** Authenticated **REST API** (`/v1/*` and legacy `/api/*`) + stateless **Streamable HTTP MCP server** (`/mcp`) with native multimodal `ImageContent`, `AudioContent`, and `ResourceLink` responses.
- **Fast 2D Previews & Full GPU Renders:** `render_still_v5` renders 1–6 check frames of a 2D scene in ~1–3s; full preview/final renders run on **Google Colab T4/L4/A100 GPUs** via `colab_render`.
- **Frame-Exact Timeline V5:** Versioned projects (`prj_...`), immutable revisions (`rev_...`), non-destructive scene/layer/keyframe/camera/audio patches, rollback, and multi-clip `concat_renders_v5` (zero GPU).
- **Audio & Captions:** Edge TTS voiceovers (`en`, `hi`, `mr`, etc.), procedural music beds with ducking, SFX mixing, loudness normalization, and optional `faster-whisper` word-level caption timing.
- **Scoped Auth & Owner Approvals:** Role-scoped API keys (`studio:inspect`, `studio:read`, `studio:write`, `studio:preview`, `studio:apply`, `studio:full_preview`, `studio:final_render`, `studio:approval_issue`) with HMAC-signed download links and approval gates.
- **Orphan GPU Protection:** Periodic watchdog (`reap-orphans.sh` + systemd timer) reaps idle owned Colab GPU runtimes automatically when no render is active.

---

## Prerequisites & System Requirements

Tested on **Debian 13 (Trixie) / Ubuntu 22.04–24.04 x86_64**:

- **CPU / RAM:** 2–4 vCPUs, 4–8 GB RAM recommended (8 GB ideal when running local checks/stills)
- **Disk:** 15–20 GB free persistent storage (for projects, cache, and rendered outputs)
- **Runtimes:**
  - **Node.js** `>= 20` (tested on `v22`) + `npm`
  - **Python** `>= 3.11` (tested on `3.13`) + `venv`
- **System Packages:**
  - `ffmpeg` (and `ffprobe`)
  - OpenGL / EGL libraries for headless ModernGL 3D (`libegl1`, `libgl1`, `libgles2`, `libglib2.0-0`)
  - Fonts (`fonts-dejavu-core`, `fonts-liberation`, `fonts-noto-core`)
  - `curl`, `git`, `openssl`
- **Optional:**
  - **Google Colab account + OAuth ADC JSON** (for remote T4/L4/A100 GPU rendering)
  - **Docker + Docker Compose** (for the Unified MCP Gateway or `editor/` container)
  - **`cloudflared`** (for fixed HTTPS public endpoint via Cloudflare Tunnel)

---

## Installation Guide

### 1. Clone the Repository

```bash
git clone https://github.com/Kishorshinde112/video-renderer.git
cd video-renderer
```

### 2. Install System Dependencies (Debian / Ubuntu)

```bash
sudo apt-get update
sudo apt-get install -y \
  ffmpeg \
  git curl openssl \
  python3 python3-venv python3-pip \
  libegl1 libgl1 libgles2 libglib2.0-0 \
  fonts-dejavu-core fonts-liberation fonts-noto-core
```

Install **Node.js 22 LTS** if not already installed:

```bash
node -v   # Check if already >= 20
# Otherwise install via NodeSource:
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 3. Install Video Studio V5 Renderer Dependencies

```bash
cd renderer

# Node.js dependencies
npm ci

# Python virtual environment for ModernGL / TTS / media inspection
python3 -m venv .venv-gl
source .venv-gl/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
deactivate

# Optional: ASR venv for faster-whisper word-level timing
# python3 -m venv .venv-asr
# .venv-asr/bin/pip install faster-whisper av ctranslate2 onnxruntime
```

> **Note on HDR Environment Map (`studio.hdr`):** `engine3d/gl.py` and `renderer_v5/engine3d_v5/gl.py` default to looking for `env/studio.hdr` next to `gl.py`. Because large binary assets are excluded from Git, place a standard equirectangular `.hdr` studio environment map at:
> - `renderer/engine3d/env/studio.hdr`
> - `renderer/renderer_v5/engine3d_v5/env/studio.hdr`
>
> *(Only needed for local 3D ModernGL renders; 2D scenes and Colab remote renders work without committing it to Git.)*

### 4. Install Google Colab GPU Orchestrator (`colab_render`)

```bash
cd renderer/colab_render
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

# Verify dry-run works (0 live API calls, 0 GPU cost)
./run-t4-smoke-test.sh --dry-run
cd ../..
```

### 5. Configure Environment Variables

```bash
cd renderer
cp .env.example .env
chmod 600 .env
```

Generate strong random secrets:

```bash
openssl rand -hex 32   # Use separate values for each secret below
```

Edit `renderer/.env` and set your values:

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `8788` | HTTP listen port on `127.0.0.1` |
| `PUBLIC_URL` | Yes (remote) | `http://127.0.0.1:8788` | Public base URL used in links and callbacks |
| `STUDIO_DATA_DIR` | No | `./data` | Persistent storage for projects, assets, SQLite DB, cache |
| `STUDIO_V5_ENABLED` | Yes | `1` | Enables `/v1/*` routes, V5 MCP tools, and scoped auth |
| `STUDIO_RENDER_BACKEND` | No | `colab` | `colab` (GPU-only Colab) or `local` |
| `STUDIO_ALLOW_REAL_GPU` | No | `1` | Safety gate permitting Colab GPU runtime creation |
| `STUDIO_ALLOW_BLENDER` | No | `0` | Enables optional Blender backend |
| `STUDIO_API_KEY` | Yes | — | Primary API key (`x-api-key` or `Authorization: Bearer`) |
| `STUDIO_SIGNING_SECRET` | Yes (V5) | — | HMAC secret for signed artifact URLs |
| `STUDIO_CALLBACK_SECRET` | Yes (V5) | — | HMAC secret for webhook callback signatures |
| `STUDIO_APPROVAL_ISSUER_KEY` | Recommended | — | Separate key with `studio:approval_issue` scope |
| `STUDIO_AUTH_KEYS_JSON` | Optional | — | JSON array of scoped keys (e.g. read-only `ai_inspector_readonly`) |
| `COLAB_ADC_PATH` | For Colab | `/data/state/secrets/colab_adc.json` | Path to minimal-scope Google OAuth `authorized_user` JSON (`colaboratory` + `drive.file`, `chmod 600`) |
| `COLAB_ACCESS_TOKEN` / `COLAB_ACCESS_TOKEN_FILE` | Alternative | — | Short-lived Colab OAuth access token (instead of refresh token on disk) |
| `STUDIO_FFMPEG` / `STUDIO_FFPROBE` | Optional | auto-detected | Override paths to `ffmpeg` / `ffprobe` |
| `STUDIO_FONT_DIR` | Optional | system fonts | Custom font directory |
| `STUDIO_MCP_CLIENT_PROFILE` | No | `auto` | `auto`, `gemini`, `claude`, `chatgpt`, `raw_mcp`, or `links_only` |

### 6. Set Up Google Colab Authentication (for GPU Rendering)

Choose one method:
- **Short-lived token (safest for testing):** Save an OAuth access token in `/run/user/1000/colab_access_token` (`chmod 600`) or set `COLAB_ACCESS_TOKEN_FILE`.
- **Unattended ADC JSON:** Place a minimal-scope `authorized_user` JSON (`colaboratory` + `drive.file`) at the path in `COLAB_ADC_PATH` and run `chmod 600 "$COLAB_ADC_PATH"`.

### 7. Optional: Install as `systemd` Services (Production VPS)

Sanitized unit templates are provided in `renderer/deploy/systemd/`:

```bash
# Copy repo to /opt/video-renderer (or edit paths in the unit files)
sudo mkdir -p /etc/video-renderer /var/log/video-renderer
sudo cp renderer/.env /etc/video-renderer/studio-v5.env
sudo chmod 600 /etc/video-renderer/studio-v5.env

sudo cp renderer/deploy/systemd/video-studio-v5.service /etc/systemd/system/
sudo cp renderer/deploy/systemd/colab-orphan-watchdog.service /etc/systemd/system/
sudo cp renderer/deploy/systemd/colab-orphan-watchdog.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable --now video-studio-v5.service
sudo systemctl enable --now colab-orphan-watchdog.timer
```

### 8. Optional: Expose Securely via Cloudflare Tunnel

Never expose port `8788` directly to the public internet without HTTPS and authentication.

```bash
# Copy and fill in your tunnel UUID and hostname
cp renderer/deploy/cloudflared/video-studio.yml.example ~/.cloudflared/video-studio.yml
# Install tunnel service template if desired:
sudo cp renderer/deploy/systemd/cloudflared-video-studio.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cloudflared-video-studio.service
```

---

## How to Use

### Start / Stop / Health Check

```bash
# Foreground start (great for systemd or testing)
bash renderer/start-staging.sh

# Background start (writes server.log)
bash renderer/start.sh

# Stop background server
pkill -f "node src/server.js"

# Verify health (no API key required)
curl -s http://127.0.0.1:8788/health
# Expected: {"ok":true,"v5_enabled":true}

# Detailed V5 health check
curl -s http://127.0.0.1:8788/v1/health
```

### REST API Examples

Pass your key via `Authorization: Bearer <STUDIO_API_KEY>` or `X-API-Key: <STUDIO_API_KEY>`.

```bash
export STUDIO_URL="http://127.0.0.1:8788"
export KEY="your-studio-api-key"

# 1. Read authoring guide & timeline schema
curl -s "$STUDIO_URL/v1/guide" | head
curl -s "$STUDIO_URL/v1/timeline-schema" | head

# 2. Check render capabilities & GPU status (read-only, never wakes GPU)
curl -s "$STUDIO_URL/v1/render/capabilities"
curl -s "$STUDIO_URL/v1/gpu/status"

# 3. Validate a TimelineV5 JSON file
curl -s -X POST "$STUDIO_URL/v1/timelines:validate" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"schema_version":"5.0.0","timeline":{"title":"Demo","scenes":[]}}'

# 4. Create a V5 project
curl -s -X POST "$STUDIO_URL/v1/projects" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d @project.json

# 5. Inspect a project
curl -s "$STUDIO_URL/v1/projects/prj_YOUR_ID" \
  -H "Authorization: Bearer $KEY"

# 6. Upload an asset (image, audio, video, or UTF-8 .json timeline)
curl -s -X POST "$STUDIO_URL/api/assets?name=intro.png" \
  -H "X-API-Key: $KEY" \
  --data-binary @intro.png

# 7. Concatenate completed renders (zero GPU)
curl -s -X POST "$STUDIO_URL/v1/render-jobs:concat" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"job_ids":["job_1","job_2"]}'

# 8. OpenAPI spec (machine-readable)
curl -s "$STUDIO_URL/v1/openapi.json" > openapi-v5.json
```

See [`renderer/docs/v5/API_REFERENCE.md`](./renderer/docs/v5/API_REFERENCE.md) and [`renderer/docs/v5/openapi-v5.json`](./renderer/docs/v5/openapi-v5.json) for full schemas and payload examples.

### Connect AI Clients via MCP

#### Option A: Direct Streamable HTTP MCP (Antigravity, Cursor, n8n, remote agents)

```json
{
  "mcpServers": {
    "video-studio-v5": {
      "url": "https://your-studio-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_STUDIO_API_KEY"
      }
    }
  }
}
```

#### Option B: Desktop `stdio` Proxy (Claude Desktop, CLI clients)

Use the included zero-dependency proxy [`renderer/tools/studio-mcp-proxy.mjs`](./renderer/tools/studio-mcp-proxy.mjs) so native `ImageContent`, `AudioContent`, and `ResourceLink` blocks pass through intact:

```json
{
  "mcpServers": {
    "video-studio-v5": {
      "command": "node",
      "args": ["/path/to/video-renderer/renderer/tools/studio-mcp-proxy.mjs"],
      "env": {
        "STUDIO_MCP_URL": "https://your-studio-domain.example/mcp",
        "STUDIO_MCP_API_KEY": "YOUR_SCOPED_API_KEY",
        "STUDIO_MCP_CLIENT_PROFILE": "claude"
      }
    }
  }
}
```

#### Option C: Docker Unified MCP Gateway (with n8n)

Combine native multimodal Studio V5 inspection tools with an always-on n8n MCP endpoint behind one URL:

```bash
cd renderer/services/unified-mcp-gateway
cp .env.example .env   # Fill GATEWAY_API_KEY, N8N_MCP_URL, STUDIO_MCP_URL, STUDIO_INSPECT_API_KEY
docker compose up -d --build
curl -s http://127.0.0.1:8790/health
```

### Key MCP Tools Reference

| Category | Tools |
|---|---|
| **Start & Docs** | `start_here`, `get_recipes`, `get_timeline_schema`, `get_creative_capabilities` |
| **Projects & Authoring** | `validate_timeline`, `create_project_v5`, `create_project_v5_from_asset`, `get_project_v5`, `get_scene`, `get_layer`, `append_scenes_v5`, `replace_scene_v5`, `replace_project_timeline`, `compare_revisions`, `rollback_project` |
| **Fast Visual Checks** | `render_still_v5` (1–3s 2D frames as `ImageContent`), `inspect_frame`, `inspect_frame_range`, `get_audio_preview`, `get_quality_report` |
| **Rendering & Jobs** | `render_project_v5`, `render_scene_preview`, `concat_renders_v5`, `get_render_result`, `get_render_progress`, `inspect_render_frames`, `get_frame_comparison`, `resume_render`, `cancel_render`, `estimate_render_cost`, `issue_result_link` |
| **Non-Destructive Edits & Approvals** | `propose_scene_edit`, `propose_layer_edit`, `propose_keyframe_edit`, `propose_camera_edit`, `propose_audio_edit`, `apply_scene_edit`, `request_approval` |
| **Assets & References** | `register_asset`, `get_asset_catalog`, `analyze_reference`, `validate_storyboard`, `create_storyboard` |
| **Status & Telemetry** | `get_gpu_status`, `get_render_capabilities`, `get_worker_status`, `get_render_metrics`, `get_cache_status` |
| **Legacy Catalog API** | `studio_catalog`, `create_project`, `update_scene`, `replace_spec`, `render`, `get_project`, `list_projects`, `upload_asset`, `import_asset`, `list_assets` |

**MCP Resources:**
- `studio://docs/start` — Start Here routing guide
- `studio://docs/v5-rules` — V5 authoring rules
- `studio://docs/recipes` — Tested component recipes & example timelines
- `studio://jobs/{job_id}/video` — Rendered MP4 resource
- `studio://jobs/{job_id}/artifacts/{artifact_id}` — Committed job artifacts

### Typical AI Render Workflow

1. Call `start_here` and `get_recipes` to pick the right V5 patterns.
2. Upload media assets via `POST /api/assets` or `register_asset`.
3. Validate the timeline with `validate_timeline` and create the project via `create_project_v5`.
4. Run fast 2D sanity checks with `render_still_v5` (no GPU cost).
5. Queue a preview or final GPU render with `render_project_v5` (Colab T4/L4/A100).
6. Poll `get_render_result` until status is `ready` (success).
7. Visually inspect frames with `inspect_frame` / `inspect_frame_range` and audio with `get_audio_preview`.
8. Apply surgical fixes with `replace_scene_v5` or `propose_scene_edit` + `apply_scene_edit`.
9. For long videos, render scenes/chunks separately and join them with `concat_renders_v5` (zero GPU).

### Colab GPU CLI Commands

```bash
cd renderer/colab_render
./run-t4-smoke-test.sh --dry-run                       # Dry-run validation (no GPU cost)
./render-colab.sh --board /path/to/board.json --gpu T4 # Render board on T4 (or L4, A100, H100)
./render-colab.sh list                                 # List tracked jobs
./render-colab.sh status <job_id>                      # Check job status
./render-colab.sh recover                              # Recover outputs & clean orphan runtimes
```

### Companion SenseNova V5 AI Video Editor (`editor/`)

For the always-on Python MCP orchestrator (with OAuth 2.1 + PKCE + DCR, GPU lifecycle management, and editing skills), follow [`START_STOP.md`](./START_STOP.md) and [`deploy/README_CLOUDFLARE_TUNNEL.md`](./deploy/README_CLOUDFLARE_TUNNEL.md).

---

## Running Tests

```bash
# Node.js V5 tests
cd renderer
node --test tests/v5/*.test.mjs

# Colab orchestrator unit tests
cd renderer/colab_render
.venv/bin/pytest

# Unified MCP gateway tests
cd renderer/services/unified-mcp-gateway
npm test
```

---

## Troubleshooting

| Symptom | Cause / Fix |
|---|---|
| `401 missing or wrong API key` | Send `Authorization: Bearer <STUDIO_API_KEY>` or `X-API-Key: <STUDIO_API_KEY>`. Verify `renderer/.env` is loaded. |
| `403 FORBIDDEN` on `/api/*` | You are using an `ai_inspector_readonly` key (restricted to read/inspection tools). Use an owner key for writes. |
| `ffmpeg` / `ffprobe` not found | Install `ffmpeg` via `apt` or set `STUDIO_FFMPEG` and `STUDIO_FFPROBE` in `.env`. |
| ModernGL / EGL error on 3D scenes | Install `libegl1 libgl1 libgles2 libglib2.0-0` and ensure `env/studio.hdr` exists (or route 3D scenes to Colab GPU). |
| Colab render fails auth | Check `COLAB_ADC_PATH` exists (`chmod 600`) with `colaboratory` + `drive.file` scopes, or refresh `COLAB_ACCESS_TOKEN`. |
| Orphan Colab runtime still running | Run `bash renderer/colab_render/reap-orphans.sh` or enable `colab-orphan-watchdog.timer`. |
| `STUDIO_SUSPENDED_OR_UNREACHABLE` | Your VPS is suspended or the tunnel stopped. Resume the VPS and check `systemctl status video-studio-v5 cloudflared-video-studio`. |

---

## Security Notes

- **Never commit** `.env`, `colab_adc.json`, `*.token`, Cloudflare tunnel credential JSONs, or private media.
- Keep all secret files at `chmod 600`.
- Give AI agents least-privilege scoped keys (`studio:inspect`, `studio:read`) when they only need to review frames/audio.
- Always terminate public traffic behind HTTPS + authentication (Cloudflare Tunnel, Caddy, or Nginx).
