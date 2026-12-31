#!/usr/bin/env node
// Phase 6 / Phase 7 GPU Benchmark Suite (strictly --dry-run by default).
// Live mode requires BOTH STUDIO_ALLOW_REAL_GPU=1 AND --confirm-billable.
//
// Supports --only <test_a|test_b|test_c1|test_c2> and --out-dir <path>:
//   test_a  : 12s, 1080x1920, 30 FPS (360 frames) SaaS outreach motion graphics (fixed choreography, zero overlap)
//   test_b  : 10s, 1920x1080, 30 FPS (300 frames) True-3D centrifugal_pump (caches plate_3d.mp4 + segments_cache.tar)
//   test_c1 : Shift callout start_frame 45->51 on test_b -> reuses cached plate_3d.mp4 AND unchanged cached segments on Colab!
//   test_c2 : Change camera fov 48->38 on test_b -> cache miss, re-renders 3D pump on T4, diffs GPU frame hashes
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TimelineV5, SCHEMA_VERSION } from '../src/v5/schema.js';
import { validateTimelineSpec } from '../src/v5/validator.js';
import { computePlate3DKey, computeScene2DKey } from '../src/v5/cache.js';
import { renderV5TimelineOnColab, estimateRenderCost } from '../src/v5/colab_bridge.js';

const args = process.argv.slice(2);
const wantLive = args.includes('--live');
const confirmed = args.includes('--confirm-billable');
const onlyIdx = args.indexOf('--only');
const onlyTest = onlyIdx >= 0 ? args[onlyIdx + 1] : null;
const outDirIdx = args.indexOf('--out-dir');
const liveRoot = outDirIdx >= 0 ? args[outDirIdx + 1] : '/data/spikes/studio-v5-staging/staging_data/phase6_live';

if (wantLive && !(process.env.STUDIO_ALLOW_REAL_GPU === '1' && confirmed)) {
  console.error('Refusing --live run: requires explicit user approval, STUDIO_ALLOW_REAL_GPU=1, and --confirm-billable.');
  process.exit(2);
}

const dryRoot = '/data/spikes/studio-v5-staging/staging_data/phase6_dry_run';
const plateCacheDir = path.join(liveRoot, 'plate_cache');
const segmentCacheDir = path.join(liveRoot, 'segment_cache');

function ambientGlowLayers(prefix, dur) {
  return [
    {
      layer_id: `${prefix}_bg`,
      type: 'gradient',
      z_index: 0,
      start_frame: 0,
      end_frame: dur,
      gradient: { kind: 'linear', angle: 150, stops: [{ at: 0, color: '#061120' }, { at: 0.55, color: '#0C213D' }, { at: 1, color: '#08182C' }] },
    },
    {
      layer_id: `${prefix}_orb1`,
      type: 'shape',
      shape_kind: 'ellipse',
      z_index: 1,
      start_frame: 0,
      end_frame: dur,
      transform: { x: -120, y: 260 },
      width: 560,
      height: 560,
      fill: 'rgba(94,240,210,0.16)',
      blur: 72,
    },
    {
      layer_id: `${prefix}_orb2`,
      type: 'shape',
      shape_kind: 'ellipse',
      z_index: 1,
      start_frame: 0,
      end_frame: dur,
      transform: { x: 640, y: 980 },
      width: 580,
      height: 580,
      fill: 'rgba(72,140,255,0.18)',
      blur: 80,
    },
  ];
}

