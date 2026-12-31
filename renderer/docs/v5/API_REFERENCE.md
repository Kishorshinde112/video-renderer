# Video Studio V5 — REST API Reference

Base boundary: authenticated JSON REST behind `STUDIO_V5_ENABLED=1` (staging default `http://127.0.0.1:8788`).
Authentication: `X-API-Key: <key>` or `Authorization: Bearer <key>` (mapped server-side to `{ owner_id, scopes }`; body-supplied `owner_id` or `approved` flags are ignored).

## 1. Eight Authoritative Adapter Routes

### 1.1 `GET /v1/timeline-schema` (`get_timeline_schema`)
Read-only; never wakes renderer or VPS.
```json
{
  "schema_version": "5.0.0",
  "schema": { "...": "JSON Schema for TimelineV5" },
  "capabilities": {
    "scene_preview_isolated": true,
    "scene_preview_in_context": true,
    "strict_renderer": true,
    "frame_based_timeline": true,
    "json_patch_proposals": true,
    "shared_object_continuity": true,
    "plate_3d_caching": true,
    "feedback_loop_max_passes": 2,
    "colab_gpu_rendering": false,
    "blender_rendering": false
  }
}
```

### 1.2 `POST /v1/timelines:validate` (`validate_timeline`)
Validates schema, IDs, DAG cycles, asset security, renderer requirements, and budgets. No project creation or rendering.
Request:
```json
{ "schema_version": "5.0.0", "timeline": { "title": "Demo", "scenes": [...] } }
```
Response (`200`):
```json
{ "valid": true, "issues": [], "requested_renderer": "3d_moderngl", "scene_mix": { "2d": 2, "3d_moderngl": 1 } }
```

### 1.3 `GET /v1/projects/:id` (`get_project` / MCP `get_project_v5`)
Supports V5 opaque IDs (`prj_...`) and lazily imports legacy 12-char IDs for `owner_primary`.
Response (`200`):
```json
{
  "project_id": "prj_...",
  "revision": "rev_0001_...",
  "schema_version": "5.0.0",
  "spec": { "...": "TimelineV5" },
  "scene_ids": ["scn_hook_2d", "scn_pump_3d", "scn_cta_2d"],
  "render_active": false
}
```

### 1.4 `POST /v1/projects/:id/scene-edits:propose` (`propose_scene_edit`)
Non-destructive proposal; never mutates project or starts a render.
Request:
```json
{
  "scene_id": "scn_pump_3d",
  "expected_revision": "rev_0001_...",
  "patch": [{ "op": "replace", "path": "/camera/fov", "value": 42 }]
}
```
Response (`200`):
```json
{
  "proposal_token": "prop_...",
  "base_revision": "rev_0001_...",
  "scene_id": "scn_pump_3d",
  "diff": [{ "op": "replace", "path": "/camera/fov", "before_exists": true, "after_exists": true, "before": 55, "after": 42 }],
  "impact": {
    "isolated_safe": true,
    "reasons": ["camera_changed"],
    "affected_scene_ids": ["scn_pump_3d"],
    "full_timeline": false,
    "invalidates_3d_plate": true,
    "invalidates_2d_composite": true,
    "invalidates_audio": false,
    "dirty_frame_ranges": [{ "scene_id": "scn_pump_3d", "start_frame": 60, "end_frame": 150 }]
  },
  "expires_at": "2026-12-20T00:00:00.000Z"
}
```

### 1.5 `POST /v1/projects/:id/scene-previews` (`render_scene_preview`)
Required header: `Idempotency-Key` matching `body.request_id`.
Optional header: `X-Studio-Full-Preview-Token` (when `allow_full_timeline: true` and caller lacks `studio:full_preview` scope).
Request:
```json
{ "proposal_token": "prop_...", "scope": "isolated", "request_id": "req_001", "allow_full_timeline": false }
```
Response (`202`):
```json
{
  "job_id": "job_...",
  "project_id": "prj_...",
  "base_revision": "rev_0001_...",
  "scope": "isolated",
  "scene_ids": ["scn_pump_3d"],
  "mode": "preview",
  "status": "queued"
}
```
Idempotency persisted on `(owner_id, project_id, request_id)` with canonical `request_fingerprint`. Altered duplicate returns `409 REQUEST_CONFLICT`. Exact replay after restart or revision advance returns original job with original `base_revision`.

