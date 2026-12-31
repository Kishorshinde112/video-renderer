# Video Studio V5 — Authenticated Staging Integration Guide

> **Safety notice:** Staging runs in `/data/spikes/studio-v5-staging` (branch `feat/video-studio-v5`) on port `127.0.0.1:8788`. Live v0.1 production (`127.0.0.1:8787`, `https://studio.indiannews360.live`) is untouched. Never store API keys or HMAC secrets in Git or client-side JSON.

## 1. Staging API Base URL & Networking
- **Localhost (on `video-render-engine`):** `http://127.0.0.1:8788`
- **External access for n8n staging adapter:** Add a separate ingress hostname in `/data/home/.cloudflared/video-studio.yml` (do NOT repoint `studio.indiannews360.live`!), e.g.:
  ```yaml
  - hostname: studio-v5-staging.indiannews360.live
    service: http://127.0.0.1:8788
  ```
  Restart only when authorized. Protect the hostname with Cloudflare Access or n8n header credentials in addition to V5 API key auth.
- **Health Check:** `GET /v1/health` (unauthenticated, read-only, never wakes renderer/GPU). Returns `{ ok, service, schema_version, v5_enabled, backend, capabilities, uptime_seconds }`.
- **OpenAPI Spec:** `GET /v1/openapi.json` (authenticated) or `/data/spikes/studio-v5-staging/docs/v5/openapi-v5.json`.

## 2. Authentication & Credential Scopes
Pass **one** of:
- `X-API-Key: <STUDIO_API_KEY>`
- `Authorization: Bearer <STUDIO_API_KEY>`

Configure multi-principal credentials via `STUDIO_AUTH_KEYS_JSON` (JSON array in environment, never hardcoded):
```json
[
  { "key": "<redacted-min-24-chars>", "owner_id": "owner_primary", "scopes": ["studio:read", "studio:write", "studio:preview", "studio:apply", "studio:full_preview"] },
  { "key": "<redacted-min-24-chars>", "owner_id": "owner_n8n_adapter", "scopes": ["studio:read", "studio:write", "studio:preview"] }
]
```
Body-supplied `owner_id` or `approved: true` values are **strictly ignored**. Cross-owner access to projects, proposals, jobs, or artifacts returns `404`.

## 3. Approval & Full-Preview Verification
- **Apply edits (`POST /v1/projects/:id/scene-edits:apply`):** Requires header `X-Studio-Approval-Token` signed with `STUDIO_SIGNING_SECRET` (HMAC-SHA256 base64url payload `.` signature) binding:
  `{ kind: "approval", owner_id, project_id, base_revision, proposal_fingerprint, exp, jti }`.
- **Full-timeline preview (`allow_full_timeline: true`):** Requires either caller scope `studio:full_preview` OR header `X-Studio-Full-Preview-Token` binding `{ kind: "full_preview", owner_id, project_id, proposal_fingerprint, exp, jti }`.
- **Worker callback (`POST /v1/internal/render-jobs/:id/callback`):** Requires `X-Studio-Callback-Timestamp` (epoch seconds, ±300s skew) and `X-Studio-Callback-Signature: v1=<hmac_sha256(STUDIO_CALLBACK_SECRET, ts + "." + rawBody)>`.

## 4. Authoritative 8 Routes (Quick Curl Examples)
Replace `$BASE` and `$KEY` from your secure secret store:
```bash
# 1. Health check (no auth)
curl -fsS "$BASE/v1/health"

# 2. Schema & capability discovery
curl -fsS -H "X-API-Key: $KEY" "$BASE/v1/timeline-schema"

# 3. Validate timeline (no create, no render)
curl -fsS -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"schema_version":"5.0.0","timeline":{...}}' "$BASE/v1/timelines:validate"

# 4. Read project (V5 ID or legacy 12-char ID)
curl -fsS -H "X-API-Key: $KEY" "$BASE/v1/projects/$PROJECT_ID"

# 5. Propose scene edit (non-destructive)
curl -fsS -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"scene_id":"scn_pump_3d","expected_revision":"rev_0001_...","patch":[{"op":"replace","path":"/camera/fov","value":42}]}' \
  "$BASE/v1/projects/$PROJECT_ID/scene-edits:propose"

# 6. Render scene preview (idempotent, HTTP 202)
curl -fsS -H "X-API-Key: $KEY" -H "Idempotency-Key: req_001" -H "Content-Type: application/json" \
  -d '{"proposal_token":"prop_...","scope":"isolated","request_id":"req_001","allow_full_timeline":false}' \
  "$BASE/v1/projects/$PROJECT_ID/scene-previews"

# 7. Apply approved edit (no auto-render)
curl -fsS -H "X-API-Key: $KEY" -H "X-Studio-Approval-Token: $APPROVAL_TOKEN" -H "Content-Type: application/json" \
  -d '{"proposal_token":"prop_...","expected_revision":"rev_0001_..."}' \
  "$BASE/v1/projects/$PROJECT_ID/scene-edits:apply"

# 8. Poll job status (read-only; honor Retry-After)
curl -i -fsS -H "X-API-Key: $KEY" "$BASE/v1/render-jobs/$JOB_ID"

# 9. Issue/renew expiring single-artifact link (no rerender)
curl -fsS -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"artifact_id":"art_..."}' "$BASE/v1/render-jobs/$JOB_ID/delivery"
```

