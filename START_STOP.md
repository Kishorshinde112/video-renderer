# SenseNova V5 AI Video Editor — Start / Stop & Secure MCP Guide

All files are strictly isolated in `/home/kishor/sensenova-v5-editor`.
Existing **OpenDirector / FreeVideo** (`/home/kishor/opendirector-colab`, `:8000` / `:8110`), **KishorLab Video Studio V5** (`:8787` / `:8788`), **n8n**, and `~/.config/gcloud` are never modified.

## One-Click Start / Status / Stop
```bash
/home/kishor/sensenova-v5-editor/start.sh
/home/kishor/sensenova-v5-editor/status.sh
/home/kishor/sensenova-v5-editor/stop.sh
```
Desktop shortcut: `~/Desktop/SenseNova-V5-Editor.desktop` (runs `status.sh` / starts the local authenticated service).

## Secure Authenticated MCP Connection (Any AI Director)
- **Local Loopback Endpoint:** `http://127.0.0.1:8120/mcp` (Streamable HTTP JSON-RPC)
- **Authentication:** Required on **every** `/mcp` and `/v1/*` request (`401` otherwise).
  - Header: `Authorization: Bearer <TOKEN>` **or** `X-API-Key: <TOKEN>`
  - Token location (mode `0600`, auto-generated on first boot, never logged): `/home/kishor/sensenova-v5-editor/data/editor.token`
- **External AI Clients (Claude, ChatGPT Web, Gemini, n8n):**
  - Never expose port `8120` directly to the public internet without authentication.
  - Place `/mcp` behind an HTTPS reverse proxy / Cloudflare Tunnel **keeping Bearer auth enabled** (and for ChatGPT Web, attach OAuth 2.1 + PKCE in front, matching `studio-mcp.kishorlab.dev`).
  - Point **n8n** directly at `POST /v1/jobs` / `GET /v1/jobs/{id}` using Header Auth (`X-API-Key`).

## MCP Tools (Model-Agnostic)
1. `editor_runtime_status` — Verifies **actual** V5 backend `/v1/health` (NOT just cached gateway tools!) + Option A FreeVideo/SenseNova GPU mode status.
2. `editor_submit_job` — Structured brief (storyboard, source assets, narration timestamps, skill profile, `idempotency_key`, optional `existing_project_id`).
3. `editor_get_job` — Progress, `project_id`, `revision`, `preview_job_id`, `assets_used`, `visual_inspections`, `pending_issues`, `unaffected_scenes_preserved`.
4. `editor_resume_job` — Resumes jobs paused when V5 was suspended (`HTTP 530` / `STUDIO_SUSPENDED_OR_UNREACHABLE`).
5. `editor_request_revision` — Surgical edits on affected ranges preserving unaffected shots.
6. `editor_approve_final` — Explicit final-render approval gate (`confirm_final_render: true`, `expected_revision`).
7. `editor_cancel_job` — Cooperative cancellation.
8. `editor_list_skills` — Lists `v5_editor_core`, `maritime_documentary`, `technical_explainer`, `saas_motion_graphics`.

## Option A GPU Mode Switch (FreeVideo ↔ SenseNova)
- **Never automatic.** `SENSENOVA_ALLOW_LIVE_GPU_SWITCH=0` during Phase 1 (dry-run only).
- Requires **both** `explicit_user_approval: true` and `confirm_stop_other_model: true`.
- Refuses switch if any editor job is active.
- Initial live SenseNova context window is capped at **32K–64K** (`49,152` default) until VRAM/throughput are measured.
- Keeps `/content/FreeVideo` weights and venv completely intact.
