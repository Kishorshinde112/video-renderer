# Video Studio V5 — Phase Zero Architecture Audit

## 1. Environment & Active Entry Point
- **Live host:** InstaBox VPS `video-render-engine` (`m_agrihktnxkkzeibg7zfjz4tlb4`).
- **Active production backend:** `/data/spikes/studio/src/server.js` (PID `98546`, bound to `127.0.0.1:8787`), exposed through `cloudflared` tunnel `video-studio` (`https://studio.indiannews360.live`).
- **Separate legacy media directory:** `/data/video-studio/` containing `v3/`, `v4/` (separate Git repo, 1,319 files, untouched), `maritime/`, `premium/`, `colab_render/`, `bin/ffmpeg` (`n9.0.2`), `bin/ffprobe`, and `fonts/` (Inter, Noto Sans Devanagari).
- **Runtime toolchain:** Node `v22.23.5` (built-in `node:sqlite` `DatabaseSync`), Python `3.13.5`, `/data/spikes/studio/.venv-gl/bin/python` (Pillow `13.0.0`, NumPy `2.5.5`, ModernGL `5.13.0`), `hyperframes` `0.10.46`, Blender binary at `/data/spikes/blender/blender` (present, not yet integrated/verified in V5).
- **Disk budget:** `/data` `20G` total / `15G` used / `4.9G` free at audit start.
- **Staging isolation:** Git checkpoint `d996ba2` (tag `checkpoint/v0.1-pre-v5`) created on untouched `main` in `/data/spikes/studio`. V5 implemented strictly inside worktree `/data/spikes/studio-v5-staging` on branch `feat/video-studio-v5`.

## 2. Authoritative Staging Adapter Inspection
- `https://n8n.kishorlab.dev/workflow/oKbEZSM8jswNsdk8` — **UNVERIFIED (HTTP 401 — unauthenticated)**
- `https://n8n.kishorlab.dev/workflow/oKbEZSM8jswNsdk8/executions/8823` — **UNVERIFIED (HTTP 401 — unauthenticated)**
- `https://n8n.kishorlab.dev/workflow/iJ5E5cL3jw5xEG3f` — **UNVERIFIED (HTTP 401 — unauthenticated)**
- Implementation follows the authoritative contract specified in Sections 14–15 of the V5 upgrade brief (eight JSON REST routes, `snake_case`, opaque IDs, 15 structured error mappings). Live n8n adapter fixture replay remains pending authenticated staging access.

## 3. Existing v0.1 Inventory
| Component | File | Status |
|---|---|---|
| HTTP & MCP server | `src/server.js` | Single-key API auth, stateless Streamable HTTP `/mcp`, legacy `/api/*` routes |
| Spec schema | `src/spec.js` | Fixed block catalog (`BLOCKS`), `duration` in seconds, scene array without stable IDs |
| Job runner | `src/jobs.js` | Flat JSON `project.json` files, no revisions/CAS/idempotency/outbox |
| Compiler | `src/compile.js` | Topic/block-driven template compilation |
| Colab bridges | `src/colab-scene.js`, `src/colab-v4.js` | Shell bridge to `/data/video-studio/colab_render/render-colab.sh` |
| Assets | `src/assets.js` | Library file upload/import |
| Styles | `src/styles.js` | Preset palettes |

## 4. Capability Breakdown
- **Working capabilities:** Legacy `/api/*` and `/mcp` tools, `colab_v4` and `colab_scene3d` bridge scripts, verified Colab T4 EGL `580.82.07` hardware-accelerated rendering (`v4-20261218-125752-861435`, `8.03 FPS`, `125/125` frames), FFmpeg `n9.0.2` mux/probe/decode, Inter & Noto Sans Devanagari fonts.
- **Partially implemented capabilities:** True-3D ModernGL scenes existed in `engine3d/scene.py` and `colab_scene.js`, but lacked strict `requested_renderer` vs `actual_renderer` enforcement and 3D plate caching separate from 2D overlays.
- **Missing capabilities (implemented in V5 staging):**
  - Integer frame-based timeline schema with stable `scene_id` / `layer_id` / `object_id`
  - Independent keyframe tracks, 10 easing curves, motion paths, procedural animations, constraints & cycle detection
  - Editable SaaS UI layer primitives (16 `ui_*` types) and shared-object continuity
  - Non-destructive JSON Patch proposals, impact analysis, HMAC-signed approval binding, atomic CAS apply, rollback
  - Content-addressed render cache (`plate_3d`, `scene_2d`, `audio`) with SHA-256 verification
  - Persistent idempotency `(owner, project, request_id)` surviving restarts & revision advances
  - Strictly read-only `GET /v1/render-jobs/:id` with `Retry-After`
  - Multi-principal auth, cross-owner 404 isolation, signed delivery links, HMAC callbacks
  - Automated QC report & raw RGB frame-hash comparison loop

## 5. Technical Debt & True-3D Failure Modes
1. **No stable IDs in v0.1:** Scene edits used 0-based array index (`PATCH /api/projects/:id/scenes/:idx`), making cross-scene references and cache reuse fragile.
2. **Flat JSON mutation:** `jobs.updateScene` overwrote `project.json` in place without revision checks, proposal tokens, or approval verification.
3. **Single shared API key:** v0.1 could not enforce multi-owner isolation or separate `studio:full_preview` privileges.
4. **Why true-3D can fail or fall back:** Missing NVIDIA EGL userspace libraries on Colab (previously caused Mesa/llvmpipe fallback — fixed in Phase 3 via version-matched `580.82.07` staging), missing GPU backend during local testing, or Blender pipeline not yet wired. V5 explicitly rejects silent 2D fallback with `503 RENDERER_UNAVAILABLE`.
5. **Suspended-VPS status gap:** SQLite on InstaBox cannot respond to `GET /v1/render-jobs/:id` while the VPS is suspended; requires an external persistent control plane (see `COLAB_COMPATIBILITY_AND_CONTROL_PLANE.md`).
6. **FFmpeg not on default `$PATH`:** V5 pins `/data/video-studio/bin/ffmpeg` and `/data/video-studio/bin/ffprobe`.

## 6. Compatibility Risks
- Legacy MCP already exposes `get_project` (12-char legacy IDs). V5 registers MCP tool `get_project_v5` while REST exposes `GET /v1/projects/:id` (with lazy import of legacy 12-char IDs for `owner_primary`).
- `node:sqlite` emits `ExperimentalWarning` on Node `22.23.5`; stable in testing, monitor on Node upgrades or migrate to `better-sqlite3`/Postgres for production multi-instance deployments.
- Staging `/data` disk has ~4.9G free; `renderer_v5/render_frames.py` immediately deletes `_frames/f_*.png` after encoding and keyframe extraction.

## 7. Implementation Order Completed
1. Git checkpoint (`d996ba2`, tag `checkpoint/v0.1-pre-v5`) + isolated worktree (`feat/video-studio-v5`).
2. Core V5 modules: `errors.js`, `auth.js`, `schema.js`, `animation.js`, `validator.js`, `patch_impact.js`.
3. Durable control plane: `store.js` (SQLite WAL), `cache.js`, `colab_bridge.js`.
4. Renderer & API: `renderer_v5/render_frames.py`, `render_worker.js`, `feedback.js`, `router.js`, `server.js`.
5. Verification: 35/35 mandatory acceptance tests + 2/2 MCP/legacy smoke tests + 12s SaaS outreach benchmark with frame-hash verification and visual inspection.
6. Documentation & commit.
