# Video Studio V5 — Phase 9 Creative Features & MCP Integration Guide

All Phase 9 features are **100% declarative, optional, and backward-compatible** with `schema_version: "5.0.0"` (`renderer_version: "4.1.0"`, GPU compositor `v4`, OpenAPI `5.2.0-staging`). No templates or fixed scene durations are imposed.

## 1. Perspective 3D-Tilt & Specular Glass Light Sweep (GPU v4)
```json
{
  "layer_id": "hero_browser",
  "type": "ui_browser_window",
  "start_frame": 0, "end_frame": 120,
  "transform": { "x": 96, "y": 420, "rotation_x": 8, "rotation_y": -14, "perspective_px": 1400 },
  "sheen": { "enabled": true, "position": 0.2, "width": 0.18, "intensity": 0.55, "angle_deg": 24, "color": "#FFFFFF" },
  "keyframes": {
    "transform.rotation_y": { "keyframes": [{ "frame": 0, "value": -18, "easing": { "type": "spring" } }, { "frame": 45, "value": -6 }] },
    "sheen.position": { "keyframes": [{ "frame": 15, "value": -0.2 }, { "frame": 75, "value": 1.2 }] }
  }
}
```

## 2. Film-Grade Post-Process Stack (Single Fused GLSL Pass)
Supports `lut_preset`: `"none" | "cinematic_teal_orange" | "kodak_2383" | "noir_clean" | "warm_doc" | "custom_cube"` (with `lut_cube_asset` pointing to a library `.cube` file), ACES Filmic tonemap, Lift/Gamma/Gain, warm optical halation, radial chromatic aberration, and deterministic procedural film grain.
```json
"post_grade": {
  "enabled": true,
  "lut_preset": "kodak_2383",
  "lut_strength": 0.72,
  "aces_tonemap": true,
  "lift": [0.0, 0.005, 0.015],
  "gamma": [1.0, 1.0, 1.0],
  "gain": [1.04, 1.01, 0.96],
  "halation": 0.18,
  "chromatic_aberration": 1.2,
  "film_grain": 0.03,
  "bloom": 0.22,
  "vignette": 0.28
}
```

## 3. Inline Rich-Text Spans (English, Hindi & Marathi)
Uses HarfBuzz/raqm advance metrics so animated pill highlights never collide with adjacent words. Keyframeable via `rich_span.<idx>.highlight_progress`, `underline_progress`, and `strike_progress`.
```json
{
  "layer_id": "headline_rich",
  "type": "rich_text",
  "start_frame": 0, "end_frame": 120,
  "transform": { "x": 88, "y": 260 }, "width": 904,
  "rich_spans": [
    { "text": "Reliable fleets offering ", "color": "#F4F8FC" },
    { "text": "24/7 airport pickups", "color": "#06121F", "highlight_color": "#5EF0D2", "highlight_padding": 10, "highlight_radius": 8, "highlight_progress": 0 },
    { "text": " across three hubs.", "color": "#F4F8FC" }
  ],
  "keyframes": {
    "rich_span.1.highlight_progress": { "keyframes": [{ "frame": 12, "value": 0 }, { "frame": 30, "value": 1, "easing": { "type": "ease_out" } }] }
  }
}
```

## 4. Cursor Choreography (`click_ripple`, `selection_box`, `drag_ghost`)
```json
{
  "layer_id": "demo_cursor", "type": "ui_cursor",
  "start_frame": 10, "end_frame": 120,
  "cursor_fx": {
    "click_frames": [28, 72],
    "ripple_color": "#5EF0D2", "ripple_radius": 68,
    "selection_box": [180, 610, 420, 48], "selection_progress": 0,
    "drag_ghost_text": "24/7 airport pickups"
  },
  "keyframes": { "cursor_fx.selection_progress": { "keyframes": [{ "frame": 28, "value": 0 }, { "frame": 48, "value": 1 }] } }
}
```

## 5. 2.5D Parallax Camera, Handheld Shake & Auto-Layout Stacks
- `camera.parallax_strength` (0..2) shifts foreground/midground/background layers proportionally to `transform.z`.
- `camera.handheld_shake: { enabled: true, amplitude_px: 5, frequency_hz: 1.6, seed: 7 }` adds deterministic organic drift.
- `layout_stack: { direction: "vertical" | "horizontal", gap: 24, padding: 16, auto_height: true, child_ids: ["kpi_1", "kpi_2"] }` reflows sibling layers automatically.

