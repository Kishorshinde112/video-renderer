#!/usr/bin/env node
// Phase 11.1 — Six Completely Distinct Universal Creative Benchmarks (Full-HD 30 FPS, 100% declarative TimelineV5).
// All visual fixes use reusable engine/schema capabilities — zero hardcoded benchmark hacks!
import fs from 'node:fs';
import path from 'node:path';
import { validateTimelineSpec } from '../src/v5/validator.js';
import { buildShowcaseAV10 } from './phase10_showcase_a.mjs';
import { buildV5UnifiedColabBoard, estimateRenderCost, preparePortableAudioBundle } from '../src/v5/colab_bridge.js';

export function buildBenchmarkA_SaaS() {
  // Exact Phase 10.1 core story (1080x1920, 30 FPS, 360f, 12.0s) enhanced declaratively for mobile legibility & CTA clarity.
  const tl = buildShowcaseAV10({ useTtsVo: true });
  const sc = tl.scenes?.[0];
  if (sc?.layers) {
    for (const ly of sc.layers) {
      if (ly.layer_id === 'sa10_signal_pill' || ly.layer_id === 'b2_headline') ly.allow_overlap = true;
      if (ly.type === 'text' && ly.text_style) {
        const fs0 = Number(ly.text_style.font_size || 32);
        // Lift small body/subcopy readability for phone viewing without audio
        if (fs0 < 34 && ly.layer_id.startsWith('b5_')) {
          ly.text_style.font_size = 34;
        }
        if ((ly.layer_id === 'b1_kicker' || ly.layer_id === 'b2_kicker') && ly.text_style.font_size < 36) {
          ly.text_style.font_size = 32;
          ly.text_style.font_weight = 600;
        }
        ly.text_style.mobile_safe = true;
      }
      if (ly.layer_id === 'b5_cta_sub') {
        ly.text = 'Live site research  ·  Editable timeline  ·  Book demo';
        ly.color = '#DCEEFF';
        ly.text_style = {
          ...(ly.text_style || {}),
          font_size: 32,
          font_weight: 600,
          text_backdrop: { enabled: true, color: 'rgba(10, 22, 42, 0.78)', padding_x: 20, padding_y: 12, radius: 16, gradient_scrim: false },
          mobile_safe: true,
        };
      }
    }
  }
  return tl;
}

