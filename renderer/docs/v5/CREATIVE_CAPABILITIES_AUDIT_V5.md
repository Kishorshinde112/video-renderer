# Video Studio V5 — Creative Capabilities Audit (Phase 8, Renderer v4.0)

**Scope:** Honest, code-verified audit of Video Studio V5 staging (`/data/spikes/studio-v5-staging`, branch `feat/video-studio-v5`, renderer `v4.0.0`) against four studio-grade production categories:
1. Premium SaaS Advertisements
2. Cinematic Documentaries
3. Technical Engineering Explainers
4. Complex 3D Animation

**Design Principle:** All creative capabilities remain fully programmable via the editable frame-based timeline (`schema_version: 5.0.0`). No template restrictions are introduced; presets/kits remain optional building blocks.

---

## 1. Executive Summary Matrix

| Capability Area | Current Status | Backing Implementation |
|---|---|---|
| Frame-based deterministic timeline, integer frames, FPS, nested comps | **WORKING** | `src/v5/schema.js`, `render_frames.py` |
| Independent keyframes, 10 easings (incl. `cubic_bezier`, `spring`, `overshoot`, `bounce`, `elastic`), loops, procedural noise | **WORKING** | `apply_easing`, `solve_bezier`, `eval_track`, `apply_procedural` |
| Parenting, constraints, motion paths, shared-object continuity | **WORKING** | `evaluate_scene_layers`, `eval_motion_path`, schema constraints |
| 16 editable SaaS UI primitives (email, browser, research, dashboard, table, chart, diagram, cursor, connector, etc.) | **WORKING** | `render_layer_to_rgba` (`ui_*` branches) |
| GPU compositing v3 (ping-pong FBOs, tight sprite cache, GPU gradients, transform/pivot/rotation, 7 blend modes, GPU alpha mask, GPU shadow/glow, directional shutter motion blur) | **WORKING (CPU GL verified; T4 pending Phase 8 approval)** | `renderer_v5/gpu_compositor.py` v3 (`ModernGLCompositor`) |
| Glyph atlas caching (Latin per-char + Devanagari Hindi/Marathi whole shaped word) | **WORKING** | `renderer_v5/glyph_atlas.py` (`GlyphAtlas`) |
| Multi-track FFmpeg audio (VO, TTS, music, SFX, fades, ducking, automation, QC) | **WORKING** | `renderer_v5/audio_mix.py` |
| Parallel deterministic SHA-256 frame hashing & dirty-segment reuse | **WORKING** | `ParallelFrameHasher`, `_compute_segment_key`, `segments_cache.tar` |
| True 3D ModernGL/EGL (`engine3d` + `centrifugal_pump` kit + custom GLTF/OBJ meshes + camera orbit + cutaway + fluid polylines) | **WORKING (T4 verified in Phase 6/7)** | `/data/spikes/studio/engine3d/{scene,gl,geom,actors,kits}.py` |
| Blender headless 3D backend (`STUDIO_ALLOW_BLENDER=1`) | **IMPLEMENTED (optional backend)** | `renderer_v5/render_blender.py` |
| Direct per-pixel vector/SDF GPU rasterization (zero Pillow for shapes/cards) | **PARTIAL** | Tight sprites cache static/appearance-only shapes, but initial rasterization still uses Pillow |
| True sub-frame temporal motion blur (multi-sample frame accumulation) | **PARTIAL** | Current shader does analytical directional shutter blur (fast, single-pass), not rotational/deforming sub-frame sampling |
| Full character-level/per-glyph GPU text layout & MSDF scaling | **PARTIAL** | `GlyphAtlas` packs bitmap runs per font size; scaling >2× can soften vs MSDF |
| Film-grade color pipeline (3D LUT, ACES/Rec.709 tone mapping, halation, chromatic aberration, film grain) | **MISSING** | Post grade supports exposure, contrast, saturation, vignette, bloom |
| Camera rig features (rack focus/bokeh DOF in 2D compositor, handheld shake presets, optical lens flare, 2.5D parallax camera) | **MISSING / PARTIAL** | 2D pan/zoom exists; true bokeh DOF & 2.5D z-plane projection missing |
| Complex animated vector morphing & Lottie/SVG full spec (gradients, clips, masks inside SVG, variable stroke widths) | **MISSING / PARTIAL** | `parse_svg_path_points` handles polylines & trim progress; no multi-stop SVG gradients or Bézier shape morphing |
| General-purpose GPU particle physics (curl noise, collisions, sprite textures, depth-sorted 3D particles) | **PARTIAL** | Deterministic basic particles exist in `render_layer_to_rgba`; not GPU-instanced |
| Articulated 3D rigging, IK/FK, rigid-body/fluid physics, volumetric smoke/fire, custom PBR shader graphs | **MISSING** | `engine3d` supports rigid hierarchical transforms and kits; no IK, fluid solver, or GLSL material graph |

