#!/usr/bin/env node
import { buildShowcaseAV10 } from './phase10_showcase_a.mjs';
// Phase 9 Premium Showcase Projects (strictly --dry-run by default; zero live GPU calls):
//   A: 12s SaaS Product Launch Ad (1080x1920, 30 FPS, 360f)
//   B: 12s True-3D Mechanical Engineering Explainer (1920x1080, 30 FPS, 360f)
//   C: 8s Cinematic Multilingual Documentary (1080x1920, 30 FPS, 240f)
import fs from 'node:fs';
import path from 'node:path';
import { TimelineV5, SCHEMA_VERSION } from '../src/v5/schema.js';
import { validateTimelineSpec } from '../src/v5/validator.js';
import { renderV5TimelineOnColab, estimateRenderCost } from '../src/v5/colab_bridge.js';

function ambientBg(prefix, dur, cTop = '#05101F', cMid = '#0B2340', cBot = '#07172B', o1 = 'rgba(94,240,210,0.16)', o2 = 'rgba(72,140,255,0.18)') {
  return [
    {
      layer_id: `${prefix}_bg_grad`,
      type: 'gradient',
      z_index: 0,
      start_frame: 0,
      end_frame: dur,
      gradient: { kind: 'linear', angle: 145, stops: [{ at: 0, color: cTop }, { at: 0.52, color: cMid }, { at: 1, color: cBot }] },
    },
    {
      layer_id: `${prefix}_orb_a`,
      type: 'shape',
      shape_kind: 'ellipse',
      z_index: 1,
      start_frame: 0,
      end_frame: dur,
      transform: { x: -130, y: 240, z: -0.4 },
      width: 560,
      height: 560,
      fill: o1,
      blur: 72,
    },
    {
      layer_id: `${prefix}_orb_b`,
      type: 'shape',
      shape_kind: 'ellipse',
      z_index: 1,
      start_frame: 0,
      end_frame: dur,
      transform: { x: 650, y: 1020, z: -0.3 },
      width: 600,
      height: 600,
      fill: o2,
      blur: 78,
    },
  ];
}

export function buildShowcaseA() {
  return buildShowcaseAV10({ useTtsVo: true });
}

export function buildShowcaseB() {
  return TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: 'Phase 9 Showcase B — True 3D Mechanical Engineering Explainer',
    fps: 30,
    width: 1920,
    height: 1080,
    aspect_preset: '16:9',
    seed: 902,
    segment_frames: 60,
    background_color: '#05111E',
    scenes: [
      {
        scene_id: 'sb_s1_mech_3d',
        name: 'Centrifugal Pump Cutaway + Socket Callouts',
        duration_frames: 360,
        renderer: '3d_moderngl',
        background_color: '#05111E',
        camera: {
          projection: 'perspective',
          fov: 46,
          pos: [0.0, 1.9, 5.5],
          target: [0.0, 0.2, 0.0],
          keyframes: {
            pos: {
              keyframes: [
                { frame: 0, value: [0.0, 1.9, 5.5], easing: { type: 'ease_in_out' } },
                { frame: 180, value: [4.2, 2.3, 3.8], easing: { type: 'ease_in_out' } },
                { frame: 359, value: [-3.9, 1.9, 4.1] },
              ],
            },
          },
        },
        lighting: { preset: 'studio_dark', key_intensity: 2.3, rim_intensity: 1.2, shadows: true, ao: true, reflections: true },
        post_grade: {
          enabled: true,
          lut_preset: 'cinematic_teal_orange',
          lut_strength: 0.35,
          aces_tonemap: true,
          vignette: 0.2,
        },
        layers: [
          {
            layer_id: 'sb_pump_kit',
            type: 'object_3d',
            z_index: 1,
            start_frame: 0,
            end_frame: 360,
            object_3d: {
              kit: 'centrifugal_pump',
              look: 'realistic',
              material: 'brushed_steel',
              metallic: 0.9,
              roughness: 0.24,
              explode_factor: 0,
              explode_keyframes: {
                keyframes: [
                  { frame: 0, value: 0 },
                  { frame: 60, value: 0.65, easing: { type: 'ease_out' } },
                  { frame: 140, value: 0, easing: { type: 'ease_in_out' } },
                ],
              },
              cutaway: { enabled: true, plane_normal: [1, 0, 0], offset: 0.0, start_frame: 120, end_frame: 320 },
              cutaway_hatch_color: '#F59E0B',
              joint: { type: 'hinge', axis: [0, 0, 1], rpm: 180 },
              anchors: { impeller_hub: [0.0, 0.2, 0.0], discharge_outlet: [0.95, 1.35, 0.0] },
            },
          },
          {
            layer_id: 'sb_callout_hub',
            type: 'text',
            z_index: 20,
            start_frame: 40,
            end_frame: 320,
            transform: { x: 140, y: 120 },
            width: 470,
            height: 74,
            text: 'Impeller · 180 RPM',
            color: '#F4F8FC',
            fill: 'rgba(10,24,42,0.82)',
            stroke: '#5EF0D2',
            stroke_width: 2,
            corner_radius: 16,
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 30, align: 'center' },
            anchor_3d: { anchor_name: 'impeller_hub', offset_x: 190, offset_y: -170, hide_when_occluded: true, draw_leader: true, leader_color: '#5EF0D2', leader_width: 3 },
          },
          {
            layer_id: 'sb_telemetry_title',
            type: 'rich_text',
            z_index: 18,
            start_frame: 10,
            end_frame: 350,
            transform: { x: 110, y: 82 },
            width: 820,
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 34, align: 'left' },
            rich_spans: [
              { text: 'CENTRIFUGAL PUMP  ', color: '#F4F8FC' },
              { text: 'CUTAWAY 3D', color: '#06121F', highlight_color: '#F59E0B', highlight_padding: 10, highlight_radius: 8, highlight_progress: 1 },
            ],
          },
          {
            layer_id: 'sb_flow_chart',
            type: 'ui_chart',
            z_index: 18,
            start_frame: 90,
            end_frame: 350,
            transform: { x: 1380, y: 720 },
            width: 440,
            height: 250,
            corner_radius: 22,
            glass: { enabled: true, blur_radius: 14, tint: 'rgba(10,24,42,0.72)', border_color: 'rgba(94,240,210,0.38)', border_width: 2 },
            ui_props: { title: 'Head vs Flow (m³/h)', values: [0.35, 0.55, 0.72, 0.88, 0.96, 0.92] },
          },
        ],
      },
    ],
  });
}

