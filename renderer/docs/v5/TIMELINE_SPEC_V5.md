# Video Studio V5 — Timeline Specification (`schema_version: "5.0.0"`)

Source of truth: `/data/spikes/studio-v5-staging/src/v5/schema.js`, `src/v5/animation.js`, `src/v5/validator.js`.

## 1. Coordinate System & Timing Rules
- **Origin:** Top-left `(0, 0)` for 2D/UI layers; `+x` right, `+y` down, `+z` toward viewer/depth ordering.
- **Dimensions & Aspect Presets:** `16:9` (`1920x1080`), `9:16` (`1080x1920`), `1:1` (`1080x1080`), `4:5` (`1080x1350`), or `custom` (`64..7680` px, bounded by `budgets.max_pixels`).
- **Frame-based timing:** All positions, durations, handles, keyframes, markers, and audio segments use **integer frame indices** (`0`-based, half-open `[start_frame, end_frame)`).
- **FPS:** Integer `1..120` (default `30`).
- **Local vs global time:** Each scene defines `duration_frames`, `in_frame`, `out_frame`, `handle_in_frames`, `handle_out_frames`, `playback_rate`, `reverse`, and optional `time_remap`. Global frame offset of scene `i` is the cumulative sum of preceding `duration_frames`.
- **Color spaces:** `'srgb' | 'rec709' | 'p3'` (default `'rec709'`).
- **Deterministic RNG:** `seed` (integer, default `42`) feeds `mulberry32` PRNG and `deterministicNoise1D` in `src/v5/animation.js` and `np.random.default_rng(seed)` in `renderer_v5/render_frames.py`.

## 2. Stable Identifiers & Hierarchy
- Pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`.
- **`scene_id`:** Unique per timeline; preserved across edits and legacy import (`sc_<legacy_id>_<idx>`).
- **`layer_id`:** Unique per scene; preserved across edits.
- **`object_id`:** Optional stable cross-scene identity enabling **shared-object continuity** (e.g., `obj_phrase_airport_pickups` gliding from research panel to email composer) and cross-scene impact detection.
- **`parent_id` / `mask_layer_id` / `composition_ref`:** Parent-child transform inheritance, masking, and nested compositions (`nested_compositions`). Circular dependencies are rejected by `validateDependencies()`.

## 3. Layer Types & Editable SaaS UI Primitives
Core layers: `text`, `rich_text`, `image`, `video`, `shape`, `vector_path`, `mask`, `background`, `gradient`, `object_3d`, `plate_3d`, `particles`, `camera`, `light`, `caption`, `group`, `composition_ref`.

Editable SaaS UI primitives (exposing `ui_props`, `fill`, `stroke`, `corner_radius`, `transform`, `keyframes`):
- `ui_email_composer`, `ui_browser_window`, `ui_research_panel`, `ui_search_results`, `ui_data_table`, `ui_contact_card`, `ui_dashboard`, `ui_workflow_diagram`, `ui_notification`, `ui_chart`, `ui_progress`, `ui_input`, `ui_button`, `ui_cursor`, `ui_connector`, `svg_graphic`.

> Note on renderer coverage: `renderer_v5/render_frames.py` currently renders gradients, backgrounds, shapes, particles, `text`/`rich_text`/`caption` (with highlight sweeps, pills, Inter + Noto Sans Devanagari fonts), `ui_email_composer`, `ui_research_panel`, `ui_browser_window`, `ui_dashboard`, `ui_notification`, `ui_contact_card`, `ui_button`, and `ui_progress`. Remaining `ui_*` types are validated in schema and ready for renderer extensions.

## 4. Animation Engine (`src/v5/animation.js`)
- **10 easing types:** `linear`, `ease_in`, `ease_out`, `ease_in_out`, `cubic_bezier`, `spring` (`stiffness`, `damping`, `mass`), `overshoot`, `bounce`, `elastic`, `step`.
- **Keyframe tracks:** Independent per-property tracks (`transform.x`, `transform.y`, `opacity`, `width`, `font_size`, etc.), supporting `hold`, `loop` (`none`/`cycle`/`pingpong`), `repeat_count`, and `delay_frames`.
- **Motion paths:** `linear`, `catmull_rom`, `bezier` with optional `follow_tangent`.
- **Procedural animation:** `noise`, `wave`, `orbit`, `spin`, `pulse`, `drift`.
- **Declarative constraints:** `attach_label`, `connect_arrow`, `follow_object`, `maintain_spacing`, `fit_container`, `align_group`, `shared_continuity` — cycle-checked before acceptance.

## 5. True-3D Scenes & Strict Renderer Contract
- Scene `renderer`: `'2d' | '3d_moderngl' | '3d_blender' | 'hybrid'`.
- `object_3d` supports `kit`, `kit_options`, `shape`, `mesh_asset` (GLTF/GLB/OBJ), `material`, `metallic`, `roughness`, `transparent`, `pivot`, `joint` (`fixed`/`hinge`/`slider`/`ball`/`gear` + `rpm`), `exploded_offset`, `cutaway` (`plane_normal`, `offset`, frame range), `spin`, and `look`.
- **Strict rule:** Requesting `3d_*` when the renderer is unavailable returns `503 RENDERER_UNAVAILABLE`. Never silently downgrades to 2D.
- **Plate separation:** `computePlate3DKey()` hashes only 3D geometry, materials, camera, lighting, seed, resolution, FPS, color space, and `renderer_version` — excluding 2D text/caption overlays so overlay edits reuse cached 3D plates.

## 6. Audio Timeline & Markers
- `audio_tracks`: `voiceover`, `music`, `sfx` with integer `[start_frame, end_frame)`, `volume`, `volume_keyframes`, `fade_in_frames`, `fade_out_frames`, `crossfade_frames`, `duck_under`, `duck_db`, `normalize_lufs`, `word_timestamps`, `sentence_timestamps`, and `beat_frames`.
- `markers`: `timeline`, `narration`, `beat`, `chapter`, `cue`.

## 7. Security & Resource Budgets
- Rejects shell commands, executable code, filesystem traversal (`..`), non-allowlisted URL schemes, and SVG script injection in `validator.js`.
- Default resource budgets: `max_frames: 18000`, `max_layers_per_scene: 120`, `max_pixels: 8294400`, `max_polish_passes: 2`.
- Non-destructive JSON Patch: RFC 6902 subset (`add`, `replace`, `remove`, `test`), non-root paths only, max `64` ops, rejects `__proto__`/`constructor`/`prototype`.