export function buildBenchmarkB_Maritime3D() {
  // Full HD 1920x1080, 30 FPS, 150f (5.0s) — True-3D centrifugal_pump cutaway + pre-rolled dense flow + live 3D->2D tracked callouts
  return {
    schema_version: '5.0.0',
    title: 'Benchmark B — Maritime Engineering 3D Documentary (Phase 11.1)',
    aspect_preset: '16:9', width: 1920, height: 1080, fps: 30,
    background_color: '#071724',
    master_audio: { normalize_lufs: -16, true_peak_db: -1.5, lra: 11, two_pass_loudnorm: true, sample_rate: 48000 },
    audio_tracks: [
      { track_id: 'b_amb', kind: 'music', asset_src: 'synth:ambient_bed', start_frame: 0, end_frame: 150, volume: 0.36, fade_in_frames: 10, fade_out_frames: 18 },
      { track_id: 'b_hum', kind: 'sfx', asset_src: 'synth:mech_hum', start_frame: 0, end_frame: 150, volume: 0.42, fade_in_frames: 12, fade_out_frames: 15 },
      { track_id: 'b_cut_wh', kind: 'sfx', asset_src: 'synth:whoosh_up', start_frame: 12, end_frame: 44, volume: 0.55 },
      { track_id: 'b_sel', kind: 'sfx', asset_src: 'synth:ui_select', start_frame: 65, end_frame: 80, volume: 0.48 },
      { track_id: 'b_chime', kind: 'sfx', asset_src: 'synth:chime', start_frame: 108, end_frame: 145, volume: 0.38 },
    ],
    scenes: [{
      scene_id: 'b_pump', name: 'Centrifugal Pump Cutaway', duration_frames: 150, renderer: '3d_moderngl', background_color: '#071724',
      metadata: {
        environment_3d: {
          flow_preroll: true,
          flow_density: 1.8,
          ground_color: [0.03, 0.06, 0.09],
          ground_roughness: 0.32,
          exposure: 1.05,
        },
      },
      camera: {
        projection: 'perspective', focal_length_mm: 46, fov: 42, pos: [4.8, 2.5, 5.4], target: [0.2, 0.1, -0.3],
        rig: { type: 'orbit', orbit_radius: 5.8, orbit_speed_deg_s: 20, orbit_elevation_deg: 22 },
        dof: { enabled: true, focus_distance: 5.8, strength: 0.22 },
      },
      lighting: { preset: 'studio_dark', fill_intensity: 0.72, rim_intensity: 1.4 },
      layers: [
        {
          layer_id: 'b_kit', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 150,
          object_3d: {
            kit: 'centrifugal_pump',
            look: 'technical',
            kit_options: { flow_preroll: true, flow_density: 1.8 },
            spin: { axis: [0, 0, 1], rpm: 56 },
            cutaway: { enabled: true, plane_normal: [1, 0, 0], offset: 0, start_frame: 10, end_frame: 70 },
          },
        },
        {
          layer_id: 'b_tag', type: 'text', z_index: 10, start_frame: 0, end_frame: 150,
          text: 'ENGINE ROOM  ·  UNIT 04', color: '#7BE8FF', transform: { x: 96, y: 58 },
          text_style: { font_size: 28, font_weight: 700, letter_spacing: 4, text_backdrop: { enabled: true, color: 'rgba(6, 18, 30, 0.72)', padding_x: 16, padding_y: 8, radius: 10 } },
        },
        {
          layer_id: 'b_title', type: 'text', z_index: 11, start_frame: 0, end_frame: 150,
          text: 'Centrifugal Ballast Pump', color: '#EAF8FF', transform: { x: 96, y: 112 },
          text_style: { font_size: 56, font_weight: 700, animation_mode: 'line_mask_reveal', stagger_frames: 2, text_backdrop: { enabled: true, color: 'rgba(5, 16, 28, 0.74)', padding_x: 18, padding_y: 10, radius: 12, gradient_scrim: true } },
        },
        // Live 3D->2D tracked mechanical callouts snapped to exact centrifugal_pump sockets
        {
          layer_id: 'b_call_suction', type: 'text', z_index: 13, start_frame: 16, end_frame: 150,
          text: 'INLET SUCTION', color: '#EAF8FF', fill: 'rgba(8, 30, 48, 0.88)', stroke: '#4CC9F0', stroke_width: 2, corner_radius: 10,
          allow_overlap: true,
          transform: { x: 240, y: 560 },
          text_style: { font_size: 24, font_weight: 700, letter_spacing: 2 },
          anchor_3d: { anchor_name: 'suction', offset_x: -230, offset_y: 90, draw_leader: true, leader_color: '#4CC9F0', leader_width: 3, hide_when_occluded: false },
        },
        {
          layer_id: 'b_call_impeller', type: 'text', z_index: 13, start_frame: 28, end_frame: 150,
          text: 'ROTATING IMPELLER', color: '#FFF5E0', fill: 'rgba(42, 26, 8, 0.9)', stroke: '#F5B041', stroke_width: 2, corner_radius: 10,
          allow_overlap: true,
          transform: { x: 860, y: 460 },
          text_style: { font_size: 24, font_weight: 700, letter_spacing: 2 },
          anchor_3d: { anchor_name: 'impeller', offset_x: 150, offset_y: -155, draw_leader: true, leader_color: '#F5B041', leader_width: 3, hide_when_occluded: false },
        },
        {
          layer_id: 'b_call_discharge', type: 'text', z_index: 13, start_frame: 40, end_frame: 150,
          text: 'DISCHARGE OUTLET', color: '#E8FFF7', fill: 'rgba(8, 36, 30, 0.9)', stroke: '#5EF0D2', stroke_width: 2, corner_radius: 10,
          allow_overlap: true,
          transform: { x: 1180, y: 260 },
          text_style: { font_size: 24, font_weight: 700, letter_spacing: 2 },
          anchor_3d: { anchor_name: 'discharge', offset_x: 145, offset_y: -70, draw_leader: true, leader_color: '#5EF0D2', leader_width: 3, hide_when_occluded: false },
        },
        {
          layer_id: 'b_spec', type: 'text', z_index: 12, start_frame: 16, end_frame: 150,
          text: 'Suction  >  Impeller Eye  >  Volute Spiral  >  Discharge', color: '#D6ECF6', transform: { x: 96, y: 938 },
          text_style: { font_size: 30, font_weight: 600, animation_mode: 'line_fade', text_backdrop: { enabled: true, color: 'rgba(5, 16, 28, 0.80)', padding_x: 20, padding_y: 12, radius: 12 } },
        },
      ],
    }],
  };
}