## 5. Staging Launch Command
```bash
cd /data/spikes/studio-v5-staging
PORT=8788 \
STUDIO_V5_ENABLED=1 \
STUDIO_RENDER_BACKEND=hybrid_local \
STUDIO_ALLOW_BLENDER=1 \
STUDIO_ALLOW_REAL_GPU=0 \
STUDIO_API_KEY="$STUDIO_V5_STAGING_KEY" \
STUDIO_SIGNING_SECRET="$STUDIO_V5_SIGNING_SECRET" \
STUDIO_CALLBACK_SECRET="$STUDIO_V5_CALLBACK_SECRET" \
STUDIO_DATA_DIR=/data/spikes/studio-v5-staging/staging_data \
node src/server.js
```
(When real Colab GPU is separately approved, switch `STUDIO_RENDER_BACKEND=colab` and `STUDIO_ALLOW_REAL_GPU=1`.)

## 6. Supported Layers, Rendering Status & Capability Discovery
Fetch `GET /v1/timeline-schema` for live runtime flags. Summary:
- **2D & SaaS UI (16/16 rendered by `renderer_v5/render_frames.py`):** `ui_email_composer`, `ui_browser_window`, `ui_research_panel`, `ui_search_results`, `ui_data_table`, `ui_contact_card`, `ui_dashboard`, `ui_workflow_diagram`, `ui_notification`, `ui_chart`, `ui_progress`, `ui_input`, `ui_button`, `ui_cursor`, `ui_connector`, `svg_graphic`/`vector_path`.
- **Core layers:** `text`, `rich_text`, `caption`, `image`, `video`, `plate_3d`, `shape` (7 kinds), `mask`, `background`, `gradient` (angled linear + radial), `particles`, `composition_ref`.
- **Audio:** Multi-track FFmpeg mixing (`voiceover`, `music`, `sfx`, `sidechaincompress` ducking, `volume_keyframes`, fades, EBU R128 `loudnorm`, `volumedetect`/`silencedetect`).
- **3D:** Optional Blender `5.3.1` Cycles CPU backend (`STUDIO_ALLOW_BLENDER=1`, real geometry + pump cutaway + PBR + shadows + plate caching) and Colab T4 ModernGL bridge (`STUDIO_ALLOW_REAL_GPU=0` by default; strict `503 RENDERER_UNAVAILABLE` when disabled).

## 7. Active Staging HTTPS Endpoint (Verified)
- **Public HTTPS Base URL:** `https://studio-v5-staging.indiannews360.live` (dedicated Cloudflare Tunnel `video-studio-v5-staging` → `http://127.0.0.1:8788`; separate from live `studio.indiannews360.live` → `127.0.0.1:8787`).
- **Secrets file (never committed/printed):** `/data/state/secrets/studio_v5_staging.env` (`0600`).
- **Launcher:** `/data/spikes/studio-v5-staging/start-staging.sh`.
- **Verified checks:**
  - `GET /v1/health` → `200` minimal JSON (`ok`, `service`, `schema_version`, `v5_enabled`, `uptime_seconds`; internal backend hidden).
  - `GET /v1/timeline-schema` (unauthenticated) → `401 UNAUTHENTICATED`.
  - `GET /v1/timeline-schema` (valid `X-API-Key`) → `200` with live capability flags.
  - `GET /v1/openapi.json` (valid `X-API-Key`) → `200` OpenAPI `3.1.0`.
- **Client note:** Set a standard `User-Agent` header (e.g., `n8n-VideoStudioV5/1.0`); Cloudflare WAF blocks Python `urllib` default user-agent with HTTP `403`.
- **TTS & cache limits:** Direct narration via `tts_text` uses `/data/spikes/studio/tts.py` (Edge TTS, cached in `staging_data/tts_cache/`, returns real word timestamps). Cache auto-prunes via `STUDIO_CACHE_MAX_BYTES` (default `512 MiB`) and `STUDIO_CACHE_MAX_ENTRIES` (default `200`); stale `tmp_*` dirs inside `dataDir` clean up on startup.
