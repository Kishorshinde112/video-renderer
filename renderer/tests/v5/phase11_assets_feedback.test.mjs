import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createV5Store } from '../../src/v5/store.js';
import { createAssetService } from '../../src/v5/assets_v5.js';
import { buildQualityReport, checkPositionJumps, checkExcessiveMotionBlur } from '../../src/v5/feedback.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const FFMPEG = '/data/video-studio/bin/ffmpeg';
const REF_PY = '/data/spikes/studio-v5-staging/renderer_v5/reference_analyzer.py';
const INSP_PY = '/data/spikes/studio-v5-staging/renderer_v5/inspect_media.py';

test('11E: Owner-private asset registration, SHA-256 dedup, cross-owner isolation, SVG sanitization & missing asset detection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-ast-'));
  const libDir = path.join(tmp, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const store = createV5Store({ dataDir: tmp });
  const svc = createAssetService({ store, dataDir: tmp, libraryDir: libDir });
  try {
    // 1. Register valid SVG + dedup on second upload
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40" fill="#5EF0D2"/></svg>');
    const a1 = svc.registerAsset('owner_a', { name: 'badge.svg', tags: ['ui', 'icon'], content_base64: svgBuf.toString('base64') });
    assert.equal(a1.kind, 'svg');
    assert.equal(a1.deduplicated, false);
    const a2 = svc.registerAsset('owner_a', { name: 'badge_copy.svg', content_base64: svgBuf.toString('base64') });
    assert.equal(a2.deduplicated, true);
    assert.equal(a2.sha256, a1.sha256);

    // 2. Cross-owner isolation
    assert.equal(svc.getAssetCatalog('owner_a').length, 1);
    assert.equal(svc.getAssetCatalog('owner_b').length, 0);
    assert.equal(store.getAsset('owner_b', a1.asset_id), null);

    // 3. Active SVG content rejected
    const badSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.throws(() => svc.registerAsset('owner_a', { name: 'xss.svg', content_base64: badSvg.toString('base64') }), /active content/i);

    // 4. Dependency tracking & missing asset detection
    const tl = {
      scenes: [{
        scene_id: 's1',
        layers: [
          { layer_id: 'l1', type: 'image', asset_src: 'badge.svg' },
          { layer_id: 'l2', type: 'image', asset_src: 'missing_hero.png' },
        ],
      }],
      audio_tracks: [{ track_id: 't1', kind: 'music', asset_src: 'synth:warm_pad' }],
    };
    const dep = svc.trackProjectDependencies('owner_a', 'proj_1', 'rev_0001', tl);
    assert.equal(dep.has_missing, true);
    assert.equal(dep.resolved.length, 1);
    assert.equal(dep.missing.length, 1);
    assert.equal(dep.missing[0].ref, 'missing_hero.png');
    assert.equal(store.listProjectAssetDeps('owner_a', 'proj_1', 'rev_0001').length, 2);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11E & 11F: reference_analyzer.py & inspect_media.py run on a real synthetic multi-shot MP4 w/ audio', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-ref-'));
  try {
    const mp4 = path.join(tmp, 'ref.mp4');
    // 3-second two-color hard-cut video with 120 Hz beat tone
    const ff = spawnSync(FFMPEG, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=#0A2040:s=320x180:r=15:d=1.5',
      '-f', 'lavfi', '-i', 'color=c=#FF6B57:s=320x180:r=15:d=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-map', '2:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-shortest',
      mp4,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(ff.status, 0, ff.stderr);

    // Reference analyzer
    const ra = spawnSync(PY_GL, [REF_PY, mp4], { encoding: 'utf8', timeout: 30000 });
    assert.equal(ra.status, 0, ra.stderr || ra.stdout);
    const refRes = JSON.parse(ra.stdout.trim());
    assert.equal(refRes.reconstruction_supported, false);
    assert.ok(refRes.color_palette.dominant_hex.length >= 2);
    assert.ok(refRes.shot_boundaries.length >= 2, `expected hard cut detected, got ${JSON.stringify(refRes.shot_boundaries)}`);
    assert.equal(refRes.typography_characteristics.heuristic, true);
    assert.equal(refRes.camera_movement_estimates.estimated, true);
    assert.equal(refRes.audio_beats.has_audio, true);

    // inspect_media: frame, range (w/ clip), audio
    const fr = spawnSync(PY_GL, [INSP_PY, 'frame', JSON.stringify({ input: mp4, output: path.join(tmp, 'f10.png'), frame: 10 })], { encoding: 'utf8', timeout: 20000 });
    assert.equal(fr.status, 0, fr.stderr || fr.stdout);
    const frj = JSON.parse(fr.stdout.trim());
    assert.equal(frj.frame, 10);
    assert.ok(fs.existsSync(frj.output_path));
    assert.ok(frj.metrics.sha256.length === 64);

    const rng = spawnSync(PY_GL, [INSP_PY, 'range', JSON.stringify({ input: mp4, out_dir: path.join(tmp, 'rng'), start_frame: 0, end_frame: 40, step: 10, include_clip: true })], { encoding: 'utf8', timeout: 25000 });
    assert.equal(rng.status, 0, rng.stderr || rng.stdout);
    const rngj = JSON.parse(rng.stdout.trim());
    assert.ok(fs.existsSync(rngj.sheet_path));
    assert.ok(fs.existsSync(rngj.clip_path));

    const aud = spawnSync(PY_GL, [INSP_PY, 'audio', JSON.stringify({ input: mp4, output: path.join(tmp, 'prev.mp3'), start_seconds: 0, duration_seconds: 1.5 })], { encoding: 'utf8', timeout: 20000 });
    assert.equal(aud.status, 0, aud.stderr || aud.stdout);
    const audj = JSON.parse(aud.stdout.trim());
    assert.equal(audj.has_audio, true);
    assert.ok(fs.existsSync(audj.output_path));
    assert.equal(typeof audj.av_sync_drift_ms, 'number');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11F: buildQualityReport separates objective vs subjective, catches jumps/blur/fallback, and caps polish passes at 2', () => {
  const tl = {
    width: 1080,
    height: 1920,
    scenes: [{
      scene_id: 's1',
      duration_frames: 60,
      layers: [{
        layer_id: 'jumper',
        type: 'shape',
        start_frame: 0,
        end_frame: 60,
        width: 100,
        height: 100,
        motion_blur: { enabled: true, shutter_angle: 320, samples: 6 },
        keyframes: { x: { keyframes: [{ frame: 5, value: 0 }, { frame: 6, value: 500 }] } },
      }],
    }],
  };
  assert.equal(checkPositionJumps(tl).length, 1);
  assert.equal(checkExcessiveMotionBlur(tl).length, 1);

  const repPass0 = buildQualityReport({
    job: { job_id: 'job_1', requested_renderer: '3d_moderngl', actual_renderer: 'v5_2d_cpu' },
    timeline: tl,
    currentPass: 0,
    maxPolishPasses: 2,
    audioPreview: { av_sync_drift_ms: 140 },
  });
  const codes = new Set(repPass0.objective_checks.issues.map((i) => i.code));
  assert.ok(codes.has('UNINTENDED_POSITION_JUMP'));
  assert.ok(codes.has('EXCESSIVE_MOTION_BLUR'));
  assert.ok(codes.has('UNEXPECTED_RENDERER_FALLBACK'));
  assert.ok(codes.has('AV_SYNC_DRIFT'));
  assert.equal(repPass0.subjective_critique_slot.automated_subjective_claims, false);
  assert.equal(repPass0.polish_budget.can_propose_polish, true);

  const repPass2 = buildQualityReport({ job: { job_id: 'job_1' }, timeline: tl, currentPass: 2, maxPolishPasses: 2 });
  assert.equal(repPass2.polish_budget.can_propose_polish, false);
  assert.equal(repPass2.polish_budget.remaining_passes, 0);
});
