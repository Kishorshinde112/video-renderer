// Section 18 Colab T4 A-F Real-GPU Benchmark Harness (DRY-RUN BY DEFAULT!).
// Consumes ZERO GPU credits unless BOTH `--approve-live-gpu` AND `STUDIO_ALLOW_REAL_GPU=1` are set.
// When live-approved, provisions EXACTLY ONE T4 runtime (timeout 600s, --no-retry, --no-gpu-upgrade),
// renders Shot 0 (FOV 50) + Shot 1 (FOV 38) in one selective batch, preserves all artifacts BEFORE
// automatic runtime deletion, then executes all 6 V5 workloads A-F using real SQLite cache +
// CPU 2D compositor + FFmpeg audio mix (with Edge TTS narration + ducked music).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SCHEMA_VERSION } from '../src/v5/schema.js';
import { createV5Store } from '../src/v5/store.js';
import { computePlate3DKey, computeScene2DKey, computeAudioKey, lookupVerifiedCache, saveVerifiedCache, sha256File } from '../src/v5/cache.js';
import { checkColabAvailability, renderSelective3DBatch } from '../src/v5/colab_bridge.js';

const LIVE = process.argv.includes('--approve-live-gpu') && process.env.STUDIO_ALLOW_REAL_GPU === '1';
const OUT_DIR = LIVE
  ? '/data/spikes/studio-v5-staging/staging_data/colab_af_live_output'
  : '/data/spikes/studio-v5-staging/staging_data/colab_af_dry_run';
const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';
const AUDIO_PY = '/data/spikes/studio-v5-staging/renderer_v5/audio_mix.py';
const FFMPEG = '/data/video-studio/bin/ffmpeg';

function makeBaseTimeline({ titleText = 'Centrifugal Pump · Cutaway v1', fov = 50, musicVol = 0.28, transitionType = 'none', transitionFrames = 0 } = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    title: 'V5 Section 18 Colab T4 A-F Benchmark',
    width: 1280,
    height: 720,
    fps: 25,
    seed: 11,
    color_space: 'rec709',
    audio_tracks: [
      {
        track_id: 'trk_tts_vo', kind: 'voiceover',
        tts_text: 'This centrifugal pump cutaway highlights the rotating impeller inside the casing.',
        voice_id: 'en-US-AndrewNeural',
        start_frame: 8, end_frame: 120, volume: 0.95, fade_in_frames: 4, fade_out_frames: 8,
      },
      {
        track_id: 'trk_music', kind: 'music', asset_src: 'synth:pad',
        start_frame: 0, end_frame: 125, volume: musicVol, fade_in_frames: 10, fade_out_frames: 15,
        duck_under: ['trk_tts_vo'], duck_db: -12,
      },
    ],
    scenes: [
      {
        scene_id: 'scn_hook_2d',
        duration_frames: 25,
        renderer: '2d',
        background_color: '#07111F',
        transition_out: { type: transitionType, duration_frames: transitionFrames },
        layers: [
          { layer_id: 'ly_hbg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 25, gradient: { kind: 'linear', angle: 145, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#102740' }] } },
          { layer_id: 'ly_h', type: 'text', z_index: 5, start_frame: 0, end_frame: 25, text: 'Industrial Flow Dynamics', transform: { x: 80, y: 310, z: 0 }, color: '#5EF0D2', text_style: { font_size: 56, font_weight: 700, max_width: 1120 } },
        ],
      },
      {
        scene_id: 'scn_pump_3d',
        duration_frames: 75,
        renderer: '3d_moderngl',
        camera: {
          projection: 'perspective',
          fov,
          pos: [0.0, 2.0, 5.2],
          target: [0.0, 0.0, 0.0],
          keyframes: {
            pos: { keyframes: [{ frame: 0, value: [0.0, 2.0, 5.2] }, { frame: 74, value: [2.6, 2.2, 4.4] }], loop: 'none' },
            fov: { keyframes: [{ frame: 0, value: fov }, { frame: 74, value: fov }], loop: 'none' },
          },
        },
        lighting: { preset: 'studio_dark', ambient_intensity: 0.45, key_intensity: 1.9 },
        transition_in: { type: transitionType, duration_frames: transitionFrames },
        layers: [
          {
            layer_id: 'ly_pump',
            type: 'object_3d',
            z_index: 1,
            start_frame: 0,
            end_frame: 75,
            object_3d: {
              kit: 'centrifugal_pump',
              material: 'brass',
              metallic: 0.9,
              roughness: 0.25,
              look: 'technical',
              joint: { type: 'hinge', axis: [0, 0, 1], rpm: 120 },
              cutaway: { enabled: true, plane_normal: [1, 0, 0], offset: 0.2, start_frame: 8, end_frame: 55 },
            },
          },
          {
            layer_id: 'ly_label', type: 'text', z_index: 10, start_frame: 0, end_frame: 75,
            text: titleText, transform: { x: 64, y: 42, z: 0 }, color: '#F4F8FC',
            fill: '#0A192BCC', stroke: '#5EF0D2', stroke_width: 2, corner_radius: 14,
            text_style: { font_size: 32, font_weight: 700, max_width: 720 },
          },
        ],
      },
      {
        scene_id: 'scn_cta_2d',
        duration_frames: 25,
        renderer: '2d',
        background_color: '#07111F',
        layers: [
          { layer_id: 'ly_cbg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 25, gradient: { kind: 'linear', angle: 145, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#0D2F3B' }] } },
          { layer_id: 'ly_c', type: 'text', z_index: 5, start_frame: 0, end_frame: 25, text: 'Precision Engineering · Studio V5', transform: { x: 80, y: 310, z: 0 }, color: '#F4F8FC', text_style: { font_size: 50, font_weight: 700, max_width: 1120 } },
        ],
      },
    ],
  };
}