### 1.6 `POST /v1/projects/:id/scene-edits:apply` (`apply_scene_edit`)
Required header: `X-Studio-Approval-Token` (server HMAC-signed binding `owner_id`, `project_id`, `base_revision`, `proposal_fingerprint`).
Request:
```json
{ "proposal_token": "prop_...", "expected_revision": "rev_0001_..." }
```
Response (`200`, never auto-renders):
```json
{
  "project_id": "prj_...",
  "previous_revision": "rev_0001_...",
  "revision": "rev_0002_...",
  "scene_id": "scn_pump_3d",
  "status": "applied"
}
```

### 1.7 `GET /v1/render-jobs/:id` (`get_render_result`)
Strictly read-only SQLite `SELECT` — zero writes, zero wake calls, zero link minting.
Returns `Retry-After: 2` when status is `queued` or `running`.
Response (`200`):
```json
{
  "job_id": "job_...",
  "project_id": "prj_...",
  "base_revision": "rev_0001_...",
  "scope": "isolated",
  "mode": "preview",
  "status": "ready",
  "stage": "completed",
  "progress": 1,
  "requested_renderer": "2d",
  "actual_renderer": "v5_python_pillow_ffmpeg_2d",
  "scene_mix": { "2d": 1 },
  "duration_seconds": 34.86,
  "warnings": [],
  "artifacts": [{ "artifact_id": "art_...", "kind": "mp4", "mime_type": "video/mp4", "bytes": 452465, "sha256": "..." }]
}
```

### 1.8 `POST /v1/render-jobs/:id/delivery` (`issue_result_link`)
Mints an expiring (`3600s`) single-artifact download link without rerendering.
Request:
```json
{ "artifact_id": "art_..." }
```
Response (`200`):
```json
{ "artifact_id": "art_...", "url": "/v1/delivery/<signed_token>", "expires_at": "2026-12-20T01:00:00.000Z" }
```

## 2. Supporting Routes
- `POST /v1/projects` — Create a V5 project (`201`).
- `GET /v1/projects/:id/revisions` — Revision history list (`200`).
- `POST /v1/projects/:id/rollback` — Approval-gated rollback creating a **new** revision (`200`).
- `GET /v1/delivery/:token` — Stream artifact using signed single-artifact token (`X-Artifact-SHA256` header).
- `POST /v1/internal/render-jobs/:id/callback` — Worker completion callback authenticated via `X-Studio-Callback-Timestamp` + `X-Studio-Callback-Signature` (`v1=<hmac_sha256>` within `300s` skew window).

## 3. Structured Error Format & Mappings
```json
{
  "error": {
    "code": "STALE_REVISION",
    "message": "expected_revision does not match current project revision",
    "field": null,
    "details": {},
    "request_id": "req_..."
  }
}
```
| HTTP | Code |
|---|---|
| `400` | `INVALID_INPUT` |
| `401` | `UNAUTHENTICATED` |
| `403` | `APPROVAL_REQUIRED` |
| `404` | `PROJECT_NOT_FOUND`, `JOB_NOT_FOUND` |
| `409` | `STALE_REVISION`, `PROJECT_BUSY`, `REQUEST_CONFLICT` |
| `410` | `PROPOSAL_EXPIRED` |
| `422` | `INVALID_SPEC`, `CONTEXT_REQUIRED`, `CONTEXT_UNSUPPORTED`, `FULL_PREVIEW_REQUIRED` |
| `429` | `RATE_LIMITED` |
| `503` | `RENDERER_UNAVAILABLE` |