## 6. Animated Vector / Maritime Map Route & Paper Texture
```json
{
  "layer_id": "shipping_route", "type": "vector_path",
  "svg_path": "M 140 1200 Q 480 860 900 540",
  "stroke": "#5EF0D2", "stroke_width": 6,
  "route_style": { "dash_length": 24, "dash_gap": 14, "dash_offset": 0, "arrow_head": true, "marker_progress": 0, "marker_kind": "vessel", "glow_width": 18 },
  "keyframes": {
    "route_style.dash_offset": { "keyframes": [{ "frame": 0, "value": 0 }, { "frame": 180, "value": 360 }] },
    "route_style.marker_progress": { "keyframes": [{ "frame": 0, "value": 0 }, { "frame": 180, "value": 1 }] }
  }
}
```
Archival documentary texture: `"paper_texture": { "enabled": true, "intensity": 0.22, "warm_tint": "#E8DEC8" }`.

## 7. Multi-Band FFT Audio Reactivity & Beat Grid
Audio analysis computes normalized per-frame `rms`, `bass` (20–250 Hz), `mid` (250 Hz–4 kHz), `high` (4–16 kHz), `beat_pulse`, and `beat_frames[]`.
```json
"audio_reactive": { "enabled": true, "band": "bass", "property": "glow", "gain": 1.3, "smoothing": 0.25 }
```
Also supports `"property": "sheen"`.

## 8. True 3D (`engine3d_v5`): Explode View, Mechanical Constraints & Live Socket Projection
- **Explode view:** `"explode_factor": 0`, `"explode_keyframes": { "keyframes": [{ "frame": 0, "value": 0 }, { "frame": 90, "value": 1 }] }`, `"exploded_offset": [0, 1.4, 0]`.
- **Gear ratio solver:** `"mechanical_constraint": { "type": "gear_ratio", "driver_id": "gear_a", "driver_teeth": 24, "driven_teeth": 12, "axis": [0, 0, 1] }` (`driven = -driver * (24/12)`).
- **Crank-slider solver:** `"mechanical_constraint": { "type": "crank_slider", "driver_id": "crank", "crank_radius": 0.4, "rod_length": 1.2, "role": "piston", "slide_axis": [1, 0, 0] }`.
- **Live 3D→2D socket callouts:** Declare `"anchors": { "impeller_tip": [0.4, 0.2, 0.0] }` on `object_3d` and reference via `"anchor_3d": { "anchor_name": "impeller_tip", "offset_x": 140, "offset_y": -80, "hide_when_occluded": true, "draw_leader": true, "leader_color": "#5EF0D2" }` on a 2D callout layer.

## 9. Automatic Layout & WCAG 2.1 Contrast Validator
`POST /v1/timelines:validate` returns `layout_audit: { passed, warning_count, warnings }` flagging `LAYOUT_CLIPPING`, `SAFE_MARGIN`, `TEXT_OVERFLOW`, `LOW_CONTRAST` (WCAG `<4.5:1` / `<3.0:1`), and `TEXT_OVERLAP`. Set `"strict_layout_qc": true` on a scene to fail validation on any warning.

## 10. Honest Feature Status Matrix
| Feature | Status |
|---|---|
| GPU v4 3D-tilt & specular sheen | Implemented & locally tested (CPU GL v4; live T4 pending approval) |
| Film post stack (LUT presets, `.cube` parser, ACES, LGG, halation, CA, grain) | Implemented & locally tested |
| Inline rich-text spans (EN/HI/MR), cursor FX, auto-layout, route/vessel, paper texture | Implemented & locally tested |
| Multi-band FFT audio reactivity & beat detection | Implemented & locally tested |
| Isolated `engine3d_v5` `explode_factor`, `gear_ratio`, `crank_slider`, cutaway hatch tint, 3D→2D sockets | Implemented & locally tested |
| Layout & WCAG 2.1 contrast validator | Implemented & locally tested |
| Sub-frame temporal 2D motion blur accumulation | Schema present; analytical directional shutter blur active (sub-frame accumulation not yet implemented) |
| Optical flow slow-motion & bone/IK skeletal rigging | Unsupported (out of Phase 9 scope) |
