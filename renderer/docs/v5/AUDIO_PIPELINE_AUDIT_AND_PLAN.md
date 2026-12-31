# Video Studio V5 — Audio Pipeline Audit & Non-Billable Implementation Plan

**Audit Date:** 2026-12-20  
**Target Codebase:** `/data/spikes/studio-v5-staging` (branch `feat/video-studio-v5`, HEAD `f0b5d9e`)  
**Scope:** Audit only — **no code changes made, no Phase 10 work started, no billable GPU jobs launched.**  
**Inspected Files:**
- `renderer_v5/audio_mix.py` (`16,313 B`)
- `renderer_v5/phase9_fx.py` (`32,201 B`)
- `src/v5/schema.js` (`AudioTrack`, `audio_reactive`, `time_remap`, `playback_rate`, `markers`)
- `renderer_v5/v5_colab_runner.py` & `src/v5/colab_bridge.js`
- `benchmarks/phase9_showcases.mjs` (`showcase_a`, `showcase_b`, `showcase_c`)

---

## 1. Executive Summary

Video Studio V5 already ships a **working multi-track FFmpeg audio mixer** (`audio_mix.py`) capable of 48 kHz stereo mixing, `edge_tts` narration synthesis (English, Hindi, Marathi) with word-level timestamps, piecewise-linear volume keyframes, `sidechaincompress` ducking, EBU R128 loudness normalization, objective QC (`volumedetect`/`silencedetect`), and NumPy FFT audio-reactive envelope extraction (`phase9_fx.py`).

However, **six concrete gaps** prevent studio-grade automated audio-visual production — most importantly: **(1) TTS synthesis calls a host-only path (`/data/spikes/studio/tts.py`) that does not exist inside Colab bundles**, **(2) `crossfade_frames` is declared in schema but not implemented in FFmpeg**, **(3) no audio-only `-c:v copy` remux fast-path**, **(4) limited SFX palette & missing stereo panning**, **(5) ducking uses fixed attack/release without lookahead**, and **(6) beat sync lacks BPM/bar-grid quantization & pre-duck music stem analysis**. Additionally, the current Phase 9 showcase timelines (A, B, C) do not attach any `audio_tracks`.

---

## 2. Capability Matrix (Current State)

