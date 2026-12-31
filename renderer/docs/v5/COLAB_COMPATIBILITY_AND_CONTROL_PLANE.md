# Video Studio V5 — Colab Compatibility, Control Plane & GPU Benchmark Protocol

## 1. Existing Verified Colab T4 GPU Compatibility
V5 preserves and bridges to the verified Colab orchestration stack in `/data/video-studio/colab_render/` without altering `/data/video-studio/v4/`:
- **Verified live T4 smoke render (`v4-20261218-125752-861435`):**
  - GPU: `Tesla T4`
  - EGL Renderer: `NVIDIA Corporation | Tesla T4/PCIe/SSE2 | 3.3.0 NVIDIA 580.82.07`
  - `hardware_accelerated: true` (version-matched NVIDIA EGL `580.82.07` userspace libs staged automatically)
  - Output: `125 / 125` frames (`1280x720`, `25/1` FPS, `5.0s`, `h264`/`aac`/`mov_text`), `2,207,961` B
  - Render time: `15.567s` (`8.03 FPS`), total wall-clock: `46.412s`
  - Decode check: `FFMPEG_DECODE_RC: 0`
  - Runtime deleted and ephemeral credentials wiped after run.
- **Verified Phase 3.2 communication layer (`b6b259c2be`):**
  - Canonical Jupyter WebSocket messaging (`header["msg_type"]`, `session_id`, `kernel_info_request`, single keepalive) + REST `worker_status.json` fallback verified across 5 CPU probes (`113.078s`, `PASSED`).

## 2. V5 Bridge (`src/v5/colab_bridge.js`)
- `checkColabAvailability()` reports whether `STUDIO_ALLOW_REAL_GPU=1` and the Colab launcher exist.
- `buildColabScene3DShot(scene, dims, fps)` maps V5 `object_3d` scenes into the verified `colab_scene3d` board format.
- `renderScene3DOnColab()` enforces **strict no-silent-2D-fallback**: when `allowRealGpu` is false or the GPU backend is unavailable, V5 returns `503 RENDERER_UNAVAILABLE` rather than running CPU 2D.
- During all V5 staging tests, `STUDIO_ALLOW_REAL_GPU=0` so **zero GPU credits** were consumed.

## 3. Persistent Control-Plane Design for Suspended VPS
Because `video-render-engine` may auto-suspend, local SQLite cannot serve `GET /v1/render-jobs/:id` during suspension. Recommended zero-wake read path:
1. **Control-plane mirror (recommended):** Cloudflare Worker + D1 (or KV) deployed on the existing Cloudflare account (`studio.indiannews360.live`).
2. **State sync:**
   - When InstaBox reserves/dispatches a job, it writes the initial `{ job_id, owner_id, project_id, base_revision, scope, status: "queued", retry_after: 2 }` record to D1.
   - Colab workers POST HMAC-signed status/completion callbacks (`X-Studio-Callback-Timestamp`, `X-Studio-Callback-Signature`) directly to the Worker callback endpoint, which updates D1 and verifies `claim_nonce`.
   - `GET /v1/render-jobs/:id` reads strictly from D1 — zero VPS wake, zero GPU wake, honors `Retry-After`.
   - Artifacts upload to R2/object storage (or stay staged until InstaBox wakes on `POST /v1/render-jobs/:id/delivery`).
3. **Current staging status:** Design documented; Cloudflare Worker + D1 mirror is **NOT IMPLEMENTED** in this staging phase (no external infra changes authorized).

## 4. Section 18 Real-GPU Benchmarking Protocol (Pending Approval)
No real GPU credits were spent during V5 staging. Once separately approved, run the A–F comparison on a single T4 runtime with a strict `600s` deadline and automatic cleanup:
- **Metrics to capture (measured, never estimated):** renderer startup time, dependency init time, GPU/EGL init time, rendering FPS, wall-clock time, CPU/GPU utilization, peak RAM/VRAM, encoding time, output bytes, cache hit rate, incremental render time, compute units before/after, and time saved vs full render.
- **Workloads:**
  - **A.** Complete render (baseline 3-scene: 2D hook + 3D pump + 2D CTA)
  - **B.** Text-only revision (confirm `plate_3d` cache hit, zero 3D re-render)
  - **C.** Camera-only revision (confirm `plate_3d` miss & 3D re-render only on Scene 2)
  - **D.** Audio-only revision (confirm visual frames reused)
  - **E.** Transition revision (confirm neighboring scenes + handles included)
  - **F.** Cached repeat (confirm near-zero render time and byte-identical SHA-256)

## 5. Measured Live V5 Colab T4 Benchmark (`v4-20261219-212210-d829fb`)
- **Hardware:** `Tesla T4` (`NVIDIA Corporation | Tesla T4/PCIe/SSE2 | 3.3.0 NVIDIA 580.82.07`, `hardware_accelerated: true`).
- **2D compositor backend:** `cpu_pillow_libx264` (**CPU** — only 3D ModernGL runs on Colab T4 GPU).
- **GPU telemetry (11 samples):** utilization `11.0%` avg / `26.0%` max; memory util `4.36%` avg / `11.0%` max; VRAM `90.36 MiB` avg / **`151.0 MiB` max** / `15360.0 MiB`; temp max `51.0°C`.
- **Timings (2 × 75-frame 720p `centrifugal_pump` cutaway shots = 150 frames):**
  - Provision: `3.605s` | Setup: `14.401s` | Render: `10.046s` (**`14.931 FPS`**) | Mix/mux: `0.186s` | QC: `1.318s` | Transfer & SHA-256 verify: `2.169s` | **Total Colab runtime: `39.845s`** (6.6% of `600s` budget).
- **Output:** `1,771,238` B, `1280x720`, `h264`, `150/150` frames, `decode_check_passed: true`, SHA-256 `62a950f547900d3555932be7fab0613846c499f8fa955ab570ccea3c3c87a98e`, `runtime_deleted_verified: true`.
- **Compute units:** Colab REST `/v1beta/subscription` returns `SUBSCRIPTION_TIER_PRO_PLUS` only; numeric CU balance is not exposed by the API.
- **Honest A–F note:** `part0.mp4`/`part1.mp4` from `v4-20261219-212210-d829fb` were overwritten when a dry-run unit test shared `OUT_DIR` (now separated into `colab_af_dry_run` vs `colab_af_live_output`). Local A–F compositing/TTS/ducking/cache timings were verified immediately against preserved real T4 plate `v4-20261218-125752-861435`: A `22.042s` (Edge TTS + `6.3 dB` ducking), B text-only `19.528s` (`plate_3d` hit, `0s` GPU), D audio-only **`0.658s`** (`-c:v copy`), E transition `19.591s` (`plate_3d` hit, `0s` GPU), F cached repeat **`0.002s`** (SHA-256 match).
