# Video Studio V5 — Capability & Permission Matrix (Phase 11.1)

| Capability / Tool Group | Scope Required | Side Effects | GPU Billing Gate | Verification Status |
|---|---|---|---|---|
| `get_timeline_schema`, `get_creative_capabilities` | `studio:read` | None (read-only) | Never | Verified (staging) |
| `validate_timeline`, `validate_storyboard` | `studio:read` | None (0 DB writes) | Never | Verified (staging) |
| `get_project`, `get_scene`, `get_layer`, `compare_revisions` | `studio:read` | None (owner-private) | Never | Verified (staging) |
| `get_asset_catalog`, `register_asset`, `analyze_reference` | `studio:read` / `studio:write` | Owner-private SQLite + disk (SHA-256 dedup, SVG sanitized, 50 MB cap) | Never | Verified (staging) |
| `create_storyboard` | `studio:write` | Creates storyboard (+ optional starter project) | Never | Verified (staging) |
| `propose_scene_edit`, `propose_layer_edit`, `propose_keyframe_edit`, `propose_camera_edit`, `propose_audio_edit` | `studio:propose` | Creates short-lived immutable proposal token (no project mutation) | Never | Verified (staging) |
| `apply_scene_edit`, `rollback_project` | `studio:apply` + **separate HMAC `approval_token`** (`studio:approval_issue`) | Atomic CAS revision bump (never auto-renders) | Never | Verified (staging) |
| `render_scene_preview` (`isolated` / `in_context`) | `studio:render` + `Idempotency-Key` | Queues preview job when gate enabled | **Blocked (`503`) while `STUDIO_ALLOW_REAL_GPU=0`** | Mock + T4 batch verified |
| `get_render_result`, `get_render_progress`, `get_render_metrics`, `get_quality_report` | `studio:read` | None (read-only polling, honors `Retry-After`) | Never | Verified (staging) |
| `inspect_frame`, `inspect_frame_range`, `get_audio_preview`, `inspect_render_frames`, `get_frame_comparison` | `studio:read` | Reads existing artifacts / extracts previews | Never | Verified (staging) |
| `issue_result_link` | `studio:delivery` | Issues temporary single-artifact signed link | Never | Verified (staging) |
| `get_gpu_status`, `get_render_capabilities`, `get_worker_status`, `get_cache_status`, `estimate_render_cost` | `studio:read` | None | Never | Verified (staging) |
| `cancel_render`, `resume_render` | `studio:render` | Cancels or resumes owned render job | Never starts unapproved GPU | Verified (staging) |

## Feature Verification Status (Honest Distinction)

- **Live Colab Tesla T4 verified (Phase 11, prior commit `df13024`):** All 6 Full-HD benchmarks rendered (`nvenc=True`, `av_sync_drift_ms=0.0`, `0.19951 CU`, `0` remaining runtimes).
- **Local GPU-path (`ModernGLCompositor` + `llvmpipe` + `engine3d_v5`) verified (Phase 11.1):** Mixed-script Devanagari/Latin zero-tofu fallback, `map_geo` coastal map & animated route, `text_backdrop` scrim, 8-band FFT `spectrum_bars`/`radial_spectrum`, `wave_amp`/`arc_end`, `safe_margin_clamp`, unclipped 4-line tight-sprite text (`FAST.`), centered curved `text_path`, GPU `motion_trail`, 3D `flow_preroll` & obsidian floor material, systemic `validator.js` checks, and `visual_audit.py` actual rendered-pixel inspection.
- **Awaiting next approved live T4 re-run:** Phase 11.1 updated benchmarks A–F on Tesla T4 + NVENC.
