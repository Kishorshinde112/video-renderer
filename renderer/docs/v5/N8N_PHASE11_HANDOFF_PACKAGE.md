# Video Studio V5 — Phase 11 n8n / MCP Adapter Handoff Package

- **Staging Base URL:** `https://studio-v5-staging.indiannews360.live`
- **OpenAPI Spec:** `GET /v1/openapi.json` (`5.4.1-staging`)
- **Machine-Readable Tool Catalog:** `docs/v5/phase11-mcp-tools-catalog.json` (**37 total V5 MCP tools** registered on the single existing `router.js` server — no second MCP server created)
- **Live n8n Workflows:** **Untouched.** Do not activate production dispatch until separately approved.
- **Required Header:** `X-API-Key` (existing n8n Header Auth credential for `owner_n8n_adapter`) + standard `User-Agent` (Cloudflare WAF).
- **GPU Gate:** `STUDIO_ALLOW_REAL_GPU=0` remains active on staging (`503 RENDERER_UNAVAILABLE` on preview dispatch; zero CPU fallback).

## New Phase 11 Endpoints (17 HTTP routes + `rollback_project` MCP tool)

| MCP Tool | Method & Path | Safety / Notes |
|---|---|---|
| `get_creative_capabilities` | `GET /v1/creative/capabilities` | Read-only catalog of all verified layer, easing, shape, emitter, typo, 3D rig, distortion & QC options |
| `create_storyboard` | `POST /v1/storyboards` | Owner-private; optional `compile_timeline: true` creates an editable starter `TimelineV5` project |
| `validate_storyboard` | `POST /v1/storyboards:validate` | Read-only validation (0 DB writes) |
| `get_asset_catalog` | `GET /v1/assets?kind=&query=&tag=` | Owner-private catalog search |
| `register_asset` | `POST /v1/assets` | SHA-256 deduplicated, SVG active-content sanitized, 50 MB cap |
| `analyze_reference` | `POST /v1/references:analyze` | Style/pacing/palette/beats descriptors only (`reconstruction_supported: false`) |
| `get_scene` | `GET /v1/projects/:id/scenes/:sceneId` | Single scene read |
| `get_layer` | `GET /v1/projects/:id/scenes/:sceneId/layers/:layerId` | Single layer read |
| `propose_layer_edit` | `POST /v1/projects/:id/layer-edits:propose` | Non-destructive proposal token; requires separate HMAC approval to apply |
| `propose_keyframe_edit` | `POST /v1/projects/:id/keyframe-edits:propose` | Non-destructive single-property keyframe track patch |
| `propose_camera_edit` | `POST /v1/projects/:id/camera-edits:propose` | Non-destructive camera/rig/fov/DoF patch |
| `propose_audio_edit` | `POST /v1/projects/:id/audio-edits:propose` | `scene_id: "_audio"`, returns `audio_only_remux_eligible`, requires HMAC approval to apply |
| `inspect_frame` | `POST /v1/render-jobs/:id/inspect-frame` | Extracts exact PNG + luma/sharpness/contrast/SHA-256 artifact |
| `inspect_frame_range` | `POST /v1/render-jobs/:id/inspect-range` | Labeled lossless PNG contact sheet (default 3x3, up to 36 tiles, full-video/range/seconds/exact `frames`, rational FPS & VFR PTS `MM:SS.mmm`, signed URL + inline MCP image, no internal paths) + optional `<= 5s` MP4 clip with `include_audio` |
| `get_audio_preview` | `POST /v1/render-jobs/:id/audio-preview` | Short MP3 clip + clipping & `av_sync_drift_ms` |
| `get_quality_report` | `GET /v1/render-jobs/:id/quality-report` | Strictly separates `objective_checks` from `subjective_critique_slot` (`max_polish_passes: 2`) |
| `compare_revisions` | `POST /v1/projects/:id/revisions:compare` | Structural diff of changed scenes, audio, and metadata |
| `rollback_project` | `POST /v1/projects/:id/rollback` | Requires server-signed approval token from `/v1/approvals/rollback` |