export function buildBenchmarkC_Product3D() {
  // Full HD 1920x1080, 30 FPS, 150f (5.0s) — Unclipped 62mm macro framing, dark reflective obsidian floor, high-contrast brand scrim
  return {
    schema_version: '5.0.0',
    title: 'Benchmark C — Cinematic 3D Product Commercial (Phase 11.1)',
    aspect_preset: '16:9', width: 1920, height: 1080, fps: 30,
    background_color: '#06070B',
    master_audio: { normalize_lufs: -16, true_peak_db: -1.5, lra: 11, two_pass_loudnorm: true, sample_rate: 48000 },
    audio_tracks: [
      { track_id: 'c_amb', kind: 'music', asset_src: 'synth:ambient_bed', start_frame: 0, end_frame: 150, volume: 0.44, fade_in_frames: 15, fade_out_frames: 20 },
      { track_id: 'c_rise', kind: 'sfx', asset_src: 'synth:riser', start_frame: 0, end_frame: 75, volume: 0.42 },
      { track_id: 'c_imp', kind: 'sfx', asset_src: 'synth:impact', start_frame: 74, end_frame: 108, volume: 0.62 },
      { track_id: 'c_chime', kind: 'sfx', asset_src: 'synth:chime', start_frame: 90, end_frame: 145, volume: 0.40 },
    ],
    scenes: [{
      scene_id: 'c_hero', name: 'Macro Sculptural Reveal', duration_frames: 150, renderer: '3d_moderngl', background_color: '#06070B',
      metadata: {
        environment_3d: {
          ground_color: [0.025, 0.028, 0.036],
          ground_roughness: 0.85,
          ground_metallic: 0.0,
          exposure: 1.08,
        },
      },
      camera: {
        projection: 'perspective', focal_length_mm: 62, fov: 32, pos: [0, 1.35, 7.2], target: [0, 0.18, 0],
        rig: { type: 'dolly', dolly_distance: 1.0, start_frame: 0, end_frame: 150 },
        dof: { enabled: true, focus_distance: 6.8, strength: 0.32, focus_keys: [{ t: 0, focus_distance: 7.4 }, { t: 4.5, focus_distance: 6.2 }] },
      },
      lighting: {
        preset: 'studio_dark',
        fill_color: [0.42, 0.68, 1.0], fill_intensity: 0.88,
        rim_color: [1.0, 0.64, 0.34], rim_intensity: 2.35,
        key_keys: [
          { t: 0, direction: [-0.8, -0.5, -0.4], color: [1.0, 0.92, 0.82], intensity: 2.2 },
          { t: 5, direction: [0.7, -0.6, -0.4], color: [0.85, 0.94, 1.0], intensity: 3.4 },
        ],
      },
      layers: [
        { layer_id: 'c_core', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 150, object_3d: { shape: 'sphere', params: { radius: 0.62 }, look: 'realistic', material: 'chrome', metallic: 0.96, roughness: 0.12, position: [0, 0.25, 0], material_keys: [{ t: 0, roughness: 0.36 }, { t: 4.5, roughness: 0.06 }] } },
        { layer_id: 'c_ring1', type: 'object_3d', z_index: 2, start_frame: 0, end_frame: 150, object_3d: { shape: 'torus', params: { radius: 1.05, thickness: 0.09 }, material: 'copper', metallic: 0.92, roughness: 0.18, position: [0, 0.25, 0], rotation: [65, 0, 0], spin: { axis: [0, 1, 0], rpm: 28 }, material_keys: [{ t: 0, emissive: [0.0, 0.0, 0.0] }, { t: 3.6, emissive: [0.85, 0.34, 0.10] }] } },
        { layer_id: 'c_ring2', type: 'object_3d', z_index: 3, start_frame: 0, end_frame: 150, object_3d: { shape: 'torus', params: { radius: 1.38, thickness: 0.045 }, material: 'steel', metallic: 1.0, roughness: 0.14, position: [0, 0.25, 0], rotation: [-55, 25, 0], spin: { axis: [1, 0, 0.5], rpm: -20 }, exploded_offset: [0, 0.32, 0], assembly_keys: [{ t: 0, factor: 1.0 }, { t: 3.0, factor: 0.0 }] } },
        {
          layer_id: 'c_brand', type: 'text', z_index: 12, start_frame: 24, end_frame: 150,
          text: 'AURELIA  CHRONO', color: '#FFFFFF', transform: { x: 460, y: 868 },
          text_style: {
            font_size: 62, font_weight: 700, letter_spacing: 12, align: 'center', max_width: 1000,
            animation_mode: 'tracking_expand',
            text_backdrop: { enabled: true, color: 'rgba(6, 8, 14, 0.78)', padding_x: 34, padding_y: 16, radius: 16, gradient_scrim: true },
          },
        },
        {
          layer_id: 'c_sub', type: 'text', z_index: 13, start_frame: 40, end_frame: 150,
          text: 'CALIBRE 09  ·  TITANIUM & COPPER', color: '#F5D8A0', transform: { x: 500, y: 966 },
          text_style: { font_size: 28, font_weight: 700, letter_spacing: 6, align: 'center', max_width: 920, animation_mode: 'line_fade', text_backdrop: { enabled: true, color: 'rgba(6, 8, 14, 0.88)', padding_x: 24, padding_y: 8, radius: 10 } },
        },
      ],
    }],
  };
}

