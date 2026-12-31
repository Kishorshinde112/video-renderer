# Video Studio V5 — Phase 10 Motion Design & Audio Pipeline Guide

**Version:** `5.3.0-staging` (Timeline `schema_version: "5.0.0"` preserved — 100% additive)  
**Target Codebase:** `/data/spikes/studio-v5-staging` (`feat/video-studio-v5`)  
**Status:** Non-billable implementation verified on InstaBox CPU + FFmpeg (no Phase 10 live Colab GPU run started yet).

---

## 1. Audio Engine Parameters (`master_audio` & `audio_tracks[]`)

### Root `master_audio` (optional)
```json
"master_audio": {
  "normalize_lufs": -16,
  "true_peak_db": -1.5,
  "lra": 11,
  "two_pass_loudnorm": true,
  "sample_rate": 48000
}
```
Uses two-pass linear EBU R128 `loudnorm` (falls back gracefully to single-pass on pure silence, recorded in `audio_qc.loudnorm_mode`).

### Per-Track `audio_tracks[]` Fields
| Field | Type / Range | Effect |
|---|---|---|
| `track_id` | `safeId` | Stable opaque identifier |
| `kind` | `voiceover` \| `music` \| `sfx` | Track role (music stems run pre-duck BPM analysis) |
| `asset_src` | filename or `synth:*` | Safe library file OR procedural cue |
| `tts_text`, `voice_id`, `tts_rate` | string, e.g. `en-US-AndrewNeural`, `+6%` | Host-side pre-synthesized portable MP3 + word timestamps |
| `start_frame`, `end_frame`, `in_frame`, `out_frame` | int frames | Frame-accurate placement & trim |
| `volume`, `volume_keyframes` | `0..2`, piecewise-linear | Constant or frame-evaluated volume envelope |
| `fade_in_frames`, `fade_out_frames` | int frames | Smooth FFmpeg `afade` |
| `crossfade_frames`, `crossfade_from`, `bus_id` | int frames, `safeId` | Real FFmpeg `acrossfade=d=...:c1=tri:c2=tri` |
| `pan`, `pan_keyframes` | `-1..1` (L to R) | Equal-power stereo panning (static or animated) |
| `highpass_hz`, `lowpass_hz` | Hz | EQ filtering |
| `pitch_semitones` | `-12..12` | Pitch shift preserving duration |
| `playback_rate` | `0.25..4` | Pitch-preserving chained `atempo` |
| `reverse` | boolean | Audio reversal (`areverse`) |
| `duck_under[]`, `duck_db` | `safeId[]`, `-40..0` | Sidechain ducking under VO tracks |
| `duck_attack_ms`, `duck_release_ms`, `duck_lookahead_ms` | `35` / `420` / `80` defaults | Lookahead smooth ducking (music delayed for lookahead, then trimmed back for exact sync) |
| `sync_to_beats` | boolean | Flags track for pre-duck BPM/bar-grid reporting |

### Built-In Deterministic Procedural Audio Cues (`asset_src`)
- Existing: `synth:voice`, `synth:pad`, `synth:chime`, `synth:click`
- **New in Phase 10:** `synth:type_tick`, `synth:pop`, `synth:ui_select`, `synth:riser`, `synth:impact`, `synth:mech_hum`, `synth:whoosh_up`, `synth:whoosh_down`, `synth:send_swoosh`, `synth:ambient_bed` (warm 120 BPM chord/pulse bed).

### Audio-Only Stream-Copy Remux Fast-Path
When only `audio_tracks` / `master_audio` change (and no layer uses `audio_reactive.enabled`):
- `computeVisualTimelineKey()` matches the verified cached video `.mp4`.
- `remuxAudioOnlyFastPath()` mixes the updated WAV and runs `ffmpeg -c:v copy -c:a aac -b:a 192k -movflags +faststart -shortest`.
- Returns `audio_only_remux: true`, `frames_rendered: 0`, and `video_stream_md5_preserved: true`.

---

## 2. Advanced Motion Design Parameters

