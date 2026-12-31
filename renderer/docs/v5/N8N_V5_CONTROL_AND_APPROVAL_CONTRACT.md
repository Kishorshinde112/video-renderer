# Video Studio V5 — Control, Telemetry & Separate Approval Authority Contract (for n8n Integration)

- **Staging Base URL:** `https://studio-v5-staging.indiannews360.live`
- **OpenAPI Spec:** `GET /v1/openapi.json` (authenticated)
- **Required Header (Cloudflare WAF):** Send a standard `User-Agent` (e.g., `n8n-VideoStudioV5/1.0`) — Python `urllib`'s default UA gets HTTP `403` from Cloudflare.
- **Default Render Backend:** `colab` (`v5_unified` engine for 2D, 3D, and mixed timelines). While `STUDIO_ALLOW_REAL_GPU=0`, previews/resumes fail closed with **`503 RENDERER_UNAVAILABLE`** (`no_cpu_fallback: true`).

## Credential Separation

| Principal | Env / Credential | Allowed Endpoints | Forbidden |
|---|---|---|---|
| **Ordinary MCP / n8n adapter** (`owner_n8n_adapter`, `owner_primary`) | `X-API-Key` (existing n8n Header Auth credential `Video Studio V5 Staging (n8n adapter)`, ID `1OaeMGV1wHtVLaxh`) | All project, proposal, preview, apply (with signed token), rollback (with signed token), status, control, frame inspection, and cache routes | `/v1/approvals/*` → **`403 APPROVAL_REQUIRED`** |
| **Dedicated Approval Authority** (`approval_authority`) | `X-API-Key: <STUDIO_APPROVAL_ISSUER_KEY>` (exclusive scope `studio:approval_issue`, stored ONLY in `/data/state/secrets/studio_v5_staging.env` mode `0600`) | `POST /v1/approvals/scene-edit`, `POST /v1/approvals/full-preview`, `POST /v1/approvals/rollback` | All data / project / render routes → **`403 APPROVAL_REQUIRED`** |

> **Security rule:** Caller-provided booleans like `approved: true` are strictly ignored/rejected. Every apply, full-timeline preview, and rollback requires a server-signed HMAC token bound to `(owner_id, project_id, base_revision, fingerprint, exp)`.

## Phase 4 — 11 Control & Telemetry Endpoints

All read-only endpoints **never** wake a Colab runtime, invoke external billing APIs, or mutate job state.

| # | Method & Path | MCP Tool | Purpose | Key Response Fields |
|---|---|---|---|---|
| 1 | `GET /v1/gpu/status` | `get_gpu_status` | Local Colab CLI + ADC + flag status | `default_backend`, `colab_availability`, `live_api_checked: false`, `strict_no_cpu_fallback: true`, `supported_gpus`, `default_gpu` |
| 2 | `GET /v1/render/capabilities` | `get_render_capabilities` | Truthful engine & feature matrix | `engines`, `features`, `allow_real_gpu`, `allow_blender`, `approval_authority_separated` |
| 3 | `GET /v1/worker/status` | `get_worker_status` | Queue & running jobs summary | `backend`, `active_job_ids`, `jobs_by_status`, `running_jobs`, `outbox_pending`, `total_jobs` |
| 4 | `POST /v1/render/estimate-cost` | `estimate_render_cost` | Estimate CU & time (`estimated: true`) | `estimated`, `billing_api_exposed: false`, `gpu`, `cu_per_hour_reference`, `total_frames`, `estimated_total_seconds`, `estimated_compute_units` |
| 5 | `GET /v1/render-jobs/:id/progress` | `get_render_progress` | Live progress + segment checkpoints (`Retry-After: 3` while active) | `status`, `stage`, `progress`, `worker_heartbeat_at`, `parent_job_id`, `segments[]` |
| 6 | `POST /v1/render-jobs/:id/cancel` | `cancel_render` | Terminate subprocess & mark `cancelled` | `job_id`, `status`, `cancelled_at`, `already_terminal`, `subprocess_terminated` |
| 7 | `POST /v1/render-jobs/:id/resume` | `resume_render` | Resume `failed`/`timed_out`/`cancelled` job skipping completed segments | HTTP `202`: `job_id`, `parent_job_id`, `precompleted_segments_count`, `status` |
| 8 | `GET /v1/render-jobs/:id/frames` | `inspect_render_frames` | Frame hashes, keyframe timecodes, QC | `frame_count`, `hashes_count`, `frame_hashes[]`, `keyframes[]`, `qc_report`, `storyboard_artifact_id` |
| 9 | `POST /v1/render-jobs/:id/compare` | `get_frame_comparison` | Diff vs `{ baseline_job_id }` | `compared_frames`, `identical_frames`, `changed_frames`, `changed_ranges[][]`, `unchanged_ratio`, `hash_match_exact` |
| 10 | `GET /v1/render-jobs/:id/metrics` | `get_render_metrics` | Telemetry, hardware & cost metadata | `duration_seconds`, `actual_renderer`, `gpu_device`, `acceleration_backend`, `metrics`, `segments_completed`, `segments_total` |
| 11 | `GET /v1/cache/status` | `get_cache_status` | Read-only cache DB & disk size | `entry_count`, `total_bytes`, `total_hits`, `by_kind[]`, `disk_bytes`, `read_only: true` |

