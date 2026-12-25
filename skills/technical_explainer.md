# Skill Pack: Technical Explainer & True-3D Cutaways

Use this skill for mechanical systems, pump/valve assemblies, ultrasonic test diagrams, process flows, and engineering callouts.

## Visual & 3D Rules
1. **Never fake 3D with 2D:** If a shot asks for a 3D cutaway, rotating assembly, or spatial camera move, use `renderer: "3d_moderngl"` with `object_3d` layers. Remember `render_still_v5` refuses 3D scenes — validate with `validate_timeline`, then run a single-scene T4 preview (`scene_ids: [scene_id]`) and call `inspect_frame` at start, mid, and end frames to verify camera motion.
2. **Callout & leader-line discipline:**
   - Keep every label box inside safe margins with clear contrast backdrop.
   - Offset callouts radially away from the mechanical subject so leader lines never cross each other or cover moving parts.
   - Verify exact engineering terms verbatim from the brief.
3. **Paced step-by-step comprehension:**
   - One concept per beat; hold key measurements and states on screen long enough to read (minimum ~2.0–2.5s for short callouts, ~3.5s+ for technical equations/specs).
   - Use crisp easing (`ease_out` for arrivals, `ease_in_out` for camera moves) — avoid distracting bounce on serious engineering diagrams.
4. **Targeted inspection checklist:** Check start/mid/end frames for:
   - Text overflow or clipping
   - Overlapping concurrent labels (`TEXT_OVERLAP` / `PATH_LABEL_COLLISION`)
   - Camera framing cutting off part of the 3D subject
   - Readable leader lines at both 1080p and mobile-scaled preview.