export function buildTestATimeline() {
  return TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: 'Phase 7 Test A — SaaS Cold Outreach Motion Graphics (Polished Choreography)',
    fps: 30,
    width: 1080,
    height: 1920,
    aspect_preset: '9:16',
    seed: 101,
    supersample: 1,
    segment_frames: 60,
    background_color: '#061120',
    scenes: [
      {
        scene_id: 'ta_s1_intro',
        name: 'Generic Email Intro',
        duration_frames: 60,
        renderer: '2d',
        background_color: '#061120',
        transition_out: { type: 'dissolve', duration_frames: 12 },
        layers: [
          ...ambientGlowLayers('ta1', 60),
          {
            layer_id: 'ta_hook_label',
            type: 'text',
            z_index: 12,
            start_frame: 4,
            end_frame: 60,
            transform: { x: 84, y: 260 },
            width: 912,
            text: 'Nobody replies to generic outreach.',
            color: '#F4F8FC',
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 58, align: 'center', max_width: 912, animation_mode: 'kinetic' },
          },
          {
            layer_id: 'ta_email_card',
            type: 'ui_email_composer',
            z_index: 5,
            start_frame: 0,
            end_frame: 60,
            transform: { x: 84, y: 520 },
            width: 912,
            height: 680,
            corner_radius: 36,
            glass: { enabled: true, blur_radius: 18, tint: 'rgba(14,28,48,0.68)', border_color: 'rgba(94,240,210,0.38)', border_width: 2 },
            shadow: { x: 0, y: 24, blur: 40, color: 'rgba(0,0,0,0.5)' },
            motion_blur: { enabled: true, shutter_angle: 180, samples: 3 },
            ui_props: { to: 'ops@apexlimo.example', subject: 'Quick question', body: 'Hi, I wanted to introduce our services.' },
            keyframes: {
              'transform.y': {
                keyframes: [
                  { frame: 0, value: 660, easing: { type: 'spring', stiffness: 220, damping: 20 } },
                  { frame: 20, value: 520 },
                ],
              },
            },
          },
        ],
      },
      {
        scene_id: 'ta_s2_research',
        name: 'Research Panel Highlight',
        duration_frames: 90,
        renderer: '2d',
        background_color: '#061120',
        transition_in: { type: 'dissolve', duration_frames: 12 },
        layers: [
          ...ambientGlowLayers('ta2', 90),
          {
            layer_id: 'ta_s2_kicker',
            type: 'text',
            z_index: 12,
            start_frame: 0,
            end_frame: 90,
            transform: { x: 84, y: 230 },
            width: 912,
            text: 'Find one real operational detail:',
            color: '#9CC8EB',
            text_style: { font_family: 'Inter', font_weight: 600, font_size: 40, align: 'center', max_width: 912 },
          },
          {
            layer_id: 'ta_panel',
            type: 'ui_research_panel',
            z_index: 5,
            start_frame: 0,
            end_frame: 90,
            transform: { x: 84, y: 400 },
            width: 912,
            height: 680,
            corner_radius: 32,
            glass: { enabled: true, blur_radius: 16, tint: 'rgba(13,29,48,0.72)', border_color: 'rgba(94,240,210,0.42)', border_width: 2 },
            ui_props: {
              title: 'Apex Executive Transfers',
              url: 'apexlimo.example',
              body: 'Reliable chauffeurs for corporate teams with 24/7 airport pickups across three terminals.',
              highlight_phrase: '24/7 airport pickups',
              highlight_start_frame: 20,
              highlight_sweep_frames: 16,
              highlight_color: '#5EF0D2',
            },
          },
          {
            layer_id: 'ta_shared_pill',
            object_id: 'obj_highlight_phrase',
            type: 'text',
            z_index: 20,
            start_frame: 30,
            end_frame: 90,
            transform: { x: 240, y: 960 },
            text: '24/7 airport pickups',
            color: '#06121F',
            fill: '#5EF0D2',
            corner_radius: 16,
            shadow: { x: 0, y: 12, blur: 24, color: 'rgba(94,240,210,0.35)' },
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 42 },
            keyframes: {
              'transform.y': { keyframes: [{ frame: 30, value: 840, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }, { frame: 68, value: 960 }] },
            },
          },
        ],
      },
      {
        scene_id: 'ta_s3_transfer',
        name: 'Shared-Object Transfer',
        duration_frames: 90,
        renderer: '2d',
        background_color: '#061120',
        layers: [
          ...ambientGlowLayers('ta3', 90),
          {
            layer_id: 'ta_source_mini',
            type: 'ui_research_panel',
            z_index: 4,
            start_frame: 0,
            end_frame: 90,
            transform: { x: 84, y: 210 },
            width: 912,
            height: 220,
            corner_radius: 26,
            glass: { enabled: true, blur_radius: 14, tint: 'rgba(13,29,48,0.68)', border_color: 'rgba(94,240,210,0.32)', border_width: 2 },
            ui_props: {
              title: 'Apex Executive Transfers',
              url: 'apexlimo.example',
              body: 'Source: 24/7 airport pickups',
              highlight_phrase: '24/7 airport pickups',
              highlight_start_frame: 0,
              highlight_sweep_frames: 1,
              highlight_color: '#5EF0D2',
            },
          },
          {
            layer_id: 'ta_ghost_email',
            type: 'ui_email_composer',
            z_index: 5,
            start_frame: 0,
            end_frame: 90,
            transform: { x: 84, y: 520 },
            width: 912,
            height: 700,
            corner_radius: 36,
            glass: { enabled: true, blur_radius: 16, tint: 'rgba(14,26,43,0.72)', border_color: 'rgba(94,240,210,0.35)', border_width: 2 },
            ui_props: { to: 'ops@apexlimo.example', subject: 'Late-night airport bookings', body: 'I noticed you offer' },
          },
          {
            layer_id: 'ta_shared_move',
            object_id: 'obj_highlight_phrase',
            type: 'text',
            z_index: 25,
            start_frame: 0,
            end_frame: 90,
            transform: { x: 240, y: 1080 },
            text: '24/7 airport pickups',
            color: '#06121F',
            fill: '#5EF0D2',
            corner_radius: 16,
            shadow: { x: 0, y: 12, blur: 24, color: 'rgba(94,240,210,0.35)' },
            motion_blur: { enabled: true, shutter_angle: 160, samples: 3 },
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 42 },
            // Arcs cleanly BELOW To:/Subject: (y: 520..730) and body intro (y: 785) -> lands in open body space at y: 900!
            motion_path: {
              points: [[240, 1080, 0], [420, 1010, 0], [210, 900, 0]],
              mode: 'catmull_rom',
              start_frame: 0,
              end_frame: 65,
              easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] },
            },
          },
        ],
      },
      {
        scene_id: 'ta_s4_personalized',
        name: 'Personalized Opener Reveal',
        duration_frames: 120,
        renderer: '2d',
        background_color: '#061120',
        layers: [
          ...ambientGlowLayers('ta4', 120),
          {
            layer_id: 'ta_s4_source',
            type: 'ui_research_panel',
            z_index: 4,
            start_frame: 0,
            end_frame: 120,
            transform: { x: 84, y: 210 },
            width: 912,
            height: 220,
            corner_radius: 26,
            glass: { enabled: true, blur_radius: 14, tint: 'rgba(13,29,48,0.68)', border_color: 'rgba(94,240,210,0.32)', border_width: 2 },
            ui_props: {
              title: 'Apex Executive Transfers',
              url: 'apexlimo.example',
              body: 'Source: 24/7 airport pickups',
              highlight_phrase: '24/7 airport pickups',
              highlight_start_frame: 0,
              highlight_sweep_frames: 1,
              highlight_color: '#5EF0D2',
            },
          },
          {
            layer_id: 'ta_final_email',
            type: 'ui_email_composer',
            z_index: 6,
            start_frame: 0,
            end_frame: 120,
            transform: { x: 84, y: 520 },
            width: 912,
            height: 700,
            corner_radius: 36,
            glass: { enabled: true, blur_radius: 18, tint: 'rgba(14,26,43,0.74)', border_color: 'rgba(94,240,210,0.45)', border_width: 2 },
            ui_props: {
              to: 'ops@apexlimo.example',
              subject: 'Late-night airport bookings',
              body: 'I noticed you offer 24/7 airport pickups. How do you manage late-night booking enquiries?',
            },
          },
          {
            layer_id: 'ta_cta_badge',
            type: 'ui_button',
            z_index: 15,
            start_frame: 24,
            end_frame: 120,
            transform: { x: 260, y: 1360 },
            width: 560,
            height: 96,
            fill: '#5EF0D2',
            color: '#06121F',
            shadow: { x: 0, y: 14, blur: 28, color: 'rgba(94,240,210,0.35)' },
            text: 'Reply Rate: 4.2x Higher',
            keyframes: {
              'transform.y': {
                keyframes: [
                  { frame: 24, value: 1440, easing: { type: 'spring', stiffness: 260, damping: 18 } },
                  { frame: 44, value: 1360 },
                ],
              },
            },
          },
        ],
      },
    ],
  });
}