## Phase 5 — Approval Authority & Rollback Endpoints

- `POST /v1/approvals/scene-edit` — body: `{ owner_id, project_id, proposal_token, expected_revision, ttl_seconds? }` → returns `{ approval_token, action: "apply", base_revision, proposal_fingerprint, expires_at }`. Pass token in `X-Studio-Approval-Token` to `POST /v1/projects/:id/scene-edits:apply`.
- `POST /v1/approvals/full-preview` — body: `{ owner_id, project_id, proposal_token, request_id?, ttl_seconds? }` → returns `{ full_preview_token, action: "full_preview", ... }`. Pass token in `X-Studio-Full-Preview-Token` to `POST /v1/projects/:id/scene-previews`.
- `POST /v1/approvals/rollback` — body: `{ owner_id, project_id, target_revision, expected_revision, ttl_seconds? }` → returns `{ approval_token, action: "rollback", target_revision, expected_revision, expires_at }`.
- `POST /v1/projects/:id/rollback` (owner-authenticated) — body: `{ target_revision, expected_revision, approval_token? }` (or `X-Studio-Approval-Token` header) → creates a new revision restoring `target_revision` while preserving full history.

## Error Codes

`400 INVALID_INPUT` · `401 UNAUTHENTICATED` · `403 APPROVAL_REQUIRED` · `404 PROJECT_NOT_FOUND` · `404 JOB_NOT_FOUND` · `409 STALE_REVISION` · `409 PROJECT_BUSY` · `409 REQUEST_CONFLICT` · `410 PROPOSAL_EXPIRED` · `422 INVALID_SPEC` · `422 CONTEXT_REQUIRED` · `422 FULL_PREVIEW_REQUIRED` · `429 RATE_LIMITED` · `503 RENDERER_UNAVAILABLE`


## Phase 9 Additive Creative Fields (`openapi: 5.2.0-staging`, `schema_version: 5.0.0`)

All Phase 9 capabilities are **backward-compatible optional fields** inside existing `TimelineV5` specs and require **zero changes** to n8n staging workflows:
- `GET /v1/timeline-schema` advertises all verified Phase 9 capabilities (`gpu_3d_tilt`, `film_post_grade`, `cube_lut`, `inline_rich_spans`, `cursor_choreography`, `auto_layout`, `svg_route_animation`, `multiband_fft_audio`, `beat_detection`, `socket_3d_projection`, `explode_view`, `mechanical_constraints`, `layout_contrast_validator`).
- `POST /v1/timelines:validate` now includes an additive `layout_audit: { passed, warning_count, warnings }` object covering overflow, unintended overlap, safe margins, clipping, and WCAG 2.1 contrast ratio. Setting `scene.strict_layout_qc: true` promotes audit warnings to validation errors.
- `GET /v1/render-capabilities` reports `moderngl_glsl_compositor.version: "v4"` and all Phase 9 feature flags.
- See `docs/v5/PHASE9_CREATIVE_FEATURES_GUIDE.md` for copy-paste JSON examples.


---

## Phase 10 — Motion Design & Audio Engine Extensions (`5.3.0-staging`)

- **All existing 8 core routes + 11 control routes remain backward-compatible** (`schema_version: "5.0.0"` preserved).
- **Audio-only editing via `propose_scene_edit` / `audio_tracks`:** Updating only `audio_tracks` or `master_audio` preserves `computeVisualTimelineKey()` (when no layer uses `audio_reactive.enabled`) and executes the `-c:v copy` stream-copy remux fast-path (`audio_only_remux: true`, `frames_rendered: 0`).
- **Portable TTS:** Tracks with `tts_text` are pre-synthesized on InstaBox via `preparePortableAudioBundle()` and packed into `library/` inside the Colab tarball — no host `tts.py` path is required on Colab.
- **Full parameter & JSON Patch reference:** See `docs/v5/PHASE10_MOTION_AND_AUDIO_GUIDE.md`.