| Capability | Schema Field(s) | Implementation Status | Evidence / Exact Location |
|---|---|---|---|
| Multi-track mixing (`voiceover`, `music`, `sfx`) | `audio_tracks[]` | **IMPLEMENTED** | `audio_mix.py:228` (`mix_audio_tracks`), 48 kHz stereo `pcm_s16le` |
| Safe asset resolution (path-traversal guard) | `asset_src` | **IMPLEMENTED** | `audio_mix.py:92-101` (`_resolve_safe_asset`), raises explicit error on missing file |
| Deterministic synth cues | `synth:voice`, `synth:pad`, `synth:chime`, `synth:click` | **IMPLEMENTED (BASIC)** | `audio_mix.py:84-89` (`SYNTH_SPECS`) — 4 basic sine waves only |
| TTS narration (`en`, `hi`, `mr`) + word timing | `tts_text`, `voice_id`, `word_timestamps` | **HOST-ONLY (BROKEN ON COLAB)** | `audio_mix.py:40-47, 51-82` calls `/data/video-studio/.venv/bin/python /data/spikes/studio/tts.py` |
| Frame-accurate trim, loop, delay, fade-in/out | `in_frame`, `out_frame`, `loop`, `start_frame`, `fade_in_frames`, `fade_out_frames` | **IMPLEMENTED** | `audio_mix.py` (`adelay`, `afade`, stem trim/loop) |
| Volume automation (keyframes) | `volume`, `volume_keyframes` | **IMPLEMENTED** | `audio_mix.py:104-130` (`_build_volume_expr` piecewise-linear `volume='...':eval=frame`) |
| Automatic music ducking under narration | `duck_under[]`, `duck_db` | **IMPLEMENTED (BASIC)** | `audio_mix.py:272-309` (`sidechaincompress` w/ fixed `attack=20ms`, `release=260ms`, `makeup=1`) |
| Loudness normalization (EBU R128) | `normalize_lufs` | **IMPLEMENTED** | `audio_mix.py:255-256` (`loudnorm`, clamped `-35..-8 LUFS`, reads track 0 only) |
| Objective audio QC | — | **IMPLEMENTED** | `audio_mix.py:220-225` (`mean_volume_db`, `max_volume_db`, `clipping_detected >= -0.05 dB`, `silent_duration_s`) |
| Audio-reactive visual modulation | `audio_reactive` (`rms`/`bass`/`mid`/`high`/`beat_pulse`/`beat_frames`) | **IMPLEMENTED** | `phase9_fx.py` NumPy `rfft` envelope extractor |
| Crossfades between clips/tracks | `crossfade_frames` | **SCHEMA ONLY (NOT IMPLEMENTED)** | `schema.js:494` declares `crossfade_frames`; docstring mentions metadata; no FFmpeg `acrossfade` |
| Stereo panning / spatial SFX | — | **NOT IMPLEMENTED** | No `pan` or spatial width fields in `AudioTrack` or `audio_mix.py` |
| Rich procedural SFX (whoosh, riser, impact, typing) | — | **NOT IMPLEMENTED** | Only 4 sine specs (`voice`, `pad`, `chime`, `click`) |
| Lookahead / keyframeable ducking | — | **NOT IMPLEMENTED** | Fixed `attack=20ms`, `release=260ms`; no pre-duck ramp or silence floor smoothing |
| BPM estimation, bar grid, pre-duck beat detection | `beat_frames` | **PARTIAL** | Beat flux runs on final mixed WAV (affected by VO ducking); no BPM/tempo/bar grid |
| Audio time-stretching (`playback_rate` / `time_remap`) | `playback_rate`, `time_remap` | **NOT IMPLEMENTED** | `schema.js:463-465` applies to visuals only; no FFmpeg `atempo` / pitch-preserving stretch |
| Audio-only remux fast-path (`-c:v copy`) | — | **NOT IMPLEMENTED** | Changing audio still triggers full pipeline unless cache-hit logic explicitly short-circuits |
| Auto-caption generation from TTS word timestamps | `word_timestamps`, `sentence_timestamps` | **PARTIAL** | Emitted by `_synthesize_tts()`, not auto-converted into editable kinetic caption layers |
| Showcase A/B/C attached audio tracks | `audio_tracks[]` | **EMPTY** | All 3 Phase 9 showcase timelines currently carry zero audio tracks |

---

## 3. Detailed Gap Analysis

### Gap 1 — Host-Only TTS Execution Breaks Colab Audio Rendering (High Severity)
- `_synthesize_tts()` (`audio_mix.py:40-41, 63-69`) invokes `/data/video-studio/.venv/bin/python /data/spikes/studio/tts.py` with cache at `/data/spikes/studio-v5-staging/staging_data/tts_cache`.
- When a timeline containing `tts_text` is dispatched to Colab, that path does not exist, causing `TTS_SYNTH_FAILED` or missing narration.
- **Note:** `normalize_lufs` is also read solely from `audio_tracks[0]` (`audio_mix.py:255`), rather than a master bus field.

### Gap 2 — `crossfade_frames` Declared in Schema but Ignored by Mixer (High Severity)
- `src/v5/schema.js:494` exposes `crossfade_frames` (`0..600`).
- `audio_mix.py` documents "crossfade metadata" in line 6, but never builds FFmpeg `acrossfade` filter chains between overlapping tracks or sequential clips on a bus.

### Gap 3 — SFX Library & Spatial Positioning Gaps (Medium Severity)
- `SYNTH_SPECS` only provides 4 narrow sine-based cues (`synth:voice`, `synth:pad`, `synth:chime`, `synth:click`).
- Modern SaaS explainers, documentaries, and 3D mechanical cutaways need **whooshes** (filtered noise sweeps), **risers**, **sub-impacts**, **mechanical ticks/whirs**, **typing clicks**, and **stereo panning** (`pan` `-1.0..+1.0`) matching visual X-position (e.g., cursor drag moving left→right or impeller rotation sound).

### Gap 4 — Fixed Sidechain Ducking Envelope (Medium Severity)
- Current ducking (`audio_mix.py:296-300`):
  `sidechaincompress=threshold={threshold}:ratio={ratio}:attack=20:release=260:makeup=1`
- Problems in real narration:
  - `attack=20ms` starts ducking *after* the first syllable already hits (slight pumping).
  - `release=260ms` causes music to swell noticeably during brief inter-word pauses.
  - No `duck_attack_ms`, `duck_release_ms`, `duck_hold_ms`, or lookahead delay compensation on the main bus.
  - No smooth fallback when VO has micro-silences (< 500 ms).