export function buildBenchmarkD_MultilingualDoc() {
  // Full HD 1920x1080, 30 FPS, 150f (5.0s) — Real geographic map (`map_geo`) + mixed-script Devanagari (zero tofu!) + zero collisions
  return {
    schema_version: '5.0.0',
    title: 'Benchmark D — Multilingual Maritime Documentary (Phase 11.1)',
    aspect_preset: '16:9', width: 1920, height: 1080, fps: 30,
    background_color: '#071522',
    language: 'hi',
    master_audio: { normalize_lufs: -16, true_peak_db: -1.5, lra: 11, two_pass_loudnorm: true, sample_rate: 48000 },
    audio_tracks: [
      { track_id: 'd_pad', kind: 'music', asset_src: 'synth:pad', start_frame: 0, end_frame: 150, volume: 0.42, fade_in_frames: 15, fade_out_frames: 20 },
      { track_id: 'd_whoosh', kind: 'sfx', asset_src: 'synth:whoosh_up', start_frame: 12, end_frame: 50, volume: 0.45 },
      { track_id: 'd_pop', kind: 'sfx', asset_src: 'synth:pop', start_frame: 98, end_frame: 112, volume: 0.48 },
      { track_id: 'd_chime', kind: 'sfx', asset_src: 'synth:chime', start_frame: 112, end_frame: 148, volume: 0.36 },
    ],
    scenes: [{
      scene_id: 'd_route', name: 'Konkan to Muscat Maritime Route', duration_frames: 150, renderer: '2d', background_color: '#071522',
      post_grade: { enabled: true, preset: 'warm_archival', contrast: 1.06, saturation: 0.96, vignette: 0.24, grain: 0.018 },
      layers: [
        {
          layer_id: 'd_map', type: 'map_geo', z_index: 1, start_frame: 0, end_frame: 150, width: 1920, height: 1080,
          map_geo: {
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            lon_range: [55.5, 77.5],
            lat_range: [11.5, 29.0],
            ocean_color_top: '#071B2B',
            ocean_color_bottom: '#0E3148',
            land_color: '#1E2C33',
            coast_color: '#5C98A8',
            grid_color: '#23495E',
            glow_color: '#17546E',
            show_grid: true,
            show_vignette: true,
            grid_step_deg: 4,
            landmasses: [
              // Stylized Western Indian Coastline (Gujarat -> Konkan -> Malabar)
              {
                name: 'Western India',
                points: [[68.5, 29.0], [77.5, 29.0], [77.5, 11.5], [75.8, 11.5], [74.6, 13.8], [73.6, 16.0], [72.9, 18.0], [72.8, 19.2], [72.7, 21.1], [72.1, 21.7], [70.9, 20.8], [69.0, 22.3], [69.8, 22.9], [68.8, 23.6], [67.8, 24.8]],
                fill: '#223338',
                stroke: '#6BA9B8',
                stroke_width: 2.5,
              },
              // Stylized Arabian Peninsula & Oman coast
              {
                name: 'Oman & Arabia',
                points: [[55.5, 29.0], [56.3, 29.0], [56.4, 25.0], [58.5, 23.6], [59.8, 22.5], [59.0, 20.8], [57.6, 19.2], [55.5, 17.8]],
                fill: '#2D2B24',
                stroke: '#A08E6B',
                stroke_width: 2.5,
              },
              // Makran / Sindh northern coast
              {
                name: 'Makran Coast',
                points: [[55.5, 29.0], [68.5, 29.0], [67.5, 24.9], [66.6, 25.2], [64.2, 25.1], [61.6, 25.3], [58.6, 25.6]],
                fill: '#262C2E',
                stroke: '#6E8F96',
                stroke_width: 2,
              },
            ],
            region_labels: [
              { lon: 65.2, lat: 18.8, text: 'अरब सागर  ·  ARABIAN SEA', color: '#9AD0E6', font_size: 28, font_weight: 700, opacity: 0.82 },
            ],
            routes: [
              {
                name: 'Spice & Maritime Corridor',
                points: [[73.3, 16.9], [72.8, 19.0], [72.8, 21.1], [69.0, 21.6], [64.5, 22.2], [58.6, 23.58]],
                color: '#F5C453',
                glow_color: '#F5C453',
                track_color: '#467488',
                width: 6,
                dash_array: [22, 12],
                show_marker: true,
                marker_color: '#FFFFFF',
                marker_radius: 11,
              },
            ],
            markers: [
              { lon: 73.3, lat: 16.9, label: 'कोंकण · Konkan', color: '#5EF0D2', radius: 7, font_size: 22, label_dx: -205, label_dy: 22, label_bg: '#081724' },
              { lon: 72.8, lat: 19.0, label: 'मुंबई · Mumbai', color: '#5EF0D2', radius: 8, font_size: 22, label_dx: 24, label_dy: -16, label_bg: '#081724' },
              { lon: 72.8, lat: 21.1, label: 'सूरत · Surat', color: '#F5C453', radius: 8, font_size: 22, label_dx: 24, label_dy: -24, label_bg: '#081724' },
              { lon: 58.6, lat: 23.58, label: 'मस्कट · Muscat', color: '#F5C453', radius: 8, font_size: 22, label_dx: 22, label_dy: 28, label_bg: '#081724' },
            ],
          },
          keyframes: {
            route_progress: { keyframes: [{ frame: 8, value: 0.04 }, { frame: 112, value: 1.0, easing: { type: 'ease_in_out' } }] },
            dash_offset: { keyframes: [{ frame: 0, value: 0 }, { frame: 149, value: -180 }] },
          },
        },
        {
          layer_id: 'd_arc_txt', type: 'text', z_index: 5, start_frame: 0, end_frame: 150,
          text: 'MARITIME TRADE  ·  1684', color: '#F3D28B', transform: { x: 960, y: 985 },
          allow_overlap: true,
          text_style: { font_size: 26, font_weight: 700, letter_spacing: 3, text_path: { arc_radius: 270, start_angle_deg: -140, sweep_angle_deg: 100, offset: 0.0, align: 'center' } },
        },
        {
          layer_id: 'd_hi_title', type: 'text', z_index: 10, start_frame: 0, end_frame: 150,
          text: 'पश्चिमी तट का समुद्री मार्ग', color: '#FFF6E3', transform: { x: 96, y: 66 },
          text_style: {
            font_family: 'Noto Sans Devanagari', font_fallback: ['Noto Sans Devanagari', 'Inter'],
            font_size: 76, font_weight: 700, language: 'hi', max_width: 1400,
            animation_mode: 'line_mask_reveal', stagger_frames: 3,
            text_backdrop: { enabled: true, color: 'rgba(6, 18, 28, 0.80)', padding_x: 24, padding_y: 14, radius: 14, gradient_scrim: true },
          },
        },
        {
          layer_id: 'd_en_sub', type: 'text', z_index: 11, start_frame: 14, end_frame: 150,
          text: 'Maritime Trade Corridors  ·  Konkan to Muscat', color: '#E8C984', transform: { x: 104, y: 184 },
          text_style: { font_size: 34, font_weight: 600, letter_spacing: 2, animation_mode: 'line_fade' },
        },
        {
          layer_id: 'd_caption', type: 'text', z_index: 12, start_frame: 24, end_frame: 150,
          text: 'इतिहास  ·  व्यापार  ·  नौपरिवहन', color: '#F8F0DF', transform: { x: 96, y: 924 },
          text_style: {
            font_family: 'Noto Sans Devanagari', font_fallback: ['Noto Sans Devanagari', 'Inter'],
            font_size: 42, font_weight: 700, language: 'hi',
            reveal_mask: { direction: 'right', start_frame: 24, duration_frames: 28, feather_px: 10 },
            text_backdrop: { enabled: true, color: 'rgba(6, 18, 28, 0.84)', padding_x: 24, padding_y: 12, radius: 14 },
          },
        },
      ],
    }],
  };
}