export function buildTestBTimeline() {
  return TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: 'Phase 7 Test B — True 3D Centrifugal Pump Engineering Animation',
    fps: 30,
    width: 1920,
    height: 1080,
    aspect_preset: '16:9',
    seed: 202,
    segment_frames: 60,
    background_color: '#06111F',
    scenes: [
      {
        scene_id: 'tb_s1_pump3d',
        name: 'Centrifugal Pump Cutaway 3D',
        duration_frames: 300,
        renderer: '3d_moderngl',
        background_color: '#06111F',
        camera: {
          projection: 'perspective',
          fov: 48,
          pos: [0.0, 1.9, 5.4],
          target: [0.0, 0.2, 0.0],
          keyframes: {
            pos: {
              keyframes: [
                { frame: 0, value: [0.0, 1.9, 5.4], easing: { type: 'ease_in_out' } },
                { frame: 150, value: [4.2, 2.2, 3.6], easing: { type: 'ease_in_out' } },
                { frame: 299, value: [-3.8, 1.8, 4.0] },
              ],
            },
          },
        },
        lighting: { preset: 'studio_dark', key_intensity: 2.2, rim_intensity: 1.1, shadows: true, ao: true, reflections: true },
        layers: [
          {
            layer_id: 'tb_pump_kit',
            type: 'object_3d',
            z_index: 1,
            start_frame: 0,
            end_frame: 300,
            object_3d: {
              kit: 'centrifugal_pump',
              look: 'realistic',
              material: 'brushed_steel',
              metallic: 0.88,
              roughness: 0.26,
              joint: { type: 'hinge', axis: [0, 0, 1], rpm: 180 },
              cutaway: { enabled: true, plane_normal: [1, 0, 0], offset: 0.0, start_frame: 30, end_frame: 270 },
            },
          },
          {
            layer_id: 'tb_callout_impeller',
            type: 'text',
            z_index: 20,
            start_frame: 45,
            end_frame: 270,
            transform: { x: 110, y: 120 },
            width: 580,
            text: 'Centrifugal Impeller · 180 RPM',
            color: '#F4F8FC',
            fill: 'rgba(10,24,42,0.78)',
            stroke: '#5EF0D2',
            stroke_width: 2,
            corner_radius: 16,
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 36 },
          },
        ],
      },
    ],
  });
}