Reused unchanged: `estimate_render_cost`, `cancel_render`, `resume_render`, `get_gpu_status`, `get_render_capabilities`, `get_worker_status`, `get_render_progress`, `inspect_render_frames`, `get_frame_comparison`, `get_render_metrics`, `get_cache_status`, plus all 8 core V5 endpoints.

## Phase 11.1 Updates (Visual Quality & Reliability)

- **Reusable Capabilities (no hardcoded templates):**
  - `map_geo` layer type (ocean gradient, lat/lon graticule, coastlines, offset city markers, animated dashed routes & vessel marker)
  - `text_style.text_backdrop` (solid pill or feathered `gradient_scrim`) & `text_style.text_path.align` (`start` / `center` / `end`)
  - Mixed-script Devanagari + Latin/punctuation font fallback (`split_script_runs` in `phase11_fx.py` and `GlyphAtlas`) — zero tofu on `|`, `·`, `—`, ASCII
  - 8-band log-spaced FFT (`phase9_fx.compute_audio_multiband_envelopes().bands`), `procedural_shape.kind`: `spectrum_bars` / `radial_spectrum`, `audio_reactive.property`: `wave_amp` / `arc_end`
  - `safe_margin_clamp` declarative auto-layout safety flag
  - GPU `motion_trail` on `_GPU_SPRITE_TYPES`, fixed tight-sprite wrapping (`FAST.` unclipped), fixed `text_path` full-canvas GPU routing
  - 3D `flow_preroll` bug fix + `environment.ground_color` / `ground_roughness` / `ground_metallic` / `exposure` propagation
- **Systemic Validation + Actual Pixel Audit:**
  - `src/v5/validator.js`: `MISSING_GLYPH`, `VIEWPORT_OVERFLOW`, `CAMERA_CROP_RISK`, `MOTION_BLUR_BOUNDS_OVERFLOW`, `PATH_LABEL_COLLISION`, `UI_TEXT_COLLISION`
  - `renderer_v5/visual_audit.py` merged into `GET /v1/render-jobs/:id/quality-report` (`source: "pixel_audit"`)
- **Bundle Contents (`studio-v5-phase11-mcp-handoff.zip`):**
  1. `N8N_PHASE11_HANDOFF_PACKAGE.md`
  2. `phase11-mcp-tools-catalog.json`
  3. `openapi-v5.json`
  4. `sanitized-request-response-fixtures.json`
  5. `capability-and-permission-matrix.md`

## Permanent GPU-Only Rollout (5.5.0-staging — 50 MCP Tools)

- **Persistent Config (systemd-managed across VPS reboots):** `STUDIO_RENDER_BACKEND=colab`, `STUDIO_ALLOW_REAL_GPU=1`, `STUDIO_ALLOW_BLENDER=0`, default `T4`, orphan watchdog timer every 5 min (`colab-orphan-watchdog.timer`).
- **New Additive V5 REST Routes & MCP Tools (40 V5 + 10 legacy = 50 total):**
  - `create_project_v5` -> `POST /v1/projects` (complete `TimelineV5` creation, no render triggered)
  - `replace_project_timeline` -> `POST /v1/projects/:id/timeline:replace` (requires `expected_revision` + HMAC `approval_token` from `POST /v1/approvals/timeline-replace`; preserves previous revision)
  - `render_project_v5` -> `POST /v1/projects/:id/renders` (`Idempotency-Key == request_id`; auto-bundles registered owner V5 assets `ast_...` / `asset://...` / `av_...` / names + portable TTS; `mode: "final"` requires HMAC `approval_token` from `POST /v1/approvals/project-render`; returns `202` with `job_id`, poll `get_render_result`, download via `issue_result_link`, zero Telegram delivery!)
- **Separate Status Reporting:** `get_gpu_status` and `get_render_capabilities` report `configuration` vs `runtime_availability` (`allocation_mode: "on_demand"`, `live_api_checked: false`) separately and report `blender_5_3_1.gpu_supported: false`.