### Gap 5 — Beat Synchronization & Tempo Awareness (Medium Severity)
- `beat_frames` is extracted post-mix, so voiceover energy and ducking dips distort music beat detection.
- Missing: music-stem-only pre-mix analysis, BPM & confidence estimator, downbeat/bar grid markers (`markers[]` with `kind: "beat" | "bar"`), and optional snap-to-beat helper for timeline editing (never forced — purely declarative and editable).

### Gap 6 — Audio-Visual Timing & Incremental Audio Fast-Path (Medium–High Severity)
- `playback_rate` and `time_remap` do not stretch/reverse paired audio stems (`atempo` chaining for `0.5..2.0` per stage, `areverse` where requested).
- No opt-in helper to fit/reflow a scene's `duration_frames` to synthesized TTS duration + breathing padding.
- No **audio-only incremental remux** (`ffmpeg -i cached_video.mp4 -i new_mix.wav -c:v copy -c:a aac -shortest out.mp4`) when visual frame hashes are unchanged — currently an audio edit risks unnecessary recompositing work.
- No automatic promotion of `word_timestamps` into editable caption layers (highlight-on-word SaaS/documentary subtitles) or `sentence_timestamps` into timeline markers.
- `loudnorm` runs in single-pass mode (dynamic level drift on short 5–15 s clips) rather than two-pass `print_format=json` measurement + linear gain pass.

---

## 4. Non-Billable Implementation Plan (InstaBox CPU + Local Tests Only)

> **Zero GPU credits required:** All items below can be implemented and verified 100% locally on InstaBox CPU with FFmpeg, FFprobe, and synthetic WAV fixtures before any future Colab run.

### Workstream A — Colab-Safe Pre-Synthesized TTS & Bus Master Normalization
1. Add a host-side preflight step in `src/v5/colab_bridge.js` / `packager.py` that detects `tts_text` tracks, calls `_synthesize_tts()` **on InstaBox** (using the existing SHA-256 `tts_cache`), attaches the generated `.mp3` + `word_timestamps` + `sentence_timestamps` as immutable bundled assets in the job tar, and rewrites the Colab-bound copy's `asset_src` (leaving the original editable project JSON untouched).
2. Add optional `master_audio` object at timeline root (`normalize_lufs`, `true_peak_db`, `sample_rate`, `channels`) while preserving `audio_tracks[0].normalize_lufs` backward compatibility.
3. Upgrade `loudnorm` to **two-pass linear mode** (`measured_I`, `measured_TP`, `measured_LRA`, `measured_thresh`, `offset`) so short 5–15 s SaaS clips hit exact LUFS without pumping.
4. **Verification:** Unit test packing a `tts_text` track (English, Hindi, Marathi cached stubs) and confirming `mix_audio_tracks()` runs inside a sandbox with **no** `/data/spikes/studio/tts.py` path present.

### Workstream B — Real `acrossfade`, Stereo Panning & Procedural SFX Synth Pack
1. Implement FFmpeg `acrossfade=d=<sec>:c1=tri:c2=tri` for sequential/overlapping tracks sharing a `bus_id` or explicit `crossfade_from` / `crossfade_frames`.
2. Add additive schema fields to `AudioTrack` (`pan: -1..1`, `pan_keyframes`, `highpass_hz`, `lowpass_hz`, `pitch_semitones`, `bus_id`), all optional with safe defaults (`0`, `undefined`).
3. Expand `SYNTH_SPECS` with deterministic FFmpeg-only procedural SFX cues (zero copyrighted samples, zero external downloads):
   - `synth:whoosh_up`, `synth:whoosh_down` (bandpass-swept `anoisesrc`)
   - `synth:riser` (exponential pitch + amplitude sweep)
   - `synth:impact` (low sine drop + filtered transient burst)
   - `synth:type_tick` (soft mechanical keystroke click)
   - `synth:mech_hum` (subtle modulated low-mid turbine/pump hum for 3D mechanical cutaways)
4. **Verification:** Render each SFX cue + panned stereo sweep + 15-frame crossfade locally; assert channel balance (`L/R` RMS ratio), continuity across crossfade midpoint (no zero-sample drop), and `-0.05 dB` clipping guard.