export function buildTestHiMrTimeline() {
  return TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: 'Phase 8 Hindi/Marathi Devanagari & GPU v3 Verification',
    fps: 30,
    width: 1080,
    height: 1920,
    aspect_preset: '9:16',
    seed: 308,
    segment_frames: 60,
    background_color: '#061120',
    scenes: [
      {
        scene_id: 'th_s1_multilingual',
        name: 'Hindi Marathi English Kinetic Typography',
        duration_frames: 120,
        renderer: '2d',
        background_color: '#061120',
        layers: [
          ...ambientGlowLayers('th', 120),
          {
            layer_id: 'th_kicker_en',
            type: 'text',
            z_index: 12,
            start_frame: 0,
            end_frame: 120,
            transform: { x: 84, y: 240 },
            width: 912,
            text: 'MULTILINGUAL DEVANAGARI · V5 GPU V3',
            color: '#5EF0D2',
            text_style: { font_family: 'Inter', font_weight: 700, font_size: 32, align: 'center', max_width: 912 },
          },
          {
            layer_id: 'th_glass_card',
            type: 'shape',
            z_index: 5,
            start_frame: 0,
            end_frame: 120,
            transform: { x: 72, y: 380 },
            width: 936,
            height: 980,
            fill: 'rgba(14,28,48,0.62)',
            stroke: 'rgba(94,240,210,0.42)',
            stroke_width: 2,
            corner_radius: 40,
            glass: { enabled: true, blur_radius: 18, tint: 'rgba(14,28,48,0.65)', border_color: 'rgba(94,240,210,0.42)', border_width: 2 },
            shadow: { x: 0, y: 24, blur: 40, color: 'rgba(0,0,0,0.5)' },
            keyframes: {
              'transform.y': {
                keyframes: [
                  { frame: 0, value: 470, easing: { type: 'spring', stiffness: 220, damping: 20 } },
                  { frame: 22, value: 380 },
                ],
              },
            },
          },
          {
            layer_id: 'th_hi_title',
            type: 'text',
            z_index: 14,
            start_frame: 6,
            end_frame: 120,
            transform: { x: 112, y: 470 },
            width: 856,
            text: 'नमस्ते प्रौद्योगिकी\nस्मार्ट एनिमेशन इंजन',
            color: '#F4F8FC',
            text_style: { font_family: 'Noto Sans Devanagari', font_weight: 700, font_size: 62, align: 'center', max_width: 856, line_height: 1.32, animation_mode: 'kinetic', language: 'hi' },
            shadow: { x: 0, y: 14, blur: 22, color: 'rgba(0,0,0,0.65)' },
            motion_blur: { enabled: true, shutter_angle: 180, samples: 4 },
            keyframes: {
              'transform.y': {
                keyframes: [
                  { frame: 6, value: 560, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } },
                  { frame: 36, value: 470, easing: { type: 'ease_in_out' } },
                  { frame: 119, value: 454 },
                ],
              },
            },
          },
          {
            layer_id: 'th_mr_title',
            type: 'text',
            z_index: 15,
            start_frame: 18,
            end_frame: 120,
            transform: { x: 112, y: 780 },
            width: 856,
            text: 'मराठी अभियांत्रिकी\nअचूक गतीशास्त्र व प्रकाशयोजना',
            color: '#5EF0D2',
            text_style: { font_family: 'Noto Sans Devanagari', font_weight: 700, font_size: 50, align: 'center', max_width: 856, line_height: 1.34, animation_mode: 'kinetic', language: 'mr' },
            glow: { radius: 16, color: '#5EF0D2', opacity: 0.45 },
            keyframes: {
              'transform.x': {
                keyframes: [
                  { frame: 18, value: 52, easing: { type: 'spring', stiffness: 210, damping: 18 } },
                  { frame: 48, value: 112 },
                ],
              },
            },
          },
          {
            layer_id: 'th_en_footer',
            type: 'text',
            z_index: 16,
            start_frame: 30,
            end_frame: 120,
            transform: { x: 112, y: 1100 },
            width: 856,
            text: 'HarfBuzz / libraqm shaped · GlyphAtlas cached\nZero split conjuncts or matras',
            color: '#B8D4EE',
            text_style: { font_family: 'Inter', font_weight: 600, font_size: 32, align: 'center', max_width: 856, line_height: 1.35 },
          },
        ],
      },
    ],
  });
}