| Capability | Schema Field(s) | Status |
|---|---|---|
| Parent-child hierarchy | `layer.parent_id` | Implemented & tested |
| Cross-scene persistent layers | `timeline.persistent_layers[]` | Implemented & tested (Phase 10) |
| Shared-element arc transitions | `transition_in.type: "shared_object"`, `shared_object_ids[]`, `arc_px` | Implemented & tested (Phase 10) |
| Custom Bezier motion paths | `layer.motion_path` (`mode: "bezier"`, `points[]`, `follow_tangent`) | Implemented & tested |
| Velocity-continuous spring physics | `easing: { type: "spring", stiffness, damping, mass, initial_velocity }` | Implemented & tested (Phase 10) |
| Per-word / per-char typography | `text_style.animation_mode`: `word_rise`, `word_pop`, `char_rise`, `char_fade`, `typewriter`, `word`, `character`, `typing`, `kinetic`, `counter` | Implemented & tested (Phase 10; Devanagari kept ligature-safe) |
| Track mattes (4 modes) | `layer.mask_layer_id` + `layer.matte_mode`: `alpha`, `alpha_inverted`, `luma`, `luma_inverted` | Implemented & tested (Phase 10, CPU & GPU) |
| Depth parallax & camera | `camera.parallax_strength`, `camera.keyframes.pos`, `camera.handheld_shake`, `layer.z_depth` | Implemented & tested (Phase 10) |
| Directional motion blur | `layer.motion_blur` (`shutter_angle`, `samples`, `mode: "directional"`) | Implemented & tested |
| Auto-fit responsive text | `text_style.auto_fit` (`enabled`, `min_font_size`, `max_font_size`, `max_lines`, `padding_x`, `padding_y`) | Implemented & tested (Phase 10) |
| Collision & mobile safe zones | `runLayoutAndContrastAudit()` (`9.5%` top / `12%` bottom portrait safe zone, keyframe sampling, `CROSS_SCENE_TEXT_OVERLAP`) | Implemented & tested (Phase 10) |
| Procedural UI + animated cursor | 16 `ui_*` types, `ui_props.strikethrough_text`, `highlight_solid`, `cta_button`, `cursor_fx.drag_ghost_after_selection` / `drag_ghost_start_frame` / `drag_ghost_end_frame` | Implemented & tested (Phase 10) |
| Lighting & film post-processing | `scene.lighting`, `scene.post_grade` (LUT presets, `.cube`, ACES, Lift/Gamma/Gain, halation, CA, grain, vignette) | Implemented & tested |

---

## 3. MCP / REST AI Editing Examples (Non-Destructive JSON Patch)

### Example A — Adjust one layer's headline timing without rewriting the project
```json
POST /v1/projects/:id/scene-edits:propose
{
  "scene_id": "sa10_master",
  "expected_revision": "rev_abc123",
  "patch": [
    { "op": "replace", "path": "/layers/3/keyframes/opacity/keyframes/0/frame", "value": 4 }
  ]
}
```

### Example B — Change music ducking & SFX pan (triggers audio-only `-c:v copy` remux)
Edit `audio_tracks` (`mus_bed.duck_db: -14`, `sfx_whoosh.pan_keyframes`). Because `computeVisualTimelineKey()` excludes `audio_tracks`, zero video frames are rerendered.

### Example C — Propose TTS-fit duration or auto-captions
Use host helpers in `src/v5/audio_helpers.js`:
- `buildFitSceneToTtsProposal(scene, voTrack, { paddingFrames: 12 })`
- `buildCaptionsFromWordTimestampsProposal(scene, voTrack, { wordsPerChunk: 4 })`

---

## 4. Non-Billable Verification Workflow
1. `node --test tests/v5/*.test.mjs` — all V5 unit, acceptance, audio, motion, and remux tests.
2. `cd /data/video-studio/colab_render && .venv/bin/pytest -q` — all Colab packager/worker tests.
3. Local CPU draft render + Full-HD contact sheet inspection of redesigned Showcase A (`benchmarks/phase10_showcase_a.mjs`).
4. Live Colab T4 render requires separate explicit approval (`STUDIO_ALLOW_REAL_GPU=0` by default).


---

## Phase 10.1 — Continuity, Atomic Handoff & Frame-by-Frame Validation (`5.3.1-staging`)

- **Screen-Space Phrase Anchors:** `motion_path.source_anchor` & `target_anchor` (`{ layer_id, phrase, frame? }`) project the target UI card's exact phrase rectangle through its 3D transform (`<1 px` accuracy) and interpolate width/height/`font_size` (`match_typography: true`, `exact_box: true`).
- **Atomic Phrase Handoff:** `ui_props.hide_phrase_until_frame` reserves exact layout space (optional `slot_outline: true`) without drawing duplicate text until the flying pill cuts off; `highlight_sweep_frames <= 1` renders full highlight instantaneously on the landing frame (zero blink).
- **Staggered Line Reveals:** `ui_props.line_reveals: [{ line_index, start_frame, fade_frames, slide_y_px }]`.
- **Frame-by-Frame Audits (`validator.js`):** Checks every frame for `BLANK_TRANSITION_GAP` (on 2D scenes), `FRAME_COLLISION` (active animated text/pill pairs), and `DUPLICATE_HANDOFF_OVERLAP`.
- **External `packager.py` Version Control:** See `docs/v5/PACKAGER_VERSION_CONTROL_AND_ROLLBACK.md` (`baseline/pre-phase10` @ `aca463e` → `v5-phase10-portable-tts` @ `27549ea`).