---

## 2. Category-by-Category Audit

### A. Premium SaaS Advertisements (e.g., Outreach Demo, Product Launches)

**Working:**
- Editable UI primitives (`ui_email_composer`, `ui_browser_window`, `ui_research_panel`, `ui_dashboard`, `ui_notification`, `ui_contact_card`, `ui_search_results`, `ui_data_table`, `ui_workflow_diagram`, `ui_chart`, `ui_input`, `ui_button`, `ui_progress`, `ui_cursor`, `ui_connector`).
- True shared-object continuity across scenes (e.g., highlighted phrase moving seamlessly along a curved motion path from research panel to email composer).
- Spring/overshoot/cubic-Bézier easing, frosted glass cards (`apply_frosted_glass` GPU blur), GPU drop shadow/outer glow, GPU gradients, directional motion blur.
- Hindi, Marathi, and English shaping via `GlyphAtlas` (never splits Devanagari conjuncts/matras).

**Missing / Preventing Studio-Grade Output:**
1. **Rich inline text spans & animated markers:** No per-span font weight/color/gradient/animated pill highlight/wavy underline within a single paragraph without layering separate objects.
2. **True cursor interaction choreography:** No declarative click ripple, drag-and-drop ghost binding, text-selection drag sweep, or hover-state style transitions driven automatically from UI component state.
3. **Interactive device mockups with perspective 3D tilt:** SaaS ads frequently tilt browser/phone frames in 3D space (`rotateX`/`rotateY` perspective warp) with specular glass sweep; current GPU sprite shader does affine 2D scale/rotate/translate only.
4. **Vector path morphing & variable-width trim strokes:** Rounded arrow heads, tapered ink strokes, and logo morphs between two arbitrary shapes are not supported.
5. **Dynamic auto-layout & responsive reflow constraints:** Changing copy length does not automatically reflow downstream sibling cards or auto-resize wrapping containers (currently relies on explicit coordinates/max_width).
6. **MSDF glyph rendering:** Scaling a headline smoothly from `0.2×` to `4×` uses bitmap mip/bilinear scaling rather than crisp signed-distance-field outlines.

### B. Cinematic Documentaries (e.g., Maritime History, Investigative Explainers)

**Working:**
- Multi-track FFmpeg audio mixing with narration, TTS, music, SFX, fades, volume automation, sidechain ducking, and QC clipping/silence checks.
- Ken Burns-style pan/zoom via animated keyframes on image/video layers.
- Dissolve, wipe, mask, blade, and shared-object transitions (`TRANSITION_TYPES`).
- Vignette, exposure, contrast, saturation, and bloom post-grading.

**Missing / Preventing Studio-Grade Output:**
1. **Color grading & film emulation:** No `.cube` 3D LUT support, lift/gamma/gain color wheels, split toning, ACES/film-curve tone mapping, halation, chromatic aberration, or procedural film grain.
2. **2.5D parallax & camera projection:** No Z-depth camera plane separating foreground/midground/background photos with real perspective parallax and rack-focus depth of field.
3. **Procedural map & route animations:** No built-in geo/map coordinate projection, animated maritime shipping routes, elevation callout lines, or archival document highlighter masks with paper-texture multiply.
4. **Optical flow / frame blending / variable speed ramps:** Reverse playback and smooth slow-motion time remapping (`<1×` speed with optical flow) are not implemented.
5. **Audio-reactive visual FX & beat-locked cuts:** RMS envelope extraction exists (`compute_audio_rms_envelope`), but multi-band FFT frequency reactivity (bass/mid/high driving particles, glow, camera pulse) and automatic beat-grid detection are missing.
6. **Documentary lower-thirds/split-screen auto-templates with safe-area guides** as optional non-destructive presets.

### C. Technical Engineering Explainers (e.g., Pumps, Turbines, Circuits, Fluid Systems)