function compareFrameHashes(baseHashes, candHashes) {
  const n = Math.max(baseHashes.length, candHashes.length);
  let identical = 0;
  const changed = [];
  for (let i = 0; i < n; i += 1) {
    if (baseHashes[i] && baseHashes[i] === candHashes[i]) identical += 1;
    else changed.push(i);
  }
  const ranges = [];
  for (const idx of changed) {
    const last = ranges.at(-1);
    if (last && idx === last[1] + 1) last[1] = idx;
    else ranges.push([idx, idx]);
  }
  return {
    compared_frames: n,
    identical_frames: identical,
    changed_frames: changed.length,
    changed_ranges: ranges,
    unchanged_ratio: n > 0 ? Number((identical / n).toFixed(4)) : 1,
  };
}

async function runDry() {
  fs.mkdirSync(dryRoot, { recursive: true });
  const tlA = buildTestATimeline();
  const tlB = buildTestBTimeline();
  const valA = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tlA }, { requireExistingAssets: false });
  const valB = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tlB }, { requireExistingAssets: false });
  const tlHiMr = buildTestHiMrTimeline();
  const valHM = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tlHiMr }, { requireExistingAssets: false });
  if (!valHM.valid) throw new Error(`test_hi_mr validation failed: ${JSON.stringify(valHM.issues)}`);
  if (!valA.valid || !valB.valid) {
    throw new Error(`Benchmark timeline validation failed: A=${JSON.stringify(valA.issues)} B=${JSON.stringify(valB.issues)}`);
  }

  const tlBTextEdited = structuredClone(tlB);
  tlBTextEdited.scenes[0].layers.find((l) => l.layer_id === 'tb_callout_impeller').start_frame = 51;
  const plateKeyBefore = computePlate3DKey({ timeline: tlB, scene: tlB.scenes[0], rendererVersion: 'moderngl-5.13.0' });
  const plateKeyAfterText = computePlate3DKey({ timeline: tlBTextEdited, scene: tlBTextEdited.scenes[0], rendererVersion: 'moderngl-5.13.0' });

  const tlBCamEdited = structuredClone(tlB);
  tlBCamEdited.scenes[0].camera.fov = 38;
  const plateKeyAfterCam = computePlate3DKey({ timeline: tlBCamEdited, scene: tlBCamEdited.scenes[0], rendererVersion: 'moderngl-5.13.0' });

  const tlATextEdited = structuredClone(tlA);
  tlATextEdited.scenes[0].layers.find((l) => l.layer_id === 'ta_hook_label').start_frame = 12;
  const s1Before = computeScene2DKey({ timeline: tlA, scene: tlA.scenes[0] });
  const s1After = computeScene2DKey({ timeline: tlATextEdited, scene: tlATextEdited.scenes[0] });
  const s2Before = computeScene2DKey({ timeline: tlA, scene: tlA.scenes[1] });
  const s2After = computeScene2DKey({ timeline: tlATextEdited, scene: tlATextEdited.scenes[1] });

  const dryA = await renderV5TimelineOnColab({ timeline: tlA, workDir: path.join(dryRoot, 'test_a'), gpu: 'T4', qualityMode: 'preview', dryRun: true });
  const dryB = await renderV5TimelineOnColab({ timeline: tlB, workDir: path.join(dryRoot, 'test_b'), gpu: 'T4', qualityMode: 'preview', dryRun: true });
  const dryC1 = await renderV5TimelineOnColab({ timeline: tlBTextEdited, workDir: path.join(dryRoot, 'test_c1'), gpu: 'T4', qualityMode: 'preview', dryRun: true });
  const dryC2 = await renderV5TimelineOnColab({ timeline: tlBCamEdited, workDir: path.join(dryRoot, 'test_c2'), gpu: 'T4', qualityMode: 'preview', dryRun: true });

  const estA = estimateRenderCost({ timeline: tlA, gpu: 'T4', mode: 'preview' });
  const estB = estimateRenderCost({ timeline: tlB, gpu: 'T4', mode: 'preview' });
  const estC2 = estimateRenderCost({ timeline: tlBCamEdited, gpu: 'T4', mode: 'preview' });

  const report = {
    mode: 'dry_run',
    live_api_calls: 0,
    compute_units_consumed: 0,
    generated_at: new Date().toISOString(),
    tests: {
      test_a_saas_outreach: { valid: valA.valid, frames: 360, size: [1080, 1920], fps: 30, dry_run_status: dryA.status || 'ok', board_summary: dryA.board_summary, cost_estimate: estA },
      test_b_pump_3d: { valid: valB.valid, frames: 300, size: [1920, 1080], fps: 30, dry_run_status: dryB.status || 'ok', board_summary: dryB.board_summary, cost_estimate: estB },
      test_c_incremental: {
        plate_3d_reused_on_text_edit: plateKeyBefore === plateKeyAfterText,
        plate_3d_invalidated_on_camera_edit: plateKeyBefore !== plateKeyAfterCam,
        scene_2d_s1_invalidated_on_text_edit: s1Before !== s1After,
        scene_2d_s2_unaffected_on_s1_edit: s2Before === s2After,
        keys: { plateKeyBefore, plateKeyAfterText, plateKeyAfterCam },
        dry_run_c1_status: dryC1.status || 'ok',
        dry_run_c2_status: dryC2.status || 'ok',
        cost_estimate_c2: estC2,
      },
    },
    total_estimated_cu_all_three: Number((estA.estimated_compute_units + estB.estimated_compute_units + estC2.estimated_compute_units).toFixed(5)),
    total_estimated_seconds_all_three: Number((estA.estimated_total_seconds + estB.estimated_total_seconds + estC2.estimated_total_seconds).toFixed(2)),
    billing_note: 'All CU numbers are reference estimates only (T4 ~1.96 CU/hr). Zero live Colab GPU calls made.',
  };

  fs.writeFileSync('/data/spikes/studio-v5-staging/staging_data/phase6_dry_run_report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

async function runLiveSingle(name) {
  fs.mkdirSync(liveRoot, { recursive: true });
  fs.mkdirSync(plateCacheDir, { recursive: true });
  fs.mkdirSync(segmentCacheDir, { recursive: true });
  const tlA = buildTestATimeline();
  const tlB = buildTestBTimeline();
  const tlBTextEdited = structuredClone(tlB);
  tlBTextEdited.scenes[0].layers.find((l) => l.layer_id === 'tb_callout_impeller').start_frame = 51;
  const tlBCamEdited = structuredClone(tlB);
  tlBCamEdited.scenes[0].camera.fov = 38;

  const plateKeyB = computePlate3DKey({ timeline: tlB, scene: tlB.scenes[0], rendererVersion: 'moderngl-5.13.0' });
  const plateKeyC1 = computePlate3DKey({ timeline: tlBTextEdited, scene: tlBTextEdited.scenes[0], rendererVersion: 'moderngl-5.13.0' });
  const plateKeyC2 = computePlate3DKey({ timeline: tlBCamEdited, scene: tlBCamEdited.scenes[0], rendererVersion: 'moderngl-5.13.0' });
  const cachedPlateB = path.join(plateCacheDir, `${plateKeyB}.mp4`);

  let timeline;
  let preRenderedPlates = {};
  let preRenderedSegmentFiles = {};
  let extraMeta = {};

  if (name === 'test_a') {
    timeline = tlA;
  } else if (name === 'test_b') {
    timeline = tlB;
    extraMeta = { plate_cache_key: plateKeyB };
  } else if (name === 'test_c1') {
    if (plateKeyC1 !== plateKeyB) throw new Error('Expected identical 3D plate key for text-only edit');
    if (!fs.existsSync(cachedPlateB)) throw new Error(`Cached plate_3d.mp4 missing for test_c1: ${cachedPlateB}`);
    timeline = tlBTextEdited;
    preRenderedPlates = { tb_s1_pump3d: cachedPlateB };
    // Load all cached segments from Test B for real Colab dirty-segment reuse!
    for (const ent of fs.readdirSync(segmentCacheDir)) {
      if (ent.startsWith('seg_') && ent.endsWith('.mp4')) {
        const skey = ent.slice(0, -4);
        const mp4p = path.join(segmentCacheDir, ent);
        const jp = path.join(segmentCacheDir, `${skey}.json`);
        if (fs.existsSync(jp)) preRenderedSegmentFiles[skey] = mp4p;
      }
    }
    extraMeta = {
      plate_cache_key: plateKeyC1,
      plate_cache_hit: true,
      pre_rendered_segments_supplied: Object.keys(preRenderedSegmentFiles).length,
      edit: 'tb_callout_impeller.start_frame: 45 -> 51',
    };
  } else if (name === 'test_c2') {
    if (plateKeyC2 === plateKeyB) throw new Error('Expected invalidated 3D plate key for camera.fov edit');
    timeline = tlBCamEdited;
    extraMeta = { plate_cache_key_before: plateKeyB, plate_cache_key_after: plateKeyC2, plate_cache_hit: false, edit: 'camera.fov: 48 -> 38' };
  } else if (name === 'test_hi_mr') {
    const tlHiMr = buildTestHiMrTimeline();
    const valHM = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tlHiMr }, { requireExistingAssets: false });
    if (!valHM.valid) throw new Error(`test_hi_mr validation failed: ${JSON.stringify(valHM.issues)}`);
    timeline = tlHiMr;
    extraMeta = { scripts: ['hi', 'mr', 'en'], expected_devanagari_samples: ['नमस्ते प्रौद्योगिकी', 'मराठी अभियांत्रिकी', 'अचूक गतीशास्त्र'] };
  } else {
    throw new Error(`Unknown --only target: ${name}`);
  }

  const workDir = path.join(liveRoot, `${name}_work`);
  fs.rmSync(workDir, { recursive: true, force: true });
  const res = await renderV5TimelineOnColab({
    timeline,
    workDir,
    gpu: 'T4',
    qualityMode: 'preview',
    allowRealGpu: true,
    dryRun: false,
    timeoutSeconds: 600,
    preRenderedPlates,
    preRenderedSegmentFiles,
  });

  const dstMp4 = path.join(liveRoot, `${name}.mp4`);
  fs.copyFileSync(res.master_mp4, dstMp4);
  let dstSb = null;
  if (res.storyboard_jpg && fs.existsSync(res.storyboard_jpg)) {
    dstSb = path.join(liveRoot, `${name}_storyboard.jpg`);
    fs.copyFileSync(res.storyboard_jpg, dstSb);
  }
  if (name === 'test_b' && res.plate_3d_mp4 && fs.existsSync(res.plate_3d_mp4)) {
    fs.copyFileSync(res.plate_3d_mp4, cachedPlateB);
  }
  let extractedSegments = 0;
  if (name === 'test_b' && res.segments_cache_tar && fs.existsSync(res.segments_cache_tar)) {
    fs.rmSync(segmentCacheDir, { recursive: true, force: true });
    fs.mkdirSync(segmentCacheDir, { recursive: true });
    execFileSync('tar', ['-xf', res.segments_cache_tar, '-C', segmentCacheDir]);
    extractedSegments = fs.readdirSync(segmentCacheDir).filter((f) => f.endsWith('.mp4')).length;
  }

  const hashes = res.v5_frame_hashes?.hashes || [];
  let frameDiffVsB = null;
  const bHashesPath = path.join(liveRoot, 'test_b_hashes.json');
  fs.writeFileSync(path.join(liveRoot, `${name}_hashes.json`), JSON.stringify({ frame_count: hashes.length, hashes }));
  if ((name === 'test_c1' || name === 'test_c2') && fs.existsSync(bHashesPath)) {
    const bHashes = JSON.parse(fs.readFileSync(bHashesPath, 'utf8')).hashes || [];
    frameDiffVsB = compareFrameHashes(bHashes, hashes);
  }

  const outReport = {
    test: name,
    mode: 'live_t4_gpu',
    out_dir: liveRoot,
    ...extraMeta,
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
    plate_3d_cached: name === 'test_b' ? fs.existsSync(cachedPlateB) : null,
    segments_cache_extracted: name === 'test_b' ? extractedSegments : null,
    actual_renderer: res.actual_renderer,
    acceleration_backend: res.acceleration_backend,
    v5_qc: res.v5_qc,
    v5_tracks: res.v5_tracks,
    segment_manifest: res.segment_manifest,
    timing: {
      setup_time_s: res.performance_report?.setup_time_s,
      render_time_s: res.performance_report?.render_time_s,
      render_fps: res.performance_report?.render_fps,
      mix_mux_time_s: res.performance_report?.mix_mux_time_s,
      qc_time_s: res.performance_report?.qc_time_s,
      transfer_and_verify_time_s: res.performance_report?.transfer_and_verify_time_s,
      total_elapsed_s: res.performance_report?.total_elapsed_s,
    },
    gpu_telemetry: res.performance_report?.gpu_telemetry,
    cost_estimate: res.cost_estimate,
    frame_diff_vs_test_b: frameDiffVsB,
  };

  fs.writeFileSync(path.join(liveRoot, `${name}_report.json`), JSON.stringify(outReport, null, 2));
  console.log(JSON.stringify(outReport, null, 2));
}

async function main() {
  if (!wantLive) {
    await runDry();
    return;
  }
  const targets = onlyTest ? [onlyTest] : ['test_a', 'test_b', 'test_c1', 'test_c2'];
  for (const t of targets) {
    await runLiveSingle(t);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
