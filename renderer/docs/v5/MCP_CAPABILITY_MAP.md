# Video Studio V5 — MCP Integration & Capability Map

## 1. Adapter Action ↔ REST Endpoint ↔ MCP Tool Mapping
| n8n Adapter Action | V5 REST Endpoint | V5 MCP Tool | Side Effects |
|---|---|---|---|
| `get_timeline_schema` | `GET /v1/timeline-schema` | `get_timeline_schema` | None (no wake, no render) |
| `validate_timeline` | `POST /v1/timelines:validate` | `validate_timeline` | None (no create, no render) |
| `get_project` | `GET /v1/projects/:id` | `get_project_v5` | Read-only (lazy legacy import for `owner_primary` 12-char IDs) |
| `propose_scene_edit` | `POST /v1/projects/:id/scene-edits:propose` | `propose_scene_edit` | Persists proposal row; never mutates project or renders |
| `render_scene_preview` | `POST /v1/projects/:id/scene-previews` | `render_scene_preview` | Reserves preview job atomically + outbox (idempotent) |
| `apply_scene_edit` | `POST /v1/projects/:id/scene-edits:apply` | `apply_scene_edit` | Atomic CAS revision bump after HMAC approval; never auto-renders |
| `get_render_result` | `GET /v1/render-jobs/:id` | `get_render_result` | Strictly read-only `SELECT`; returns `Retry-After` |
| `issue_result_link` | `POST /v1/render-jobs/:id/delivery` | `issue_result_link` | Mints expiring single-artifact link; never rerenders |

## 2. Coexistence With Legacy MCP Tools
Legacy MCP tools remain intact on `/mcp` so existing workflows continue unaffected:
- `studio_catalog`, `create_project`, `update_scene`, `replace_spec`, `render`, `get_project` (12-char legacy IDs), `list_projects`, `upload_asset`, `import_asset`, `list_assets`.
- Because `get_project` is already registered for legacy v0.1 projects, V5 registers `get_project_v5` on MCP while REST exposes `GET /v1/projects/:id`.
- Live n8n staging adapter workflows (`oKbEZSM8jswNsdk8`, `executions/8823`, `iJ5E5cL3jw5xEG3f`) returned HTTP `401` unauthenticated during audit; live adapter integration testing is pending authenticated staging access.

## 3. Advertised Capability Flags
Only implemented & verified capabilities are advertised by `GET /v1/timeline-schema`:
| Capability Flag | Staging Value | Notes |
|---|---|---|
| `scene_preview_isolated` | `true` | Verified in Tests 04, 10, 26 |
| `scene_preview_in_context` | `true` | Verified in Test 15 (off-switch) and 12s SaaS benchmark |
| `strict_renderer` | `true` | Verified in Test 25 (`503 RENDERER_UNAVAILABLE`) |
| `frame_based_timeline` | `true` | Integer frame indices, `schema_version: "5.0.0"` |
| `json_patch_proposals` | `true` | RFC 6902 subset (`add`/`replace`/`remove`/`test`) |
| `shared_object_continuity` | `true` | Cross-scene `object_id` + `CONTEXT_REQUIRED` guard |
| `plate_3d_caching` | `true` | Verified in Tests 26 & 28 (mock/stub + key hashing) |
| `feedback_loop_max_passes` | `2` | Bounded in `src/v5/feedback.js` |
| `colab_gpu_rendering` | `false` (staging) | Disabled while `STUDIO_ALLOW_REAL_GPU=0` |
| `blender_rendering` | `false` | Binary present on VPS; V5 integration not yet implemented |

## 4. Auth & Ownership Boundaries
- Server derives `owner_id` and `scopes` exclusively from verified API keys (`STUDIO_AUTH_KEYS_JSON` or `options.principals`).
- Cross-owner access to projects, proposals, jobs, and artifacts returns `404` without revealing existence.
- `apply_scene_edit` requires a server-signed HMAC approval token binding `(owner_id, project_id, base_revision, proposal_fingerprint)` — body booleans (`approved: true`) are rejected with `403 APPROVAL_REQUIRED`.
- Full-timeline previews require either `studio:full_preview` scope or a server-signed `X-Studio-Full-Preview-Token`.
- Zero Telegram, publishing, or automatic final-render calls exist in the V5 router.