export function buildBenchmarkE_MusicReactive() {
  // 1080x1080, 30 FPS, 150f (5.0s) — True 8-band FFT radial spectrum + bottom spectrum bars + beat-reactive arc/wave/particles
  const hits = [];
  for (let f = 0; f < 150; f += 15) {
    hits.push({ track_id: `e_hit_${f}`, kind: 'sfx', asset_src: 'synth:impact', start_frame: f, end_frame: Math.min(150, f + 14), volume: f % 30 === 0 ? 0.92 : 0.66 });
  }
  return {
    schema_version: '5.0.0',
    title: 'Benchmark E — Music-Reactive Motion Graphics (Phase 11.1)',
    aspect_preset: '1:1', width: 1080, height: 1080, fps: 30,
    background_color: '#110620',
    master_audio: { normalize_lufs: -15, true_peak_db: -1.5, lra: 10, two_pass_loudnorm: true, sample_rate: 48000 },
    audio_tracks: [
      { track_id: 'e_bed', kind: 'music', asset_src: 'synth:ambient_bed', start_frame: 0, end_frame: 150, volume: 0.56, fade_in_frames: 6, fade_out_frames: 15 },
      ...hits,
      { track_id: 'e_chime', kind: 'sfx', asset_src: 'synth:chime', start_frame: 60, end_frame: 105, volume: 0.38 },
      { track_id: 'e_riser', kind: 'sfx', asset_src: 'synth:riser', start_frame: 90, end_frame: 148, volume: 0.36 },
    ],
    scenes: [{
      scene_id: 'e_pulse', name: 'Harmonic FFT Pulse', duration_frames: 150, renderer: '2d', background_color: '#110620',
      post_grade: { enabled: true, preset: 'vivid', contrast: 1.14, saturation: 1.24, bloom: 0.3, vignette: 0.18 },
      layers: [
        { layer_id: 'e_bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 150, width: 1080, height: 1080, gradient: { kind: 'linear', angle: 35, stops: [{ at: 0, color: '#1B0734' }, { at: 0.5, color: '#081B38' }, { at: 1, color: '#2B0B3F' }] }, keyframes: { gradient_angle: { keyframes: [{ frame: 0, value: 0 }, { frame: 149, value: 280 }] } } },
        { layer_id: 'e_pts', type: 'particles', z_index: 2, start_frame: 0, end_frame: 150, audio_reactive: { enabled: true, band: 'bass', property: 'scale', gain: 1.6 }, particles: { count: 190, emitter_shape: 'ring', emitter_pos: [540, 440], emitter_size: [280, 280], velocity_range: [2.5, 6.2], angle_range_deg: [0, 360], turbulence: 0.6, attractor: { x: 540, y: 440, strength: 135, radius: 560 }, color: '#00F5D4', color_end: '#F15BB5', size: 6, lifetime_frames: 75, size_over_life: [1.4, 0.25], seed: 99, audio_burst_threshold: 0.12 } },
        {
          layer_id: 'e_rad_spec', type: 'shape', z_index: 4, start_frame: 0, end_frame: 150, width: 680, height: 680,
          stroke: '#00F5D4', stroke_width: 10, transform: { x: 200, y: 100 }, allow_overlap: true,
          procedural_shape: { kind: 'radial_spectrum', bar_count: 32, inner_radius: 175, accent_color: '#F15BB5' },
          audio_reactive: { enabled: true, band: 'rms', property: 'glow', gain: 1.2 },
          keyframes: { rotation_z: { keyframes: [{ frame: 0, value: 0 }, { frame: 149, value: 90 }] } },
        },
        {
          layer_id: 'e_ring_out', type: 'shape', z_index: 5, start_frame: 0, end_frame: 150, width: 340, height: 340,
          stroke: '#F15BB5', stroke_width: 14, transform: { x: 370, y: 270 }, allow_overlap: true,
          procedural_shape: { kind: 'arc', start_angle_deg: 0, end_angle_deg: 310, thickness: 16 },
          audio_reactive: { enabled: true, band: 'bass', property: 'arc_end', gain: 1.15 },
          keyframes: { rotation_z: { keyframes: [{ frame: 0, value: 0 }, { frame: 149, value: 360 }] } },
        },
        {
          layer_id: 'e_wave', type: 'shape', z_index: 6, start_frame: 0, end_frame: 150, width: 520, height: 150,
          stroke: '#FEE440', stroke_width: 7, transform: { x: 280, y: 365 }, allow_overlap: true,
          procedural_shape: { kind: 'wave', wave_amp: 54, wave_freq: 4, wave_phase: 0 },
          audio_reactive: { enabled: true, band: 'mid', property: 'wave_amp', gain: 1.45 },
        },
        {
          layer_id: 'e_bars', type: 'shape', z_index: 7, start_frame: 0, end_frame: 150, width: 880, height: 165,
          fill: '#00F5D4', transform: { x: 100, y: 740 }, allow_overlap: true,
          procedural_shape: { kind: 'spectrum_bars', bar_count: 24, bar_gap: 10, bar_radius: 8, min_bar_height: 16, accent_color: '#F15BB5' },
          audio_reactive: { enabled: true, band: 'high', property: 'glow', gain: 1.0 },
        },
        {
          layer_id: 'e_badge', type: 'text', z_index: 10, start_frame: 0, end_frame: 150,
          text: '120 BPM  ·  8-BAND FFT', color: '#00F5D4', transform: { x: 300, y: 62 },
          text_style: { font_size: 26, font_weight: 700, align: 'center', max_width: 480, letter_spacing: 5 },
        },
        {
          layer_id: 'e_txt', type: 'text', z_index: 11, start_frame: 0, end_frame: 150,
          text: 'SOUND WAVE 120', color: '#FFFFFF', transform: { x: 180, y: 936 },
          text_style: { font_size: 56, font_weight: 900, align: 'center', max_width: 720, letter_spacing: 6, stroke_outline: { color: '#F15BB5', width: 3 } },
        },
      ],
    }],
  };
}

export function buildBenchmarkF_KineticTypo() {
  // Full HD 1080x1920, 30 FPS, 150f (5.0s) — Unclipped 4-line headline, GPU motion trail star, centered curved text_path, solid high-contrast CTA pill
  return {
    schema_version: '5.0.0',
    title: 'Benchmark F — Kinetic Typography Ad (Phase 11.1)',
    aspect_preset: '9:16', width: 1080, height: 1920, fps: 30,
    background_color: '#F5EFE6',
    master_audio: { normalize_lufs: -16, true_peak_db: -1.5, lra: 11, two_pass_loudnorm: true, sample_rate: 48000 },
    audio_tracks: [
      { track_id: 'f_bed', kind: 'music', asset_src: 'synth:ambient_bed', start_frame: 0, end_frame: 150, volume: 0.40, fade_in_frames: 6, fade_out_frames: 15 },
      { track_id: 'f_hit1', kind: 'sfx', asset_src: 'synth:impact', start_frame: 0, end_frame: 16, volume: 0.72 },
      { track_id: 'f_hit2', kind: 'sfx', asset_src: 'synth:impact', start_frame: 12, end_frame: 28, volume: 0.65 },
      { track_id: 'f_wh', kind: 'sfx', asset_src: 'synth:whoosh_up', start_frame: 18, end_frame: 48, volume: 0.60 },
      { track_id: 'f_pop', kind: 'sfx', asset_src: 'synth:pop', start_frame: 52, end_frame: 68, volume: 0.62 },
      { track_id: 'f_chime', kind: 'sfx', asset_src: 'synth:chime', start_frame: 85, end_frame: 130, volume: 0.40 },
    ],
    scenes: [{
      scene_id: 'f_bold', name: 'Bold Type Statement', duration_frames: 150, renderer: '2d', background_color: '#F5EFE6',
      layers: [
        { layer_id: 'f_block', type: 'shape', shape_kind: 'rect', z_index: 0, start_frame: 0, end_frame: 150, width: 1080, height: 810, fill: '#111111', transform: { x: 0, y: 0 }, allow_overlap: true },
        {
          layer_id: 'f_star', type: 'shape', z_index: 2, start_frame: 0, end_frame: 150, width: 220, height: 220,
          fill: '#FF3B30', transform: { x: 770, y: 210 }, allow_overlap: true,
          procedural_shape: { kind: 'star', sides: 8, inner_ratio: 0.44 },
          keyframes: { rotation_z: { keyframes: [{ frame: 0, value: 0 }, { frame: 149, value: 315 }] } },
          motion_trail: { samples: 4, step_frames: 1.5, decay: 0.58 },
        },
        {
          layer_id: 'f_w1', type: 'text', z_index: 6, start_frame: 0, end_frame: 150,
          text: 'BUILD\nLOUD.\nSHIP\nFAST.', color: '#F5EFE6', transform: { x: 72, y: 196 },
          text_style: { font_size: 124, font_weight: 900, line_height: 1.0, max_width: 680, animation_mode: 'line_mask_reveal', stagger_frames: 4, mobile_safe: true, text_backdrop: { enabled: true, color: 'rgba(17, 17, 17, 0.96)', padding_x: 12, padding_y: 8, radius: 4 } },
        },
        {
          layer_id: 'f_slash', type: 'vector_path', z_index: 7, start_frame: 14, end_frame: 150,
          stroke: '#FF3B30', stroke_width: 18, transform: { x: 64, y: 848 }, allow_overlap: true,
          svg_path: 'M 0 36 L 952 0',
          trim_path: { start: 0, end: 1, offset: 0 },
          keyframes: { trim_end: { keyframes: [{ frame: 14, value: 0.05 }, { frame: 48, value: 1.0, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }] } },
        },
        {
          layer_id: 'f_sub', type: 'text', z_index: 8, start_frame: 22, end_frame: 150,
          text: 'Zero templates.\nPure declarative motion.', color: '#111111', transform: { x: 72, y: 952 },
          text_style: { font_size: 60, font_weight: 700, line_height: 1.18, max_width: 900, reveal_mask: { direction: 'center_split', start_frame: 22, duration_frames: 24, feather_px: 4 }, mobile_safe: true },
        },
        {
          layer_id: 'f_arc', type: 'text', z_index: 9, start_frame: 28, end_frame: 150,
          text: 'PROGRAMMABLE · FRAME-EXACT · V5', color: '#B81D13', transform: { x: 540, y: 1585 },
          allow_overlap: true,
          text_style: { font_size: 27, font_weight: 700, letter_spacing: 1, text_path: { arc_radius: 300, start_angle_deg: -162, sweep_angle_deg: 144, offset: 0.0, align: 'center' } },
        },
        {
          layer_id: 'f_cta', type: 'text', z_index: 12, start_frame: 44, end_frame: 150,
          text: 'START CREATING', color: '#FFFFFF', fill: '#111111', corner_radius: 48,
          transform: { x: 240, y: 1538 }, width: 600, height: 108, exact_box: true,
          text_style: { font_size: 46, font_weight: 700, letter_spacing: 4, align: 'center', max_width: 600, mobile_safe: true },
          keyframes: {
            scale_x: { keyframes: [{ frame: 44, value: 0.85 }, { frame: 60, value: 1.0, easing: { type: 'overshoot' } }] },
            scale_y: { keyframes: [{ frame: 44, value: 0.85 }, { frame: 60, value: 1.0, easing: { type: 'overshoot' } }] },
          },
        },
      ],
    }],
  };
}

export const ALL_BENCHMARKS = [
  ['benchmark_a_saas', buildBenchmarkA_SaaS],
  ['benchmark_b_maritime_3d', buildBenchmarkB_Maritime3D],
  ['benchmark_c_product_3d', buildBenchmarkC_Product3D],
  ['benchmark_d_multilingual_doc', buildBenchmarkD_MultilingualDoc],
  ['benchmark_e_music_reactive', buildBenchmarkE_MusicReactive],
  ['benchmark_f_kinetic_typo', buildBenchmarkF_KineticTypo],
];

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2] || '--timelines';
  const outDir = process.argv[3] || '/data/tmp/phase11_1_boards';
  fs.mkdirSync(outDir, { recursive: true });
  const summary = [];
  let totalEstCu = 0;

  for (const [id, fn] of ALL_BENCHMARKS) {
    const rawTl = fn();
    const val = validateTimelineSpec({ schema_version: '5.0.0', timeline: rawTl });
    if (!val.valid) {
      console.error(`VALIDATION FAILED for ${id}:`, JSON.stringify(val.issues, null, 2));
      process.exit(1);
    }
    const tlPath = path.join(outDir, `${id}_timeline.json`);
    fs.writeFileSync(tlPath, JSON.stringify(val.normalized, null, 2));

    if (mode === '--boards') {
      const ttsDir = path.join(outDir, `tts_${id}`);
      const port = preparePortableAudioBundle(val.normalized, { assetsDir: ttsDir });
      const board = buildV5UnifiedColabBoard({
        timeline: port.timeline,
        gpu: 'T4',
        qualityMode: 'final',
        bundledAudioFiles: port.bundledAudioFiles,
        useGpuCompositor: true,
        requireGpu: true,
        preferNvenc: true,
      });
      const bPath = path.join(outDir, `${id}_board.json`);
      fs.writeFileSync(bPath, JSON.stringify(board, null, 2));
      const est = estimateRenderCost({ timeline: port.timeline, gpu: 'T4', mode: 'final' });
      totalEstCu += Number(est.estimated_compute_units || 0);
      summary.push({
        id, valid: true, width: port.timeline.width, height: port.timeline.height,
        fps: port.timeline.fps, frames: board.expected_frames,
        renderer: val.requested_renderer,
        style_3d: board.scene3d_shots?.[0]?.dynamic?.style || null,
        flow_preroll: board.scene3d_shots?.[0]?.dynamic?.flow_preroll ?? null,
        ground_color: board.scene3d_shots?.[0]?.dynamic?.environment?.ground_color ?? null,
        audio_tracks: (port.timeline.audio_tracks || []).length,
        estimated_cu: est.estimated_compute_units,
        board_path: bPath, timeline_path: tlPath,
      });
    } else {
      summary.push({
        id, valid: true,
        warnings: (val.layout_audit?.warnings || []).map((w) => `${w.code}:${w.path}`),
        width: rawTl.width, height: rawTl.height, fps: rawTl.fps,
        renderer: val.requested_renderer, timeline_path: tlPath,
      });
    }
  }
  console.log(JSON.stringify({ ok: true, count: summary.length, total_estimated_cu: Number(totalEstCu.toFixed(5)), benchmarks: summary }, null, 2));
}