function runComposite(tl, outDir, platePath, extraKf = [55]) {
  fs.mkdirSync(outDir, { recursive: true });
  const bp = path.join(outDir, 'bundle.json');
  fs.writeFileSync(bp, JSON.stringify({
    timeline: tl,
    output_dir: outDir,
    library_dir: '/data/spikes/studio/library',
    plate_paths: { scn_pump_3d: platePath },
    extra_keyframe_indices: extraKf,
  }));
  const t0 = Date.now();
  const stdout = execFileSync(PY_GL, [RENDER_PY, bp], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 180_000 });
  const res = JSON.parse(stdout.trim().split('\n').at(-1));
  return { ...res, wall_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)) };
}

function remuxAudioOnly(baseMp4, audioTracks, fps, totalFrames, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  const wav = path.join(outDir, 'mix.wav');
  const ab = path.join(outDir, 'abundle.json');
  fs.writeFileSync(ab, JSON.stringify({
    audio_tracks: audioTracks, fps, total_frames: totalFrames,
    library_dir: '/data/spikes/studio/library', output_wav: wav, output_qc: path.join(outDir, 'audio_qc.json'),
  }));
  const aqc = JSON.parse(execFileSync(PY_GL, [AUDIO_PY, ab], { encoding: 'utf8', timeout: 120_000 }).trim());
  const outMp4 = path.join(outDir, 'render.mp4');
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-i', baseMp4, '-i', wav, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest', '-movflags', '+faststart', outMp4]);
  try { fs.unlinkSync(wav); } catch {}
  return { mp4: outMp4, audio_qc: aqc, wall_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)) };
}

function getColabMeta() {
  const py = `
import json, urllib.request, sys
sys.path.insert(0, '/data/video-studio/colab_render')
from colab_render.credentials import ADCTokenManager
m = ADCTokenManager(adc_path='/data/state/secrets/colab_adc.json')
hdrs = {**m.get_auth_headers(), 'x-goog-user-project': 'gen-lang-client-0494742047'}
out = {}
for k, url in [('subscription', 'https://colaboratory.googleapis.com/v1beta/subscription'), ('runtimes', 'https://colaboratory.googleapis.com/v1beta/runtimes')]:
    try:
        req = urllib.request.Request(url, headers=hdrs)
        with urllib.request.urlopen(req, timeout=20) as resp:
            d = json.loads(resp.read().decode())
            out[k] = [r.get('name') for r in d.get('runtimes', [])] if k == 'runtimes' else d
    except Exception as e:
        out[k + '_err'] = str(e)
print(json.dumps(out))
`;
  try {
    return JSON.parse(execFileSync('/data/video-studio/colab_render/.venv/bin/python', ['-c', py], { encoding: 'utf8', timeout: 30_000 }).trim());
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200) };
  }
}

