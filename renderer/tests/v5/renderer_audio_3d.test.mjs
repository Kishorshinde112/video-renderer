// Comprehensive integration tests for Priority 1 (all 16 UI primitives, motion/FX, FFmpeg multi-track audio & ducking),
// Priority 2 (real Blender 5.3.1 Cycles 3D centrifugal pump + 2D overlay compositing + real 3D plate cache reuse + Colab dry-run),
// and Priority 4 (/v1/health, /v1/openapi.json, strict 503 RENDERER_UNAVAILABLE).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createStudioServer } from '../../src/server.js';
import { SCHEMA_VERSION } from '../../src/v5/schema.js';
import { buildColabScene3DShot, renderSelective3DBatch } from '../../src/v5/colab_bridge.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';
const AUDIO_PY = '/data/spikes/studio-v5-staging/renderer_v5/audio_mix.py';
const FFPROBE = '/data/video-studio/bin/ffprobe';
const API_KEY = 'r3d_test_api_key_0123456789abcdef012345';

describe('Video Studio V5 — Renderer, Multi-Track Audio, Blender 3D & Integration Readiness', () => {
  test('all_16_ui_primitives_and_fx_render_pixels_and_decode', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-ui16-'));
    const tl = {
      schema_version: SCHEMA_VERSION,
      title: 'All 16 UI Primitives + Motion FX Test',
      width: 640, height: 360, fps: 12, seed: 7, color_space: 'rec709',
      nested_compositions: [{
        composition_id: 'comp_badge', width: 120, height: 60, duration_frames: 12,
        layers: [{ layer_id: 'nc_t', type: 'text', start_frame: 0, end_frame: 12, text: 'NESTED', transform: { x: 400, y: 20, z: 0 }, color: '#5EF0D2', text_style: { font_size: 20, font_weight: 700 } }],
      }],
      scenes: [
        {
          scene_id: 'scn_a', duration_frames: 6, renderer: '2d',
          camera: { zoom: 1.0, keyframes: { zoom: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 5, value: 1.08 }], loop: 'none' } } },
          layers: [
            { layer_id: 'bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 6, gradient: { kind: 'radial', stops: [{ at: 0, color: '#102A43' }, { at: 1, color: '#050C16' }] } },
            { layer_id: 'm1', type: 'mask', z_index: 1, start_frame: 0, end_frame: 6, shape_kind: 'rect', width: 320, height: 180, fill: '#FFFFFF', transform: { x: 0, y: 0, z: 0 } },
            { layer_id: 'b1', type: 'ui_browser_window', z_index: 2, start_frame: 0, end_frame: 6, width: 280, height: 140, transform: { x: 16, y: 16, z: 0 }, shadow: { x: 2, y: 6, blur: 10 }, ui_props: { header_title: 'Browser', url: 'https://example.com' } },
            { layer_id: 'd1', type: 'ui_dashboard', z_index: 3, start_frame: 0, end_frame: 6, width: 300, height: 150, transform: { x: 320, y: 16, z: 0 }, ui_props: { header_title: 'KPIs', kpis: [{ label: 'FPS', value: '30' }, { label: 'Hit', value: '93%' }] } },
            { layer_id: 'c1', type: 'ui_chart', z_index: 4, start_frame: 0, end_frame: 6, width: 260, height: 130, transform: { x: 16, y: 180, z: 0 }, ui_props: { title: 'Growth', chart_type: 'bar', values: [2, 5, 8, 12], labels: ['Q1', 'Q2', 'Q3', 'Q4'], progress: 0.9 } },
            { layer_id: 'sr', type: 'ui_search_results', z_index: 5, start_frame: 0, end_frame: 6, width: 260, height: 130, transform: { x: 300, y: 180, z: 0 }, ui_props: { query: 'pump', results: [{ title: 'Impeller', url: 'ex.com', snippet: 'High efficiency' }] } },
            { layer_id: 'svg1', type: 'svg_graphic', z_index: 6, start_frame: 0, end_frame: 6, svg_path: 'M 10 30 Q 80 5 150 30 T 200 30', stroke: '#5EF0D2', stroke_width: 4, transform: { x: 40, y: 315, z: 0 }, procedural: [{ kind: 'wave', amplitude: 4, frequency: 2, axis: 'y' }] },
            { layer_id: 'n1', type: 'composition_ref', z_index: 7, start_frame: 0, end_frame: 6, composition_ref: { composition_id: 'comp_badge', time_offset_frames: 0 } },
            { layer_id: 'cur', type: 'ui_cursor', z_index: 10, start_frame: 0, end_frame: 6, transform: { x: 100, y: 100, z: 0 }, ui_props: { click_frames: [2] }, motion_path: { mode: 'catmull_rom', points: [[80, 90, 0], [180, 140, 0], [260, 100, 0]], start_frame: 0, end_frame: 5 } },
          ],
        },
        {
          scene_id: 'scn_b', duration_frames: 6, renderer: '2d',
          transition_in: { type: 'wipe', duration_frames: 3, mask_direction: 'left' },
          layers: [
            { layer_id: 'dt', type: 'ui_data_table', z_index: 1, start_frame: 0, end_frame: 6, width: 290, height: 150, transform: { x: 16, y: 16, z: 0 }, ui_props: { columns: ['ID', 'State'], rows: [['j1', 'ready'], ['j2', 'cached']] } },
            { layer_id: 'wf', type: 'ui_workflow_diagram', z_index: 2, start_frame: 0, end_frame: 6, transform: { x: 320, y: 16, z: 0 }, ui_props: { nodes: [{ id: 'a', x: 0, y: 0, w: 120, h: 50, label: 'Edit' }, { id: 'b', x: 150, y: 60, w: 120, h: 50, label: 'Render' }], edges: [{ from: 'a', to: 'b' }] } },
            { layer_id: 'inp', type: 'ui_input', z_index: 3, start_frame: 0, end_frame: 6, width: 240, height: 50, transform: { x: 16, y: 190, z: 0 }, ui_props: { placeholder: 'Search...', focused: true } },
            { layer_id: 'btn', type: 'ui_button', z_index: 4, start_frame: 0, end_frame: 6, width: 150, height: 48, transform: { x: 280, y: 190, z: 0 }, text: 'Go' },
            { layer_id: 'cc', type: 'ui_contact_card', z_index: 5, start_frame: 0, end_frame: 6, width: 280, height: 110, transform: { x: 16, y: 250, z: 0 }, ui_props: { name: 'Apex', role: 'Ops' } },
            { layer_id: 'nt', type: 'ui_notification', z_index: 6, start_frame: 0, end_frame: 6, width: 220, height: 80, transform: { x: 340, y: 260, z: 0 }, ui_props: { header_title: 'Saved', body: 'ok', body_font_size: 20 } },
            { layer_id: 'con', type: 'ui_connector', z_index: 7, start_frame: 0, end_frame: 6, ui_props: { from_layer: 'inp', to_layer: 'btn', progress: 1.0 } },
            { layer_id: 'sh', type: 'shape', z_index: 8, start_frame: 0, end_frame: 6, shape_kind: 'arrow', width: 90, height: 24, transform: { x: 460, y: 200, z: 0 }, stroke: '#5EF0D2', blend_mode: 'screen' },
            { layer_id: 'cnt', type: 'text', z_index: 9, start_frame: 0, end_frame: 6, text: '0', transform: { x: 500, y: 100, z: 0 }, text_style: { font_size: 28, animation_mode: 'counter', counter_from: 0, counter_to: 100, counter_suffix: '%' } },
            { layer_id: 'ch', type: 'text', parent_id: 'cnt', z_index: 10, start_frame: 0, end_frame: 6, text: 'नमस्ते', transform: { x: -80, y: 40, z: 0 }, text_style: { font_size: 24, language: 'hi', animation_mode: 'typing', typing_cursor: true, stagger_frames: 1 } },
          ],
        },
      ],
    };
    const bp = path.join(outDir, 'bundle.json');
    fs.writeFileSync(bp, JSON.stringify({ timeline: tl, output_dir: outDir }));
    const stdout = execFileSync(PY_GL, [RENDER_PY, bp], { encoding: 'utf8' });
    const res = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(res.qc.decode_check_passed, true);
    assert.equal(res.qc.frame_count, 12);
    assert.equal(res.qc.empty_frames, 0);
    assert.ok(fs.existsSync(res.mp4));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('multitrack_ffmpeg_audio_mix_ducking_fades_and_loudnorm', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-aud-'));
    const bp = path.join(outDir, 'abundle.json');
    fs.writeFileSync(bp, JSON.stringify({
      fps: 30, total_frames: 90, library_dir: '/data/spikes/studio/library',
      output_wav: path.join(outDir, 'mix.wav'),
      output_qc: path.join(outDir, 'aqc.json'),
      audio_tracks: [
        { track_id: 'vo', kind: 'voiceover', asset_src: 'synth:voice', start_frame: 5, end_frame: 85, volume: 0.7, fade_in_frames: 5, fade_out_frames: 5, word_timestamps: [{ word: 'hello', start_frame: 5, end_frame: 20 }] },
        { track_id: 'mus', kind: 'music', asset_src: 'synth:pad', start_frame: 0, end_frame: 90, volume: 0.5, fade_in_frames: 8, fade_out_frames: 8, duck_under: ['vo'], duck_db: -14, volume_keyframes: { keyframes: [{ frame: 0, value: 0.6 }, { frame: 45, value: 0.45 }, { frame: 90, value: 0.25 }], loop: 'none' } },
        { track_id: 'sfx', kind: 'sfx', asset_src: 'synth:chime', start_frame: 30, end_frame: 60, volume: 0.5 },
      ],
    }));
    const stdout = execFileSync(PY_GL, [AUDIO_PY, bp], { encoding: 'utf8' });
    const qc = JSON.parse(stdout.trim());
    assert.equal(qc.has_audio, true);
    assert.equal(qc.track_count, 3);
    assert.equal(qc.clipping_detected, false);
    assert.deepEqual(qc.ducked_tracks, ['mus']);
    assert.ok(qc.track_metrics.mus.duck_attenuation_db > 0.5, `Expected positive duck attenuation, got ${qc.track_metrics.mus.duck_attenuation_db}`);
    assert.equal(qc.sync_metadata.word_timestamp_count, 1);
    const probe = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-show_format', '-of', 'json', path.join(outDir, 'mix.wav')], { encoding: 'utf8' }));
    assert.ok(Math.abs(Number(probe.format.duration) - 3.0) < 0.08);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('blender_5_3_1_real_3d_pump_plate_cache_and_2d_overlay_reuse', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-bl3d-'));
    const inst = createStudioServer({
      apiKey: API_KEY, dataDir, workerBackend: 'hybrid_local', allowRealGpu: false, allowBlender: true, blenderSamples: 6, autoDispatch: false,
    });
    await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${inst.server.address().port}`;
    const req = async (m, p, b, h = {}) => {
      const r = await fetch(`${baseUrl}${p}`, { method: m, headers: { 'x-api-key': API_KEY, ...(b ? { 'content-type': 'application/json' } : {}), ...h }, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, data: await r.json() };
    };
    try {
      const health = await fetch(`${baseUrl}/v1/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.capabilities, undefined);
      const schema = await req('GET', '/v1/timeline-schema');
      assert.equal(schema.data.capabilities.blender_rendering, true);

      const oa = await req('GET', '/v1/openapi.json');
      assert.equal(oa.status, 200);
      assert.equal(oa.data.openapi, '3.1.0');

      const tl = {
        schema_version: SCHEMA_VERSION,
        timeline: {
          schema_version: SCHEMA_VERSION,
          title: 'Blender Centrifugal Pump Cutaway Plate Reuse Test',
          width: 480, height: 270, fps: 12, seed: 42, color_space: 'rec709',
          scenes: [{
            scene_id: 'scn_pump_bl',
            duration_frames: 6,
            renderer: '3d_blender',
            camera: { projection: 'perspective', fov: 44, pos: [3.6, -4.4, 2.3], target: [0, 0, 0] },
            lighting: { preset: 'studio_dark', ambient_intensity: 0.45, key_intensity: 2.0 },
            layers: [
              {
                layer_id: 'ly_pump', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 6,
                object_3d: { kit: 'centrifugal_pump', material: 'brass', metallic: 0.9, roughness: 0.22, joint: { type: 'hinge', axis: [0, 1, 0], rpm: 240 }, cutaway: { enabled: true } },
              },
              {
                layer_id: 'ly_lbl', type: 'text', z_index: 10, start_frame: 0, end_frame: 6,
                text: 'Centrifugal Pump · Cutaway v1', transform: { x: 24, y: 18, z: 0 }, color: '#5EF0D2', text_style: { font_size: 22, font_weight: 700 },
              },
            ],
          }],
        },
      };
      const prj = await req('POST', '/v1/projects', tl);
      assert.equal(prj.status, 201);

      // Run 1: 2D overlay edit triggers Blender 3D plate render & caches it
      const p1 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-edits:propose`, {
        scene_id: 'scn_pump_bl', expected_revision: prj.data.revision,
        patch: [{ op: 'replace', path: '/layers/1/text', value: 'Centrifugal Pump · Overlay A' }],
      });
      const j1 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-previews`, { proposal_token: p1.data.proposal_token, scope: 'isolated', request_id: 'bl_r1' }, { 'idempotency-key': 'bl_r1' });
      const res1 = await inst.worker.processJob(j1.data.job_id);
      assert.equal(res1.status, 'ready', JSON.stringify(res1.error));
      assert.ok(res1.actual_renderer.includes('blender_5.3.1_cycles_cpu'), res1.actual_renderer);
      assert.equal(inst.worker.getStats().plate3DRenderCount, 1);
      assert.equal(inst.worker.getStats().plate3DCacheHits, 0);

      // Run 2: Change ONLY 2D overlay text -> MUST hit 3D plate cache (NO Blender re-render!)
      const p2 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-edits:propose`, {
        scene_id: 'scn_pump_bl', expected_revision: prj.data.revision,
        patch: [{ op: 'replace', path: '/layers/1/text', value: 'Centrifugal Pump · Overlay B' }],
      });
      const j2 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-previews`, { proposal_token: p2.data.proposal_token, scope: 'isolated', request_id: 'bl_r2' }, { 'idempotency-key': 'bl_r2' });
      const res2 = await inst.worker.processJob(j2.data.job_id);
      assert.equal(res2.status, 'ready', JSON.stringify(res2.error));
      assert.equal(inst.worker.getStats().plate3DRenderCount, 1);
      assert.equal(inst.worker.getStats().plate3DCacheHits, 1);

      // Save Blender preview JPG into staging_data for visual inspection
      const artDir = '/data/spikes/studio-v5-staging/staging_data/blender_preview';
      fs.mkdirSync(artDir, { recursive: true });
      const blPrevSrc = path.join(dataDir, 'jobs', j1.data.job_id, 'p3d_scn_pump_bl', 'blender_preview.jpg');
      const blCompSrc = path.join(dataDir, 'jobs', j1.data.job_id, 'storyboard.jpg');
      assert.ok(fs.existsSync(blPrevSrc));
      fs.copyFileSync(blPrevSrc, path.join(artDir, 'blender_3d_pump_preview.jpg'));
      fs.copyFileSync(blCompSrc, path.join(artDir, 'blender_3d_pump_composited.jpg'));

      // Strict check: 3d_moderngl on hybrid_local MUST still reject with 503 RENDERER_UNAVAILABLE!
      const p3 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-edits:propose`, {
        scene_id: 'scn_pump_bl', expected_revision: prj.data.revision,
        patch: [{ op: 'replace', path: '/renderer', value: '3d_moderngl' }],
      });
      const j3 = await req('POST', `/v1/projects/${prj.data.project_id}/scene-previews`, { proposal_token: p3.data.proposal_token, scope: 'isolated', request_id: 'bl_r3_strict' }, { 'idempotency-key': 'bl_r3_strict' });
      assert.equal(j3.status, 503);
      assert.equal(j3.data.error.code, 'RENDERER_UNAVAILABLE');
    } finally {
      inst.server.closeAllConnections?.();
      await inst.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('colab_bridge_full_translation_and_af_benchmark_dry_run', async () => {
    const shot = buildColabScene3DShot({
      scene_id: 'scn_p', duration_frames: 60,
      camera: { pos: [0, 1.8, 5], target: [0, 0, 0], fov: 45, keyframes: { fov: { keyframes: [{ frame: 0, value: 50 }, { frame: 59, value: 38 }] } } },
      lighting: { preset: 'studio_dark' },
      layers: [
        { layer_id: 'p1', type: 'object_3d', start_frame: 0, end_frame: 60, transform: { x: 0, y: 0, z: 0 }, object_3d: { kit: 'centrifugal_pump', material: 'brass', joint: { type: 'hinge', axis: [0, 0, 1], rpm: 90 }, cutaway: { enabled: true, start_frame: 10, end_frame: 50 } } },
        { layer_id: 'fl', type: 'particles', start_frame: 0, end_frame: 60, particles: { count: 40, speed: 1.5, size: 0.05 } },
      ],
    }, 30, 25);
    assert.equal(shot.dynamic.camera.length, 2);
    assert.equal(shot.kit_meta.spin.rpm, 90);
    assert.ok(shot.dynamic.cut.end > shot.dynamic.cut.start);
    assert.equal(shot.dynamic.flows.length, 1);

    const out = execFileSync('node', ['/data/spikes/studio-v5-staging/benchmarks/colab_gpu_af_benchmark.mjs'], { encoding: 'utf8' });
    const rep = JSON.parse(out);
    assert.equal(rep.mode, 'DRY_RUN_NO_CREDITS');
    assert.equal(rep.live_api_calls, 0);
    assert.equal(rep.runtimes_created, 0);
    assert.equal(rep.compute_units_consumed, 0);
    assert.equal(rep.cache_invalidation_plan.B_text_only_revision.plate_3d_cache_hit, true);
    assert.equal(rep.cache_invalidation_plan.C_camera_only_revision.plate_3d_cache_hit, false);
    assert.equal(rep.cache_invalidation_plan.D_audio_only_revision.plate_3d_cache_hit, true);
    assert.equal(rep.cache_invalidation_plan.F_cached_repeat.plate_3d_cache_hit, true);
  });

  test('real_edge_tts_narration_word_timestamps_and_ducking', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-tts-'));
    const bp = path.join(outDir, 'abundle.json');
    fs.writeFileSync(bp, JSON.stringify({
      fps: 25, total_frames: 150, library_dir: '/data/spikes/studio/library',
      output_wav: path.join(outDir, 'mix.wav'),
      output_qc: path.join(outDir, 'aqc.json'),
      audio_tracks: [
        { track_id: 'vo', kind: 'voiceover', tts_text: 'Video Studio V5 narrates directly from text with word timing.', voice_id: 'en-US-AndrewNeural', start_frame: 5, end_frame: 145, volume: 0.9, fade_in_frames: 3, fade_out_frames: 5 },
        { track_id: 'mus', kind: 'music', asset_src: 'synth:pad', start_frame: 0, end_frame: 150, volume: 0.35, fade_in_frames: 8, fade_out_frames: 12, duck_under: ['vo'], duck_db: -12 },
      ],
    }));
    const stdout = execFileSync(PY_GL, [AUDIO_PY, bp], { encoding: 'utf8', timeout: 120_000 });
    const qc = JSON.parse(stdout.trim());
    assert.equal(qc.has_audio, true);
    assert.deepEqual(qc.tts_generated_tracks, ['vo']);
    assert.ok(qc.sync_metadata.word_timestamp_count >= 5, `Expected >=5 word timestamps, got ${qc.sync_metadata.word_timestamp_count}`);
    assert.ok(qc.track_metrics.mus.duck_attenuation_db > 0.5, `Expected ducking attenuation > 0.5dB, got ${qc.track_metrics.mus.duck_attenuation_db}`);
    assert.equal(qc.clipping_detected, false);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('every_declared_animation_property_changes_rendered_pixels', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-animprop-'));
    const renderHash = (mutator, sceneMut = null) => {
      const layer = {
        layer_id: 'tgt', type: 'shape', shape_kind: 'rounded_rect', z_index: 5,
        start_frame: 0, end_frame: 6, width: 120, height: 60, corner_radius: 12,
        fill: '#38BDF8', stroke: '#FFFFFF', stroke_width: 2,
        transform: { x: 100, y: 80, z: 0, scale_x: 1, scale_y: 1, rotation_z: 0 },
        opacity: 1,
      };
      mutator(layer);
      const sc = {
        scene_id: 's0', duration_frames: 6, renderer: '2d', background_color: '#07111F',
        layers: [
          { layer_id: 'bgc', type: 'shape', shape_kind: 'rect', z_index: 1, start_frame: 0, end_frame: 6, width: 320, height: 180, fill: '#183654', transform: { x: 0, y: 0, z: 0 } },
          layer,
        ],
      };
      if (sceneMut) sceneMut(sc);
      const td = path.join(outDir, String(Math.random()).slice(2));
      fs.mkdirSync(td, { recursive: true });
      const bp = path.join(td, 'b.json');
      fs.writeFileSync(bp, JSON.stringify({ timeline: { schema_version: SCHEMA_VERSION, title: 'prop', width: 320, height: 180, fps: 12, seed: 1, color_space: 'rec709', scenes: [sc] }, output_dir: td }));
      execFileSync(PY_GL, [RENDER_PY, bp], { encoding: 'utf8' });
      const hashes = JSON.parse(fs.readFileSync(path.join(td, 'frame_hashes.json'), 'utf8')).hashes;
      return hashes[3];
    };
    const base = renderHash(() => {});
    const cases = {
      'transform.x': (l) => { l.transform.x = 150; },
      'transform.y': (l) => { l.transform.y = 110; },
      'scale_x': (l) => { l.transform.scale_x = 1.4; },
      'scale_y': (l) => { l.transform.scale_y = 0.6; },
      'rotation_z': (l) => { l.transform.rotation_z = 25; },
      'opacity': (l) => { l.opacity = 0.45; },
      'blur': (l) => { l.blur = 6; },
      'shadow': (l) => { l.shadow = { x: 10, y: 12, blur: 10, color: 'rgba(0,0,0,0.9)' }; },
      'blend_mode': (l) => { l.blend_mode = 'screen'; },
      'motion_path': (l) => { l.motion_path = { mode: 'bezier', points: [[10, 10, 0], [160, 120, 0], [200, 40, 0]], start_frame: 0, end_frame: 5 }; },
      'procedural': (l) => { l.procedural = [{ kind: 'wave', amplitude: 30, frequency: 1, axis: 'y' }]; },
      'parent_id': (l, sc) => {
        sc.layers.push({ layer_id: 'par', type: 'group', start_frame: 0, end_frame: 6, transform: { x: 40, y: 25, z: 0 } });
        l.parent_id = 'par';
      },
      'mask_layer_id': (l, sc) => {
        sc.layers.push({ layer_id: 'msk', type: 'mask', shape_kind: 'rect', width: 40, height: 40, fill: '#FFFFFF', start_frame: 0, end_frame: 6, transform: { x: 100, y: 80, z: 0 } });
        l.mask_layer_id = 'msk';
      },
      'camera.zoom': (_l, sc) => { sc.camera = { zoom: 1.35 }; },
    };
    const results = {};
    for (const [prop, fn] of Object.entries(cases)) {
      const h = renderHash(
        (l) => { if (fn.length < 2) fn(l); },
        (sc) => { if (fn.length >= 2) fn(sc.layers[1], sc); },
      );
      results[prop] = h !== base;
      assert.notEqual(h, base, `Property '${prop}' did NOT change rendered pixels!`);
    }
    // Text-specific: glow, letter_spacing, animation_mode
    const tBase = renderHash((l) => { Object.assign(l, { type: 'text', text: 'HELLO', color: '#FFFFFF', fill: '#0A192B', text_style: { font_size: 26, letter_spacing: 0, animation_mode: 'none' } }); });
    const tGlow = renderHash((l) => { Object.assign(l, { type: 'text', text: 'HELLO', color: '#FFFFFF', fill: '#0A192B', glow: { radius: 14, color: '#5EF0D2', intensity: 1.2 }, text_style: { font_size: 26, letter_spacing: 0, animation_mode: 'none' } }); });
    const tTrack = renderHash((l) => { Object.assign(l, { type: 'text', text: 'HELLO', color: '#FFFFFF', fill: '#0A192B', text_style: { font_size: 26, letter_spacing: 12, animation_mode: 'none' } }); });
    const tMode = renderHash((l) => { Object.assign(l, { type: 'text', text: 'HELLO', color: '#FFFFFF', fill: '#0A192B', text_style: { font_size: 26, letter_spacing: 0, animation_mode: 'typing', stagger_frames: 1 } }); });
    assert.notEqual(tGlow, tBase, 'glow did not change pixels');
    assert.notEqual(tTrack, tBase, 'letter_spacing did not change pixels');
    assert.notEqual(tMode, tBase, 'animation_mode did not change pixels');
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('cache_pruning_and_stale_temp_dir_cleanup', async () => {
    const { createV5Store } = await import('../../src/v5/store.js');
    const { saveVerifiedCache, pruneCache, cleanupStaleTempDirs } = await import('../../src/v5/cache.js');
    const ddir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-prune-'));
    const cdir = path.join(ddir, 'cache');
    const store = createV5Store({ dataDir: ddir });
    try {
      for (let i = 0; i < 4; i++) {
        const src = path.join(ddir, `src_${i}.bin`);
        fs.writeFileSync(src, Buffer.alloc(1024, i));
        saveVerifiedCache(store, cdir, { cacheKey: `ck_${i}`, kind: 'plate_3d', ext: '.bin', sourcePath: src });
      }
      const pRes = pruneCache(store, { maxEntries: 2, maxBytes: 100_000 });
      assert.equal(pRes.evicted, 2);
      assert.equal(pRes.remaining_entries, 2);
      assert.equal(store.getCacheEntry('ck_0'), null);
      assert.equal(store.getCacheEntry('ck_1'), null);
      assert.ok(store.getCacheEntry('ck_2'));
      assert.ok(store.getCacheEntry('ck_3'));

      const oldTmp = path.join(ddir, 'tmp_orphaned');
      fs.mkdirSync(oldTmp, { recursive: true });
      fs.writeFileSync(path.join(oldTmp, 'x'), '1');
      const past = new Date(Date.now() - 7200_000);
      fs.utimesSync(oldTmp, past, past);
      const removed = cleanupStaleTempDirs(ddir, 3600_000);
      assert.deepEqual(removed, ['tmp_orphaned']);
      assert.equal(fs.existsSync(oldTmp), false);
    } finally {
      store.close();
      fs.rmSync(ddir, { recursive: true, force: true });
    }
  });
});