---

## Hardened Single-Use Trusted Render Approvals (n8n Integration — `5.5.1-staging`)

> **Never expose `STUDIO_APPROVAL_ISSUER_KEY` or minted `approval_token` values to ChatGPT, prompts, or Telegram.** All approval minting and header injection happen strictly server-side inside n8n.

### Required n8n Credentials (2 Separate Header Auth Credentials)
1. **`Video Studio V5 Staging (n8n adapter)`** *(existing)* — `X-API-Key: <owner_n8n_adapter key>` (`studio:read`, `studio:write`, `studio:preview`).
2. **`Video Studio V5 Approval Authority`** *(separate, restricted)* — `X-API-Key: <STUDIO_APPROVAL_ISSUER_KEY>` (exclusive scope `studio:approval_issue`; stored ONLY in `/data/state/secrets/studio_v5_staging.env` mode `0600` on InstaBox and in this n8n credential).

### Option A — Direct Server-Side Approval & Dispatch (Recommended for n8n `render_project_v5` Branch)
1. **Policy gate (n8n IF/Code node):** Enforce `gpu === "T4"`, `estimated_cu <= 0.50`, and explicit user approval before continuing.
2. **Mint single-use token (HTTP node, Approval Authority credential):**
   - `POST https://studio-v5-staging.indiannews360.live/v1/approvals/project-render`
   - Body: `{ "owner_id": "owner_n8n_adapter", "project_id": "{{ $json.project_id }}", "base_revision": "{{ $json.expected_revision }}", "mode": "{{ $json.mode }}", "gpu": "T4", "max_estimated_cu": 0.50, "ttl_seconds": 300 }`
   - Returns `{ approval_token, jti, base_revision, mode, gpu, scene_ids, expires_at, cost_estimate, single_use: true }`.
   - Fail closed on `409 STALE_REVISION` or `422 BUDGET_EXCEEDED`.
3. **Dispatch render (HTTP node, `owner_n8n_adapter` credential):**
   - `POST https://studio-v5-staging.indiannews360.live/v1/projects/{{ $json.project_id }}/renders`
   - Headers:
     - `X-Studio-Approval-Token: {{ $('Mint Approval').item.json.approval_token }}` *(preferred — keeps token out of JSON body!)*
     - `Idempotency-Key: {{ $json.request_id }}`
   - Body: `{ "mode": "{{ $json.mode }}", "gpu": "T4", "request_id": "{{ $json.request_id }}" }` *(NO `approval_token` or `approved` boolean in body!)*
4. **Respond to ChatGPT:** Return ONLY `{ job_id, project_id, base_revision, scope, scene_ids, mode, gpu, status, duplicate }`. Strip `approval_token` and `jti` — never return or log them.

### Option B — Two-Step Pending Approval Request (Optional Human-in-the-Loop, Zero Telegram Dependency)
1. Owner/MCP creates pending record: `POST /v1/projects/:id/render-approvals:request` (no approval key needed) → `{ approval_request_id, status: "pending", cost_estimate, expires_at }`.
2. Trusted n8n approval webhook/workflow approves: `POST /v1/approvals/requests/:approval_request_id:approve` (Approval Authority credential) → returns single-use `approval_token`, then dispatches `POST /v1/projects/:id/renders` with `X-Studio-Approval-Token`.

### Guarantees Enforced Server-Side
- **Token binding:** HMAC-SHA256 bound to `(owner_id, project_id, base_revision, mode, gpu, sha256(sorted(scene_ids)), jti, exp)`.
- **Single-use replay protection:** `consumed_approvals` SQLite table rejects any reuse of `jti` on a different `request_id` with `403 APPROVAL_REQUIRED` (while still permitting exact idempotent replay with the **same** `Idempotency-Key` / `request_id`).
- **No secret leakage:** `approval_token` and `jti` are never echoed in render responses or stored in `render_jobs` / `artifacts`.
- **Caller booleans ignored:** `approved: true` / `owner_approved: true` are strictly rejected.
- **Zero Telegram dependency** for MCP renders.