export function buildShowcaseC() {
  return TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: 'Phase 9 Showcase C — Cinematic Multilingual Documentary',
    fps: 30,
    width: 1080,
    height: 1920,
    aspect_preset: '9:16',
    seed: 903,
    segment_frames: 60,
    background_color: '#0B131E',
    scenes: [
      {
        scene_id: 'sc_s1_maritime_doc',
        name: 'Indian Ocean Route & Devanagari Chapters',
        duration_frames: 240,
        renderer: '2d',
        background_color: '#0B131E',
        camera: {
          parallax_strength: 0.9,
          handheld_shake: { enabled: true, amplitude_px: 4.5, frequency_hz: 1.1, seed: 19 },
          pos: [0, 0, 5],
          keyframes: {
            pos: {
              keyframes: [
                { frame: 0, value: [-0.8, -0.4, 5], easing: { type: 'ease_in_out' } },
                { frame: 239, value: [0.8, 0.4, 5] },
              ],
            },
          },
        },
        post_grade: {
          enabled: true,
          lut_preset: 'kodak_2383',
          lut_strength: 0.68,
          aces_tonemap: true,
          halation: 0.2,
          chromatic_aberration: 1.1,
          film_grain: 0.028,
          vignette: 0.34,
        },
        layers: [
          ...ambientBg('sc1', 240, '#09121F', '#14273D', '#0A1624', 'rgba(245,178,78,0.16)', 'rgba(94,240,210,0.14)'),
          {
            layer_id: 'sc1_archival_card',
            type: 'shape',
            z_index: 4,
            start_frame: 0,
            end_frame: 240,
            transform: { x: 84, y: 420, z: 0.2 },
            width: 912,
            height: 980,
            fill: '#182433',
            stroke: 'rgba(245,178,78,0.45)',
            stroke_width: 2,
            corner_radius: 36,
            paper_texture: { enabled: true, intensity: 0.22, warm_tint: '#E8DEC8' },
            shadow: { x: 0, y: 26, blur: 44, color: 'rgba(0,0,0,0.58)' },
          },
          {
            layer_id: 'sc1_route',
            type: 'vector_path',
            z_index: 14,
            start_frame: 10,
            end_frame: 240,
            transform: { x: 0, y: 0, z: 0.45 },
            svg_path: 'M 180 1180 Q 430 960 620 1010 T 880 760',
            stroke: '#F5B24E',
            stroke_width: 6,
            route_style: {
              dash_length: 22,
              dash_gap: 14,
              dash_offset: 0,
              arrow_head: true,
              arrow_size: 20,
              marker_progress: 0,
              marker_kind: 'vessel',
              marker_color: '#5EF0D2',
              glow_width: 18,
            },
            keyframes: {
              'route_style.dash_offset': { keyframes: [{ frame: 10, value: 0 }, { frame: 239, value: 420 }] },
              'route_style.marker_progress': { keyframes: [{ frame: 10, value: 0 }, { frame: 225, value: 1, easing: { type: 'ease_in_out' } }] },
            },
          },
          {
            layer_id: 'sc1_kicker',
            type: 'text',
            z_index: 18,
            start_frame: 0,
            end_frame: 240,
            transform: { x: 84, y: 210, z: 0.3 },
            width: 912,
            text: 'MARITIME CHRONICLES · 1947–2026',
            color: '#F5B24E',
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 30, align: 'center', max_width: 912 },
          },
          {
            layer_id: 'sc1_hi_heading',
            type: 'rich_text',
            z_index: 20,
            start_frame: 12,
            end_frame: 240,
            transform: { x: 112, y: 490, z: 0.5 },
            width: 856,
            text_style: { font_family: 'Noto Sans Devanagari', font_weight: 700, font_size: 56, align: 'center', max_width: 856, line_height: 1.38, language: 'hi' },
            rich_spans: [
              { text: 'हिंद महासागर के ', color: '#F4F8FC' },
              { text: 'व्यापारिक मार्ग', color: '#0B131E', highlight_color: '#F5B24E', highlight_padding: 12, highlight_radius: 10, highlight_progress: 0 },
            ],
            keyframes: {
              'rich_span.1.highlight_progress': { keyframes: [{ frame: 18, value: 0 }, { frame: 48, value: 1, easing: { type: 'ease_out' } }] },
            },
          },
          {
            layer_id: 'sc1_mr_caption',
            type: 'rich_text',
            z_index: 20,
            start_frame: 36,
            end_frame: 240,
            transform: { x: 112, y: 1255, z: 0.4 },
            width: 856,
            text_style: { font_family: 'Noto Sans Devanagari', font_weight: 700, font_size: 42, align: 'center', max_width: 856, line_height: 1.36, language: 'mr' },
            rich_spans: [
              { text: 'मराठी सागरी अभियांत्रिकी', color: '#5EF0D2' },
              { text: '  ·  ', color: '#F5B24E' },
              { text: 'मुंबई ते कोची', color: '#F4F8FC', underline_color: '#F5B24E', underline_progress: 0, underline_width: 5 },
            ],
            keyframes: {
              'rich_span.2.underline_progress': { keyframes: [{ frame: 44, value: 0 }, { frame: 80, value: 1 }] },
            },
          },
        ],
      },
    ],
  });
}