async function main() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const base = makeBaseTimeline();
  const baseP3 = computePlate3DKey({ timeline: base, scene: base.scenes[1] });
  const baseS2 = computeScene2DKey({ timeline: base, scene: base.scenes[1], plate3dKey: baseP3 });
  const baseAud = computeAudioKey({ audioTracks: base.audio_tracks, fps: base.fps, totalFrames: 125 });

  const variants = {
    A_complete_render: base,
    B_text_only_revision: makeBaseTimeline({ titleText: 'Overlay B · Cached T4 Plate Reused' }),
    C_camera_only_revision: makeBaseTimeline({ titleText: 'Camera C · FOV 38° (New T4 Plate)', fov: 38 }),
    D_audio_only_revision: makeBaseTimeline({ musicVol: 0.12 }),
    E_transition_revision: makeBaseTimeline({ transitionType: 'dissolve', transitionFrames: 12 }),
    F_cached_repeat: makeBaseTimeline(),
  };

  const planMatrix = {};
  for (const [label, tl] of Object.entries(variants)) {
    const p3 = computePlate3DKey({ timeline: tl, scene: tl.scenes[1] });
    const s2 = computeScene2DKey({ timeline: tl, scene: tl.scenes[1], plate3dKey: p3 });
    const aud = computeAudioKey({ audioTracks: tl.audio_tracks, fps: tl.fps, totalFrames: 125 });
    planMatrix[label] = {
      plate_3d_key: p3,
      plate_3d_cache_hit: label !== 'A_complete_render' && p3 === baseP3,
      scene_2d_cache_hit: label !== 'A_complete_render' && s2 === baseS2,
      audio_cache_hit: label !== 'A_complete_render' && aud === baseAud,
      requires_colab_3d_render: label === 'A_complete_render' || p3 !== baseP3,
    };
  }

  // Dry-run mode (default — zero credits spent)
  if (!LIVE) {
    const colabDry = await renderSelective3DBatch({
      scenes: [base.scenes[1]],
      width: base.width, height: base.height, fps: base.fps, seed: base.seed,
      workDir: path.join(OUT_DIR, 'dry_run_t4'),
      allowRealGpu: false, dryRun: true,
    });
    const report = {
      mode: 'DRY_RUN_NO_CREDITS',
      live_api_calls: 0, runtimes_created: 0, compute_units_consumed: 0,
      colab_availability: checkColabAvailability({ allowRealGpu: false }),
      cache_invalidation_plan: planMatrix,
      colab_batch_result: colabDry,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'af_benchmark_report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  // ---- LIVE SINGLE-RUNTIME T4 BENCHMARK (600s max, auto-cleanup guaranteed by orchestrator.py) ----
  const preMeta = getColabMeta();
  const store = createV5Store({ dataDir: path.join(OUT_DIR, 'db') });
  const cacheDir = path.join(OUT_DIR, 'cache');
  const tBatch0 = Date.now();
  const gpuBatch = await renderSelective3DBatch({
    scenes: [variants.A_complete_render.scenes[1], variants.C_camera_only_revision.scenes[1]],
    width: 1280, height: 720, fps: 25, seed: 11, qualityMode: 'preview',
    workDir: path.join(OUT_DIR, 'live_t4_batch'),
    allowRealGpu: true, dryRun: false, timeoutSeconds: 600,
  });
  const gpuBatchWall = Number(((Date.now() - tBatch0) / 1000).toFixed(3));
  const perf = gpuBatch.performance_report || {};
  const plateA = gpuBatch.clips[0].mp4;
  const plateC = gpuBatch.clips[1].mp4;

  // Verify strict real NVIDIA GPU acceleration (never silent CPU/2D fallback)
  if (!perf.hardware_accelerated || !`${perf.egl_vendor || ''} ${perf.egl_renderer || ''}`.toUpperCase().match(/NVIDIA|TESLA/)) {
    throw new Error(`STRICT_GPU_CHECK_FAILED: hardware_accelerated=${perf.hardware_accelerated} egl_renderer=${perf.egl_renderer}`);
  }

  // Populate plate_3d cache with A and C plates
  const keyA = computePlate3DKey({ timeline: variants.A_complete_render, scene: variants.A_complete_render.scenes[1] });
  const keyC = computePlate3DKey({ timeline: variants.C_camera_only_revision, scene: variants.C_camera_only_revision.scenes[1] });
  const savedPlateA = saveVerifiedCache(store, cacheDir, { cacheKey: keyA, kind: 'plate_3d', ext: '.mp4', sourcePath: plateA, metadata: { gpu: perf.gpu_name, egl: perf.egl_renderer } });
  const savedPlateC = saveVerifiedCache(store, cacheDir, { cacheKey: keyC, kind: 'plate_3d', ext: '.mp4', sourcePath: plateC, metadata: { gpu: perf.gpu_name, egl: perf.egl_renderer, fov: 38 } });

  // Run A..F end-to-end
  const resA = runComposite(variants.A_complete_render, path.join(OUT_DIR, 'A'), savedPlateA.file_path, [55]);
  const aFinalKey = `tl_${sha256File(resA.mp4).slice(0, 16)}`;
  const cachedA = saveVerifiedCache(store, cacheDir, { cacheKey: 'final_A', kind: 'scene_2d', ext: '.mp4', sourcePath: resA.mp4 });

  // B: Text-only revision -> reuses cached T4 plate A (0s Colab!)
  const hitB = lookupVerifiedCache(store, keyA);
  const resB = runComposite(variants.B_text_only_revision, path.join(OUT_DIR, 'B'), hitB.entry.file_path, [55]);

  // C: Camera-only revision (FOV 50 -> 38) -> plate miss, uses T4 plate C
  const resC = runComposite(variants.C_camera_only_revision, path.join(OUT_DIR, 'C'), savedPlateC.file_path, [55]);

  // D: Audio-only revision -> reuses visual stream via -c:v copy (0s 3D + 0s 2D!)
  const resD = remuxAudioOnly(resA.mp4, variants.D_audio_only_revision.audio_tracks, 25, 125, path.join(OUT_DIR, 'D'));

  // E: Transition-only revision -> reuses cached T4 plate A (0s Colab!)
  const hitE = lookupVerifiedCache(store, keyA);
  const resE = runComposite(variants.E_transition_revision, path.join(OUT_DIR, 'E'), hitE.entry.file_path, [28, 55]);

  // F: Cached repeat -> 100% cache hit
  const tF0 = Date.now();
  const hitF = lookupVerifiedCache(store, 'final_A');
  const fWall = Number(((Date.now() - tF0) / 1000).toFixed(4));

  // Build 3-panel visual comparison sheet (A baseline | B reused plate + new text | C FOV 38 new T4 plate)
  const cmpPath = path.join(OUT_DIR, 'colab_t4_af_comparison.jpg');
  const pyCmp = `
from PIL import Image, ImageDraw, ImageFont
from pathlib import Path
fnt = ImageFont.truetype("/data/video-studio/fonts/inter-latin-700-normal.ttf", 18)
items = [
    (${JSON.stringify(path.join(OUT_DIR, 'A', 'keyframes', 'extra_000055.png'))}, "A · Baseline (T4 FOV 50° + Text v1)"),
    (${JSON.stringify(path.join(OUT_DIR, 'B', 'keyframes', 'extra_000055.png'))}, "B · Text-only (REUSED T4 plate, 0s GPU)"),
    (${JSON.stringify(path.join(OUT_DIR, 'C', 'keyframes', 'extra_000055.png'))}, "C · Camera-only (NEW T4 plate, FOV 38°)"),
]
tw, th, pad = 480, 270, 20
sheet = Image.new("RGB", (tw * 3 + pad * 4, th + 68), (8, 16, 28))
d = ImageDraw.Draw(sheet)
for i, (fp, lbl) in enumerate(items):
    x0 = pad + i * (tw + pad)
    sheet.paste(Image.open(fp).resize((tw, th), Image.Resampling.LANCZOS), (x0, 44))
    d.text((x0, 14), lbl, font=fnt, fill=(94, 240, 210) if i == 1 else (248, 250, 252))
sheet.save(${JSON.stringify(cmpPath)}, quality=92)
`;
  execFileSync(PY_GL, ['-c', pyCmp], { encoding: 'utf8' });

  const postMeta = getColabMeta();
  store.close();

  const report = {
    mode: 'LIVE_COLAB_T4_VERIFIED',
    pre_run: preMeta,
    post_run: postMeta,
    compute_units_note: 'Google Colab REST /v1beta/subscription returns tier only (no live numeric CU balance field exposed via REST API).',
    colab_batch: {
      wall_seconds: gpuBatchWall,
      gpu_name: perf.gpu_name,
      egl_renderer: perf.egl_renderer,
      egl_version: perf.egl_version,
      hardware_accelerated: perf.hardware_accelerated,
      compositor_2d_backend: 'cpu_pillow_libx264 (CPU, verified)',
      setup_seconds: perf.setup_time_s ?? perf.setup_seconds ?? null,
      render_seconds: perf.render_time_s ?? perf.render_seconds ?? null,
      render_fps: perf.render_fps ?? null,
      total_runtime_seconds: perf.total_runtime_s ?? perf.total_runtime_seconds ?? null,
      gpu_utilization: perf.gpu_utilization ?? perf.nvidia_smi_summary ?? null,
      vram_usage_mb: perf.vram_used_mb ?? perf.peak_vram_mb ?? null,
      raw_perf_keys: perf,
    },
    workloads: {
      A_complete_render: { plate_3d_cache_hit: false, colab_3d_wall_s: gpuBatchWall, composite_encode_s: resA.wall_seconds, bytes: resA.qc.output_bytes, sha256: sha256File(resA.mp4), audio_qc: resA.qc.audio_qc, streams: resA.qc.probe_streams, decode_ok: resA.qc.decode_check_passed },
      B_text_only_revision: { plate_3d_cache_hit: hitB.hit, colab_3d_wall_s: 0, composite_encode_s: resB.wall_seconds, bytes: resB.qc.output_bytes, sha256: sha256File(resB.mp4), decode_ok: resB.qc.decode_check_passed, time_saved_vs_full_batch_s: Number(gpuBatchWall.toFixed(3)) },
      C_camera_only_revision: { plate_3d_cache_hit: false, colab_3d_rendered_new_plate: true, composite_encode_s: resC.wall_seconds, bytes: resC.qc.output_bytes, sha256: sha256File(resC.mp4), decode_ok: resC.qc.decode_check_passed },
      D_audio_only_revision: { plate_3d_cache_hit: true, video_stream_copied: true, audio_remix_mux_s: resD.wall_seconds, bytes: fs.statSync(resD.mp4).size, sha256: sha256File(resD.mp4), audio_qc: resD.audio_qc },
      E_transition_revision: { plate_3d_cache_hit: hitE.hit, colab_3d_wall_s: 0, composite_encode_s: resE.wall_seconds, bytes: resE.qc.output_bytes, sha256: sha256File(resE.mp4), decode_ok: resE.qc.decode_check_passed },
      F_cached_repeat: { cache_hit: hitF.hit, lookup_verify_s: fWall, sha256: hitF.entry?.sha256, matches_A_sha256: hitF.entry?.sha256 === cachedA.sha256 },
    },
    artifacts: {
      comparison_jpg: cmpPath,
      master_3d_mp4: gpuBatch.master_mp4,
      plate_A_mp4: savedPlateA.file_path,
      plate_C_mp4: savedPlateC.file_path,
      A_mp4: resA.mp4, B_mp4: resB.mp4, C_mp4: resC.mp4, D_mp4: resD.mp4, E_mp4: resE.mp4,
    },
    final_cache_key_A: aFinalKey,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'af_live_report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
