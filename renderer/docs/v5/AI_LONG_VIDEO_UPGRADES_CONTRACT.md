# V5 Staging Improvements for AI-Authored Long Videos — API & MCP Contract

## 1. New & Updated MCP Tools / REST Endpoints

| MCP Tool | REST Endpoint | Purpose | Parameters |
|---|---|---|---|
| `create_project_v5_from_asset` (new) | `POST /v1/projects:from-asset` | Create project directly from a `.json` timeline asset (`>=100KB`) | `{ timeline_asset, schema_version? }` |
| `rollback_project` (updated) | `POST /v1/projects/:id/rollback` | Roll back project to `target_revision` (owner `studio:owner_direct_apply` applies directly; otherwise `approval_token` or `approval_request_id`) | `{ project_id, target_revision, expected_revision, approval_token?, approval_request_id? }` |
| `create_project_v5` (updated) | `POST /v1/projects` | Create project from inline JSON **or** `timeline_asset` (`>=100KB` uploaded JSON) | `{ timeline?, timeline_asset?, schema_version? }` |
| `replace_project_timeline` (updated) | `POST /v1/projects/:id/timeline:replace` | Replace timeline from inline JSON **or** `timeline_asset` | `{ project_id, expected_revision, timeline?, timeline_asset?, approval_token?, approval_request_id? }` |
| `append_scenes_v5` (new) | `POST /v1/projects/:id/scenes:append` | Append 1–60 scenes atomically with optimistic concurrency | `{ project_id, expected_revision, scenes[] }` |
| `replace_scene_v5` (new) | `PUT /v1/projects/:id/scenes/:scene_id` | Replace one scene by `scene_id` atomically | `{ project_id, scene_id, scene, expected_revision? }` |
| `concat_renders_v5` (new) | `POST /v1/render-jobs:concat` | Join 2–30 completed owner render MP4s with audio continuity (0 GPU) | `{ job_ids[], title?, crossfade_seconds? }` |
| `apply_scene_edit` (updated) | `POST /v1/projects/:id/scene-edits:apply` | Apply proposal (owner keys with `studio:apply` apply directly; others pass `approval_token` or `approval_request_id`) | `{ project_id, proposal_token, expected_revision, approval_token?, approval_request_id? }` |
| `request_approval` (new) | `POST /v1/approvals/requests` | Mint a private one-click `approval_url` for any action | `{ project_id, action, mode?, gpu?, scene_ids?, proposal_token?, target_revision?, timeline_sha256?, ttl_seconds? }` |
| `render_project_v5` (updated) | `POST /v1/projects/:id/renders` | Preview or owner-requested `mode: "final"` (1080p T4, no auto-retry) | `{ project_id, mode: "preview"|"final", scene_ids?, gpu?, request_id, approval_token?, approval_request_id? }` |
| `get_asset_catalog` (updated) | `GET /v1/assets` | Lists owner assets **plus** `library_files` (images, video clips, audio, timeline JSONs) | `{ kind?, query?, tag?, include_library? }` |
| `validate_timeline` (updated) | `POST /v1/timelines:validate` | Supports `timeline_asset` + returns `warnings[]` for unknown keyframe keys, unknown asset IDs, missing `asset_src` | `{ schema_version?, timeline?, timeline_asset? }` |

### Uploading Large Timelines (`>=100KB`)
- `POST /api/assets?name=module5_full.json` (staging library accepts `.json` up to 20 MB and validates JSON).
- OR `register_asset({ name: "module5_full.json", kind: "timeline_json", content_base64: "..." })` (V5 owner catalog, up to 15 MB).
- Then call `create_project_v5({ timeline_asset: "module5_full.json" })` or `replace_project_timeline({ project_id, expected_revision, timeline_asset: "module5_full.json" })`.

## 2. Gradient Alpha Fix
- Both GPU `GRADIENT_FRAG_SHADER` / `draw_gradient_gpu` and CPU `make_gradient_img` now alpha-composite linear & radial gradients over underlying layers using `rgba(...)` / `rgb(...)` / `#RRGGBBAA` / `transparent` stops and respect bounded `(x, y, width, height)`.

## 3. Coordinate, Timing & Loop Rules
- `transform.x / y`: **top-left** pixel coordinate of the layer bounding box.
- Scale and rotation use **`pivot_x / pivot_y`** (normalized `0..1`), **not** `anchor_x / anchor_y`.
- Keyframe `frame` values are **scene-relative** (`0` = first frame of scene), not layer-relative.
- `motion_path.points`: `[x, y, z]` **top-left** positions; default easing is `{ "type": "ease_in_out" }`.
- Track `loop` modes: `"none"`, `"cycle"`, `"pingpong"` / `"ping_pong"`.
- Full per-layer animatable keyframe catalog is published live at `GET /v1/timeline-schema` (`animatable_properties`) and `GET /v1/creative/capabilities`.
- `trim_path.start`, `trim_path.end`, `trim_path.offset`, `trim_path.dash_offset` are supported as aliases for `trim_start`, `trim_end`, `trim_offset`, `dash_offset`.

## 4. Parameterised `nested_compositions` + `composition_ref`
Use `params_schema` (defaults) on `nested_compositions[]` and `params` / `layer_overrides` on `composition_ref`. Placeholders like `"{{value}}%"`, `"{{label}}"`, `"{{color}}"`, or exact `"{{arc_deg}}"` (preserving numeric type) are interpolated at render time. Examples are returned live in `get_timeline_schema().component_examples`.

## 5. Assets (`asset_src` Bare Library Filenames)
Bare filenames in the Studio library (images, videos `.mp4/.mov/.webm`, audio) can be placed directly in `asset_src` and are auto-registered per owner on first render use (SHA-256 deduplicated).

## 6. Audio SFX Presets, Music Beds & Default Ducking
- **Procedural SFX (`kind: "sfx"`):** `synth:whoosh`, `synth:whoosh_up`, `synth:whoosh_down`, `synth:send_swoosh`, `synth:tick`, `synth:type_tick`, `synth:click`, `synth:beep`, `synth:sonar_ping`, `synth:water_hiss`, `synth:chime`, `synth:pop`, `synth:ui_select`, `synth:riser`, `synth:impact`, `synth:mech_hum`, `synth:pad`.
- **Music Beds (`kind: "music"`):** `bed:ambient_maritime`, `bed:tech_pulse`, `bed:documentary_warm`, `bed:calm_corporate`, `bed:tension_underscore`, `synth:ambient_bed`.
- **Default VO Ducking:** Any `kind: "music"` track with `duck_under` omitted automatically ducks under all `kind: "voiceover"` tracks (`auto_duck_voiceover: true`). Pass `duck_under: []` or `auto_duck_voiceover: false` to disable.