async function runLiveShowcase(name, liveRoot) {
  const map = {
    showcase_a: buildShowcaseA,
    showcase_b: buildShowcaseB,
    showcase_c: buildShowcaseC,
  };
  if (!map[name]) throw new Error(`Unknown --only target: ${name}`);
  const tl = map[name]();
  const val = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tl }, { requireExistingAssets: false });
  if (!val.valid) throw new Error(`${name} validation failed: ${JSON.stringify(val.issues)}`);

  fs.mkdirSync(liveRoot, { recursive: true });
  const tlPath = path.join(liveRoot, `${name}_timeline.json`);
  fs.writeFileSync(tlPath, JSON.stringify(tl, null, 2));

  const workDir = path.join(liveRoot, `${name}_work`);
  fs.rmSync(workDir, { recursive: true, force: true });
  const res = await renderV5TimelineOnColab({
    timeline: tl,
    workDir,
    gpu: 'T4',
    qualityMode: 'preview',
    allowRealGpu: true,
    dryRun: false,
    timeoutSeconds: 600,
  });

  const dstMp4 = path.join(liveRoot, `${name}.mp4`);
  fs.copyFileSync(res.master_mp4, dstMp4);
  let dstSb = null;
  if (res.storyboard_jpg && fs.existsSync(res.storyboard_jpg)) {
    dstSb = path.join(liveRoot, `${name}_storyboard.jpg`);
    fs.copyFileSync(res.storyboard_jpg, dstSb);
  }
  const rep = {
    showcase: name,
    mode: 'live_t4_gpu',
    out_dir: liveRoot,
    timeline_json: tlPath,
    job_id: res.performance_report?.job_id,
    gpu_name: res.gpu_device,
    egl_vendor: res.performance_report?.egl_vendor,
    egl_renderer: res.performance_report?.egl_renderer,
    egl_version: res.performance_report?.egl_version,
    hardware_accelerated: res.performance_report?.hardware_accelerated,
    runtime_deleted_verified: res.performance_report?.output_verification?.runtime_deleted_verified,
    local_sha256_verified: res.performance_report?.output_verification?.local_sha256_verified,
    local_output_sha256: res.performance_report?.output_verification?.local_output_sha256,
    decode_check_passed: res.performance_report?.output_verification?.decode_check_passed,
    frame_count: res.performance_report?.output_verification?.frame_count,
    master_mp4: dstMp4,
    master_mp4_bytes: fs.statSync(dstMp4).size,
    storyboard_jpg: dstSb,
    actual_renderer: res.actual_renderer,
    acceleration_backend: res.acceleration_backend,
    layout_audit: val.layout_audit,
    v5_qc: res.v5_qc,
    v5_tracks: res.v5_tracks,
    timing: {
      setup_time_s: res.performance_report?.setup_time_s,
      render_time_s: res.performance_report?.render_time_s,
      render_fps: res.performance_report?.render_fps,
      mix_mux_time_s: res.performance_report?.mix_mux_time_s,
      qc_time_s: res.performance_report?.qc_time_s,
      transfer_and_verify_time_s: res.performance_report?.transfer_and_verify_time_s,
    },
    gpu_telemetry: res.performance_report?.gpu_telemetry,
    cost_estimate: res.cost_estimate,
  };
  fs.writeFileSync(path.join(liveRoot, `${name}_report.json`), JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  const wantLive = args.includes('--live');
  if (wantLive) {
    if (process.env.STUDIO_ALLOW_REAL_GPU !== '1' || !args.includes('--confirm-billable')) {
      console.error('Refusing --live run: requires explicit approval, STUDIO_ALLOW_REAL_GPU=1, and --confirm-billable.');
      process.exit(2);
    }
    const oi = args.indexOf('--only');
    const di = args.indexOf('--out-dir');
    const only = oi >= 0 ? args[oi + 1] : null;
    const liveRoot = di >= 0 ? args[di + 1] : '/data/spikes/studio-v5-staging/staging_data/phase9_live';
    const targets = only ? [only] : ['showcase_a', 'showcase_b', 'showcase_c'];
    for (const t of targets) {
      await runLiveShowcase(t, liveRoot);
    }
    return;
  }
  const outRoot = '/data/spikes/studio-v5-staging/staging_data/phase9_dry_run';
  fs.mkdirSync(outRoot, { recursive: true });
  const items = [
    ['showcase_a_saas', buildShowcaseA()],
    ['showcase_b_mech_3d', buildShowcaseB()],
    ['showcase_c_doc_multilingual', buildShowcaseC()],
  ];
  const results = {};
  for (const [name, tl] of items) {
    const val = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tl }, { requireExistingAssets: false });
    const dry = await renderV5TimelineOnColab({ timeline: tl, workDir: path.join(outRoot, name), gpu: 'T4', qualityMode: 'preview', dryRun: true });
    const est = estimateRenderCost({ timeline: tl, gpu: 'T4', qualityMode: 'preview' });
    results[name] = {
      valid: val.valid,
      issues: val.issues,
      layout_audit: val.layout_audit,
      requested_renderer: val.requested_renderer,
      scene_mix: val.scene_mix,
      dry_run_status: dry.status || 'ok',
      board_summary: dry.board_summary,
      cost_estimate: est,
    };
  }
  const rep = {
    mode: 'dry_run_only',
    live_api_calls: 0,
    total_estimated_cu: Number(Object.values(results).reduce((a, r) => a + r.cost_estimate.estimated_compute_units, 0).toFixed(5)),
    total_estimated_seconds: Number(Object.values(results).reduce((a, r) => a + r.cost_estimate.estimated_total_seconds, 0).toFixed(2)),
    showcases: results,
  };
  fs.writeFileSync('/data/spikes/studio-v5-staging/staging_data/phase9_showcases_dry_run.json', JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
