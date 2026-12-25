# Skill Pack: Premium SaaS Motion Graphics & UI Choreography

Use this skill for product launches, software walkthroughs, kinetic typography, dashboard demos, and vertical social reels.

## Craft Standards
1. **Hierarchy & rhythm:** Establish the problem quickly (0–2s), spotlight the hero UI/phrase (2–6s), animate the payoff with clean visual continuity, and end on a legible CTA inside mobile safe zones (`>= 96px` margin on `9:16`).
2. **Typography & readability:**
   - Minimum `font_size >= 28px` on `1080x1920` portrait (`>= 36px` bold headings).
   - Top-level `layer.color` for text; subtle dark scrim or `text_backdrop` for high WCAG contrast (`>= 4.5:1` body, `>= 3.0:1` display).
   - Use purposeful kinetic modes (`line_mask_reveal`, `word_rise`, `counter`, `tracking_expand`) with restrained stagger (`2–3` frames).
3. **UI choreography:** Use V5 procedural `ui_*` primitives (`ui_email_composer`, `ui_browser_window`, `ui_dashboard`, `ui_chart`, `ui_notification`, `ui_button`) rather than flat static rectangles. Keep cursor paths smooth and land precisely on target coordinates.
4. **Motion & continuity:** Preserve recurring `object_id` across scenes for shared-element transitions; verify start, mid-flight, and landing frames via `render_still_v5` (or `inspect_frame_range`) so there are zero blank transition frames, duplicate text landings, or mid-flight collisions.
5. **Sound design:** Music beds (`bed:*`) `<= 0.10` under VO; light `synth:tick` / `synth:whoosh` / `synth:send_swoosh` aligned to exact UI clicks and scene cuts.