### Workstream C — Lookahead Smooth Ducking & Pre-Duck Beat Analysis
1. Add optional `duck_attack_ms` (default `35`), `duck_release_ms` (default `420`), `duck_lookahead_ms` (default `80`) to `AudioTrack`.
2. Implement lookahead ducking in FFmpeg by delaying the ducked music stem by `lookahead_ms` relative to the sidechain key envelope (then trimming `lookahead_ms` off the final mix so A/V frame sync stays exact to the millisecond).
3. Add optional **voice-gate hysteresis** / attack-release smoothing to prevent music pumping inside `< 400 ms` pauses between spoken words.
4. Compute `beat_frames`, `estimated_bpm`, `bpm_confidence`, and `bar_frames` on the **pre-ducked music stems** (separate from VO), persisting them into `audio_qc.json` and optionally emitting non-destructive `beat`/`bar` timeline markers.
5. **Verification:** Synthetic VO-burst + steady sine music test proving: (a) music dips **before** VO syllable onset (`lookahead`), (b) stays ducked across a 250 ms inter-word gap, (c) `estimated_bpm` hits a synthetic 120 BPM click track within `±1 BPM`.

### Workstream D — Audio-Visual Timing Sync, Auto-Captions & Audio-Only Fast-Path
1. Add chained `atempo` helper (`0.5..2.0` per stage) for `playback_rate` and `areverse` for `reverse: true` on non-SFX tracks (preserving pitch).
2. Add opt-in timeline helper (`fit_scene_to_tts`) returning a **non-destructive edit proposal** (through the existing V5 propose/approve flow!) to adjust `duration_frames` + transition handles when TTS narration exceeds scene length.
3. Add opt-in helper (`generate_caption_layers_from_timestamps`) returning editable word-highlighted caption layer proposals aligned to `word_timestamps` (supporting Devanagari Hindi/Marathi shaping).
4. Implement **audio-only incremental remux fast-path** in the render pipeline: when the render dependency graph shows only `audio_tracks` changed (identical visual cache key + matching `total_frames`/`fps`), skip frame rendering and run `ffmpeg -i <cached_video> -i <new_mix.wav> -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 192k -shortest <out.mp4>`.
5. **Verification:** Mock incremental test proving changing only music volume or SFX timing reuses 100% of video frames (`0` video frames rendered, `audio_only_remux: true`, byte-identical visual stream MD5).

### Workstream E — Optional Showcase Audio Blueprints (Ready for Future Approval)
Prepare audio-enabled **variants** (preserving existing silent `showcase_a/b/c_timeline.json`):
- **Showcase A (SaaS Outreach, 12 s):** EN narration (`en-US-AndrewNeural`), soft corporate pad (`duck_db: -12`, lookahead `80 ms`), `synth:type_tick` on typing, `synth:whoosh_up` on shared-object fly-in, `synth:chime` on KPI pills.
- **Showcase B (3D Centrifugal Pump, 12 s):** Technical EN narration, subtle `synth:mech_hum` pitch-tied to impeller RPM, `synth:whoosh_down` on cutaway sweep, `synth:click` on callout lock-ins.
- **Showcase C (Multilingual Documentary, 8 s):** HI/MR narration (`hi-IN-SwaraNeural` / `mr-IN-AarohiNeural`), atmospheric ambient pad (`duck_db: -14`), subtle route pulse ticks, word-highlighted Devanagari captions synced to `word_timestamps`.

---

## 5. Recommended Execution Order & Effort

| Phase | Workstream | Non-Billable? | Est. Effort | Gate |
|---|---|---|---|---|
| **A1** | Workstream A (Colab-safe TTS pre-synthesis + 2-pass `loudnorm`) | Yes | ~1 session | Unit tests + sandbox check |
| **A2** | Workstream B (`acrossfade`, stereo pan, procedural SFX pack) | Yes | ~1 session | Local FFmpeg waveform/QC tests |
| **A3** | Workstream C (Lookahead ducking + pre-duck BPM/beat analysis) | Yes | ~0.5 session | Synthetic 120 BPM & gap tests |
| **A4** | Workstream D (`atempo`, edit-proposal helpers, `-c:v copy` remux) | Yes | ~1 session | Incremental video MD5 reuse test |
| **A5** | Workstream E (Audio-enabled showcase variants, dry-run only) | Yes | ~0.5 session | Separate approval before any live T4 run |

*No audio implementation changes, Phase 10 work, or additional billable renders have been executed as part of this audit.*