**Working:**
- True 3D `engine3d` renderer with `centrifugal_pump` kit, rotating impeller, cutaway housing, polyline fluid flow particles, orbit camera, and hardware EGL acceleration on Tesla T4.
- Independent 2D callout labels and connectors decoupled from 3D plates (changing label text never invalidates the cached 3D plate).
- Dirty-segment caching (`segments_cache.tar`) + 3D plate caching verified on T4 (Phase 7 Test C1: 10.82× faster incremental edit).

**Missing / Preventing Studio-Grade Output:**
1. **3D-to-2D projected callout anchors:** Callout arrows and labels are currently positioned manually in 2D screen space; they do not automatically project live 3D world bone/mesh socket coordinates through the camera view-projection matrix (`screen_xy = MVP * world_pos`) every frame.
2. **Procedural cross-section clipping planes:** Arbitrary animated boolean/plane cutaways with hatched cross-section caps (standard CAD/engineering visualization look) are missing for imported arbitrary meshes.
3. **Dynamic exploded-view choreography:** Schema lacks a declarative `explode_factor` / radial offset vector per sub-assembly with dashed assembly guide lines.
4. **Parametric technical diagrams:** No schematic/fluid-symbol primitive set, live animated dimension lines (measuring arrows + live unit readouts), or synchronized dual-panel cutaway + live telemetry graph (pressure/flow/RPM curve tied directly to 3D shaft angle).
5. **Multi-layer 3D compositing passes (AOVs):** No separate depth (`Z`), normal, object-ID/cryptomatte, or specular passes exported from `engine3d`/Blender for exact depth-occluded 2D callouts (labels going *behind* a foreground pipe) or selective glow on specific metal parts.

### D. Complex 3D Animation

**Working:**
- ModernGL/EGL hardware 3D (`engine3d`) with HDR IBL (`studio.hdr`), PBR-like metallic/roughness materials, mesh import (GLTF/GLB/OBJ), hierarchical transforms, and optional Blender headless rendering (`render_blender.py`).
- Strict renderer enforcement: never silently substitutes 2D when 3D is requested.

**Missing / Preventing Studio-Grade Output:**
1. **Articulated rigging, bones & IK/FK solvers:** No skeletal skinning, hinge/slider/gear-ratio mechanical constraint solver inside `engine3d` (e.g., meshing two gears by tooth ratio automatically, piston-crank kinematics).
2. **Soft shadows, SSR & volumetric effects:** No cascaded shadow maps / PCSS soft shadows, screen-space reflections, volumetric fog/god-rays, or particle fluid/smoke advection.
3. **Multi-camera editing & physical lens simulation:** No animated focal-length bokeh DOF, anamorphic lens flare, or shutter-angle 3D motion blur inside `engine3d`.
4. **PBR material authoring on timeline:** Timeline JSON cannot yet drive animated shader graphs (e.g., heat-map temperature gradient across a casing, emissive energy pulses, procedural rust/wear, glass refraction IOR).
5. **Scene graph scalability & LOD:** Large CAD assemblies lack instancing, frustum culling, and BVH acceleration for fast framing and preview.

---

## 3. Recommended Phase 9+ Implementation Roadmap (Zero Template Lock-In)

1. **P1 — 3D→2D Socket Projection & AOV Passes** (`engine3d` exports JSON per-frame socket coordinates + depth/object-ID pass) → unlocks locked engineering callouts and depth-occluded labels.
2. **P1 — Perspective 3D-Tilt Quad Shader + MSDF Text** (`gpu_compositor.py` v4) → unlocks tilted SaaS UI showcases, specular light sweeps, and razor-sharp infinite-zoom kinetic typography.
3. **P2 — Film-Grade Post-Process Stack** (`.cube` 3D LUT, ACES tone map, halation, chromatic aberration, procedural grain, lens bokeh) → unlocks cinematic documentaries & high-end product ads.
4. **P2 — Mechanical Constraint Solver & Parametric Explode** (gear ratio, crank-slider, piston, `explode_factor` + clipping plane caps) → unlocks true engineering visualizations without hand-keyframing every frame.
5. **P3 — Inline Rich-Text Spans, Auto-Layout Flow & SVG Morphing** → unlocks fluid editorial typography and complex SaaS micro-interactions directly from editable timeline JSON.
6. **P3 — Multi-Band FFT Audio Reactivity & Beat Grid** → unlocks music-reactive motion graphics and tight editorial pacing.
7. **P3 — GPU-Instanced Particles & Procedural Vector SDF Shader** → eliminates remaining Pillow rasterization misses for shapes, pills, and cards.
