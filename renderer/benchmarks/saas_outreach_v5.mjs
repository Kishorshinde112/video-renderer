// Video Studio V5 — Upgraded 12-Second SaaS Outreach Creative Quality Benchmark (v2.0)
// 1080x1920 vertical, 30 FPS, 360 frames, smooth 2D camera push-in, curved motion_path,
// ui_cursor click ripple, ui_progress bar, clean card borders & Gaussian shadows,
// multi-track FFmpeg audio mix (ducked ambient pad + highlight chime + click SFX),
// plus 6-frame highlight timing revision with deterministic RGB SHA-256 frame comparison.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createStudioServer } from '../src/server.js';
import { SCHEMA_VERSION } from '../src/v5/schema.js';
import { compareFrameHashes, inspectQcReport } from '../src/v5/feedback.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';
const FFMPEG = '/data/video-studio/bin/ffmpeg';
const FFPROBE = '/data/video-studio/bin/ffprobe';
const OUT_ROOT = '/data/spikes/studio-v5-staging/staging_data/benchmark_saas_v5';
const API_KEY = 'bench_api_key_0123456789abcdef0123456789';

const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function buildSaasOutreachTimeline() {
  return {
    schema_version: SCHEMA_VERSION,
    timeline: {
      schema_version: SCHEMA_VERSION,
      title: 'SaaS Outreach Personalization Benchmark v2 (12s)',
      description: 'Vertical 9:16 motion-graphics benchmark with camera choreography, curved shared-object motion path, cursor ripple, clean shadows, and FFmpeg multi-track audio.',
      width: 1080,
      height: 1920,
      fps: 30,
      aspect_preset: '9:16',
      seed: 2026,
      color_space: 'rec709',
      background_color: '#07111F',
      language: 'en',
      markers: [
        { marker_id: 'm_generic', kind: 'chapter', frame: 0, label: '0-2s Generic email' },
        { marker_id: 'm_research', kind: 'chapter', frame: 60, label: '2-5s Research panel & highlight' },
        { marker_id: 'm_transfer', kind: 'chapter', frame: 150, label: '5-8s Shared-object arc transfer' },
        { marker_id: 'm_reveal', kind: 'chapter', frame: 240, label: '8-12s Personalized reveal' },
      ],
      audio_tracks: [
        {
          track_id: 'trk_vo_cue', kind: 'voiceover', asset_src: 'synth:voice',
          start_frame: 20, end_frame: 330, volume: 0.45, fade_in_frames: 10, fade_out_frames: 15,
          sentence_timestamps: [
            { text: 'Generic outreach intro', start_frame: 20, end_frame: 60 },
            { text: 'Research signal highlight', start_frame: 84, end_frame: 145 },
            { text: 'Shared object transfer', start_frame: 160, end_frame: 225 },
            { text: 'Personalized reveal', start_frame: 250, end_frame: 330 },
          ],
        },
        {
          track_id: 'trk_music_pad', kind: 'music', asset_src: 'synth:pad',
          start_frame: 0, end_frame: 360, volume: 0.28, fade_in_frames: 18, fade_out_frames: 30,
          duck_under: ['trk_vo_cue'], duck_db: -12,
        },
        {
          track_id: 'trk_sfx_click', kind: 'sfx', asset_src: 'synth:click',
          start_frame: 90, end_frame: 102, volume: 0.65,
        },
        {
          track_id: 'trk_sfx_chime', kind: 'sfx', asset_src: 'synth:chime',
          start_frame: 208, end_frame: 240, volume: 0.55, fade_out_frames: 10,
        },
      ],
      scenes: [
        // 0-2s (frames 0..59)
        {
          scene_id: 'scn_01_generic_email',
          name: 'Generic Outreach Email',
          renderer: '2d',
          duration_frames: 60,
          background_color: '#07111F',
          camera: {
            projection: 'perspective', fov: 50, zoom: 1.0,
            keyframes: {
              zoom: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 59, value: 1.035, easing: { type: 'ease_in_out' } }], loop: 'none' },
            },
          },
          layers: [
            { layer_id: 'ly_01_bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 60, gradient: { kind: 'linear', angle: 145, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#102740' }] } },
            { layer_id: 'ly_01_pts', type: 'particles', z_index: 1, start_frame: 0, end_frame: 60, particles: { count: 28, speed: 0.7, size: 3, color: '#5EF0D2', seed: 11 } },
            {
              layer_id: 'ly_01_kicker', object_id: 'obj_brand_kicker', type: 'text', z_index: 5, start_frame: 0, end_frame: 60,
              transform: { x: 84, y: 255, z: 0 }, color: '#5EF0D2', text: 'BEFORE · GENERIC OUTREACH',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 26, letter_spacing: 2.5, max_width: 912 },
              keyframes: { opacity: { keyframes: [{ frame: 0, value: 0 }, { frame: 12, value: 1, easing: { type: 'ease_out' } }], loop: 'none' } },
            },
            {
              layer_id: 'ly_01_headline', type: 'text', z_index: 6, start_frame: 0, end_frame: 60,
              transform: { x: 84, y: 315, z: 0 }, color: '#F4F8FC', text: 'Cold emails get ignored\nwhen they sound identical.',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 56, line_height: 1.2, max_width: 912 },
              keyframes: {
                'transform.y': { keyframes: [{ frame: 0, value: 358 }, { frame: 20, value: 315, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }], loop: 'none' },
                opacity: { keyframes: [{ frame: 0, value: 0 }, { frame: 16, value: 1 }], loop: 'none' },
              },
            },
            {
              layer_id: 'ly_01_email', object_id: 'obj_email_composer', type: 'ui_email_composer',
              name: 'Email Composer', z_index: 10, start_frame: 0, end_frame: 60,
              width: 920, height: 660, corner_radius: 34, fill: '#0E1C2F', stroke: '#2F4D73',
              transform: { x: 80, y: 650, z: 0 },
              shadow: { x: 0, y: 20, blur: 28, color: 'rgba(0,0,0,0.55)' },
              ui_props: {
                header_title: 'New Outreach Draft', badge: 'TEMPLATE', badge_color: '#F87171',
                to: 'ops@apexchauffeur.co.uk', subject: 'Quick introduction',
                body: 'Hi, I wanted to introduce our services.\n\nWe help businesses streamline their workflows and save time.',
                body_font_size: 40, body_color: '#DCE7F3',
              },
              keyframes: {
                'transform.y': { keyframes: [{ frame: 0, value: 730 }, { frame: 22, value: 650, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }], loop: 'none' },
              },
            },
            {
              layer_id: 'ly_01_prog', type: 'ui_progress', z_index: 12, start_frame: 0, end_frame: 60,
              width: 920, height: 10, fill: '#5EF0D2', transform: { x: 80, y: 1755, z: 0 },
              keyframes: { progress: { keyframes: [{ frame: 0, value: 0.04 }, { frame: 59, value: 0.17, easing: { type: 'linear' } }], loop: 'none' } },
            },
          ],
        },
        // 2-5s (frames 60..149) — highlight starts at local frame 30 (v1) -> 24 (v2)
        {
          scene_id: 'scn_02_research_panel',
          name: 'Business Research Panel',
          renderer: '2d',
          duration_frames: 90,
          background_color: '#07111F',
          camera: {
            projection: 'perspective', fov: 50, zoom: 1.0,
            keyframes: {
              zoom: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 89, value: 1.04, easing: { type: 'ease_in_out' } }], loop: 'none' },
            },
          },
          layers: [
            { layer_id: 'ly_02_bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 90, gradient: { kind: 'linear', angle: 155, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#0E2C42' }] } },
            { layer_id: 'ly_02_pts', type: 'particles', z_index: 1, start_frame: 0, end_frame: 90, particles: { count: 28, speed: 0.7, size: 3, color: '#5EF0D2', seed: 11 } },
            {
              layer_id: 'ly_02_kicker', object_id: 'obj_brand_kicker', type: 'text', z_index: 5, start_frame: 0, end_frame: 90,
              transform: { x: 84, y: 230, z: 0 }, color: '#5EF0D2', text: 'STEP 1 · LIVE RESEARCH',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 26, letter_spacing: 2.5, max_width: 912 },
            },
            {
              layer_id: 'ly_02_headline', type: 'text', z_index: 6, start_frame: 0, end_frame: 90,
              transform: { x: 84, y: 290, z: 0 }, color: '#F4F8FC', text: 'Spot the one signal\nthat makes it personal.',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 56, line_height: 1.2, max_width: 912 },
            },
            {
              layer_id: 'ly_02_panel', object_id: 'obj_research_panel', type: 'ui_research_panel',
              name: 'Research Panel', z_index: 10, start_frame: 0, end_frame: 90,
              width: 920, height: 830, corner_radius: 34, fill: '#0E1C2F', stroke: '#345E82',
              transform: { x: 80, y: 540, z: 0 },
              shadow: { x: 0, y: 20, blur: 28, color: 'rgba(0,0,0,0.55)' },
              ui_props: {
                header_title: 'Prospect Research · Apex Chauffeur', badge: 'VERIFIED', badge_color: '#5EF0D2',
                rows: ['Website: apexchauffeur.co.uk', 'Fleet: 18 executive sedans · London', 'Signal detected from Services page:'],
                body: 'Executive transfers across Heathrow & Gatwick with 24/7 airport pickups and live flight tracking for corporate travellers.',
                body_font_size: 42, body_color: '#F4F8FC',
                highlight_phrase: '24/7 airport pickups', highlight_color: '#5EF0D2',
                highlight_start_frame: 30, highlight_sweep_frames: 18,
              },
              keyframes: {
                'transform.y': { keyframes: [{ frame: 0, value: 615 }, { frame: 18, value: 540, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }], loop: 'none' },
              },
            },
            {
              layer_id: 'ly_02_cursor', type: 'ui_cursor', z_index: 25, start_frame: 8, end_frame: 85,
              transform: { x: 460, y: 1080, z: 0 },
              ui_props: { click_frames: [30], cursor_scale: 1.25 },
              keyframes: {
                'transform.x': { keyframes: [{ frame: 8, value: 780 }, { frame: 26, value: 585, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }], loop: 'none' },
                'transform.y': { keyframes: [{ frame: 8, value: 1180 }, { frame: 26, value: 876, easing: { type: 'cubic_bezier', bezier: [0.22, 1, 0.36, 1] } }], loop: 'none' },
              },
            },
            {
              layer_id: 'ly_02_prog', type: 'ui_progress', z_index: 12, start_frame: 0, end_frame: 90,
              width: 920, height: 10, fill: '#5EF0D2', transform: { x: 80, y: 1755, z: 0 },
              keyframes: { progress: { keyframes: [{ frame: 0, value: 0.17 }, { frame: 89, value: 0.42, easing: { type: 'linear' } }], loop: 'none' } },
            },
          ],
        },
        // 5-8s (frames 150..239) — curved Bezier motion_path shared-object continuity
        {
          scene_id: 'scn_03_shared_transition',
          name: 'Shared Object Phrase Transfer',
          renderer: '2d',
          duration_frames: 90,
          background_color: '#07111F',
          transition_in: { type: 'shared_object', duration_frames: 12, shared_object_ids: ['obj_phrase_airport_pickups'] },
          transition_out: { type: 'shared_object', duration_frames: 12, shared_object_ids: ['obj_phrase_airport_pickups'] },
          layers: [
            { layer_id: 'ly_03_bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 90, gradient: { kind: 'linear', angle: 165, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#102C42' }] } },
            {
              layer_id: 'ly_03_kicker', object_id: 'obj_brand_kicker', type: 'text', z_index: 5, start_frame: 0, end_frame: 90,
              transform: { x: 84, y: 155, z: 0 }, color: '#5EF0D2', text: 'STEP 2 · DIRECT SIGNAL TRANSFER',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 26, letter_spacing: 2.5, max_width: 912 },
            },
            {
              layer_id: 'ly_03_research', object_id: 'obj_research_panel', type: 'ui_research_panel',
              name: 'Research Source', z_index: 8, start_frame: 0, end_frame: 90,
              width: 920, height: 480, corner_radius: 34, fill: '#0E1C2F', stroke: '#2F567A',
              transform: { x: 80, y: 235, z: 0 },
              shadow: { x: 0, y: 18, blur: 24, color: 'rgba(0,0,0,0.48)' },
              ui_props: {
                header_title: 'Source · Apex Chauffeur', badge: 'SOURCE', badge_color: '#5EF0D2',
                rows: ['Services page · verified quote'],
                body: 'Executive transfers with 24/7 airport pickups and live flight tracking.',
                body_font_size: 36, body_color: '#C9DCEE',
                highlight_phrase: '24/7 airport pickups', highlight_color: '#5EF0D2', highlight_start_frame: 0, highlight_sweep_frames: 1,
              },
            },
            {
              layer_id: 'ly_03_email', object_id: 'obj_email_composer', type: 'ui_email_composer',
              name: 'Email Composer Target', z_index: 9, start_frame: 0, end_frame: 90,
              width: 920, height: 690, corner_radius: 34, fill: '#0E1C2F', stroke: '#3E6E9A',
              transform: { x: 80, y: 970, z: 0 },
              shadow: { x: 0, y: 20, blur: 28, color: 'rgba(0,0,0,0.55)' },
              ui_props: {
                header_title: 'Personalized Draft', badge: 'COMPOSING', badge_color: '#38BDF8',
                to: 'ops@apexchauffeur.co.uk', subject: 'Late-night airport bookings',
                body: 'I noticed you offer ', body_font_size: 40, body_color: '#F4F8FC',
              },
            },
            {
              layer_id: 'ly_03_shared_phrase', object_id: 'obj_phrase_airport_pickups',
              name: 'Shared Highlighted Phrase', type: 'text', z_index: 25, start_frame: 0, end_frame: 90,
              transform: { x: 140, y: 520, z: 0 },
              color: '#06121F', fill: '#5EF0D2', stroke: '#C6FFF3', stroke_width: 3, corner_radius: 18,
              glow: { radius: 18, color: '#5EF0D2', intensity: 0.72 },
              text: '24/7 airport pickups',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 42, max_width: 600 },
              motion_path: {
                mode: 'bezier',
                points: [[140, 520, 0], [560, 680, 0], [280, 1020, 0], [505, 1212, 0]],
                start_frame: 14, end_frame: 58,
                follow_tangent: false,
                easing: { type: 'cubic_bezier', bezier: [0.34, 0.0, 0.16, 1.0] },
              },
            },
            {
              layer_id: 'ly_03_prog', type: 'ui_progress', z_index: 12, start_frame: 0, end_frame: 90,
              width: 920, height: 10, fill: '#5EF0D2', transform: { x: 80, y: 1755, z: 0 },
              keyframes: { progress: { keyframes: [{ frame: 0, value: 0.42 }, { frame: 89, value: 0.67, easing: { type: 'linear' } }], loop: 'none' } },
            },
          ],
        },
        // 8-12s (frames 240..359) — source & personalized result visible together
        {
          scene_id: 'scn_04_personalized_reveal',
          name: 'Personalized Reveal',
          renderer: '2d',
          duration_frames: 120,
          background_color: '#07111F',
          layers: [
            { layer_id: 'ly_04_bg', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 120, gradient: { kind: 'linear', angle: 165, stops: [{ at: 0, color: '#06101E' }, { at: 1, color: '#0C3240' }] } },
            { layer_id: 'ly_04_pts', type: 'particles', z_index: 1, start_frame: 0, end_frame: 120, particles: { count: 32, speed: 0.6, size: 3, color: '#5EF0D2', seed: 11 } },
            {
              layer_id: 'ly_04_kicker', object_id: 'obj_brand_kicker', type: 'text', z_index: 5, start_frame: 0, end_frame: 120,
              transform: { x: 84, y: 155, z: 0 }, color: '#5EF0D2', text: 'AFTER · PERSONALIZED MESSAGE',
              text_style: { font_family: 'Inter', font_weight: 700, font_size: 26, letter_spacing: 2.5, max_width: 912 },
            },
            {
              layer_id: 'ly_04_research', object_id: 'obj_research_panel', type: 'ui_research_panel',
              name: 'Research Source Retained', z_index: 8, start_frame: 0, end_frame: 120,
              width: 920, height: 470, corner_radius: 34, fill: '#0E1C2F', stroke: '#2F567A',
              transform: { x: 80, y: 235, z: 0 },
              shadow: { x: 0, y: 18, blur: 24, color: 'rgba(0,0,0,0.48)' },
              ui_props: {
                header_title: 'Source · Apex Chauffeur', badge: 'MATCHED', badge_color: '#5EF0D2',
                rows: ['Services page · verified signal'],
                body: 'Executive transfers with 24/7 airport pickups and live flight tracking.',
                body_font_size: 36, body_color: '#C9DCEE',
                highlight_phrase: '24/7 airport pickups', highlight_color: '#5EF0D2', highlight_start_frame: 0, highlight_sweep_frames: 1,
              },
            },
            {
              layer_id: 'ly_04_email', object_id: 'obj_email_composer', type: 'ui_email_composer',
              name: 'Personalized Email Composer', z_index: 10, start_frame: 0, end_frame: 120,
              width: 920, height: 750, corner_radius: 34, fill: '#0E1C2F', stroke: '#5EF0D2',
              transform: { x: 80, y: 780, z: 0 },
              shadow: { x: 0, y: 22, blur: 30, color: 'rgba(15,65,65,0.45)' },
              ui_props: {
                header_title: 'Personalized Draft', badge: 'READY TO SEND', badge_color: '#5EF0D2',
                to: 'ops@apexchauffeur.co.uk', subject: 'Late-night airport bookings',
                body: 'I noticed you offer 24/7 airport pickups .\n\nHow do you manage late-night booking enquiries?',
                body_font_size: 43, body_color: '#F4F8FC',
                highlight_phrase: '24/7 airport pickups', highlight_color: '#5EF0D2', highlight_start_frame: 0, highlight_sweep_frames: 1,
              },
            },
            {
              layer_id: 'ly_04_btn', type: 'ui_button', z_index: 15, start_frame: 20, end_frame: 120,
              width: 440, height: 92, fill: '#5EF0D2', color: '#06121F',
              transform: { x: 320, y: 1615, z: 0 }, text: 'Grounded in real research',
              ui_props: { font_size: 28 },
              keyframes: { opacity: { keyframes: [{ frame: 20, value: 0 }, { frame: 40, value: 1, easing: { type: 'ease_out' } }], loop: 'none' } },
            },
            {
              layer_id: 'ly_04_prog', type: 'ui_progress', z_index: 12, start_frame: 0, end_frame: 120,
              width: 920, height: 10, fill: '#5EF0D2', transform: { x: 80, y: 1755, z: 0 },
              keyframes: { progress: { keyframes: [{ frame: 0, value: 0.67 }, { frame: 119, value: 1.0, easing: { type: 'linear' } }], loop: 'none' } },
            },
          ],
        },
      ],
    },
  };
}

function renderFullTimeline(timeline, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const bundlePath = path.join(outDir, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ timeline, output_dir: outDir, extra_keyframe_indices: [88, 96, 188, 205, 300] }));
  const stdout = execFileSync(PY_GL, [RENDER_PY, bundlePath], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 300_000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

function probeVideo(mp4Path) {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4Path], { encoding: 'utf8' });
  const dec = execFileSync(FFMPEG, ['-v', 'error', '-i', mp4Path, '-f', 'null', '-'], { encoding: 'utf8' });
  const p = JSON.parse(out);
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  return {
    video_codec: v?.codec_name, audio_codec: a?.codec_name || null,
    width: v?.width, height: v?.height, r_frame_rate: v?.r_frame_rate,
    nb_frames: Number(v?.nb_frames || 0), duration_s: Number(p.format?.duration || 0),
    bytes: fs.statSync(mp4Path).size, decode_ok: dec.trim() === '',
  };
}

async function main() {
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const inst = createStudioServer({ apiKey: API_KEY, dataDir: path.join(OUT_ROOT, 'db'), workerBackend: 'local_2d', allowRealGpu: false, autoDispatch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${inst.server.address().port}`;
  const req = async (method, p, body, headers = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method, headers: { 'x-api-key': API_KEY, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    const created = await req('POST', '/v1/projects', buildSaasOutreachTimeline());
    if (created.status !== 201) throw new Error(`Create failed: ${JSON.stringify(created.data)}`);
    const projectId = created.data.project_id;
    const rev1 = created.data.revision;
    const specV1Json = JSON.stringify(created.data.spec);

    const v1Dir = path.join(OUT_ROOT, 'v1');
    const v1Res = renderFullTimeline(created.data.spec, v1Dir);
    const v1Probe = probeVideo(v1Res.mp4);
    const v1QcInspection = inspectQcReport(path.join(v1Dir, 'qc_report.json'));

    // Propose highlight entry timing shift: 30 -> 24 (6 frames earlier!)
    const prop = await req('POST', `/v1/projects/${projectId}/scene-edits:propose`, {
      scene_id: 'scn_02_research_panel', expected_revision: rev1,
      patch: [{ op: 'replace', path: '/layers/4/ui_props/highlight_start_frame', value: 24 }],
    });
    if (prop.status !== 200) throw new Error(`Propose failed: ${JSON.stringify(prop.data)}`);
    const preApply = await req('GET', `/v1/projects/${projectId}`);
    const originalPreserved = JSON.stringify(preApply.data.spec) === specV1Json && preApply.data.revision === rev1;

    const isoCheck = await req('POST', `/v1/projects/${projectId}/scene-previews`, {
      proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'bench_iso_v2',
    }, { 'idempotency-key': 'bench_iso_v2' });

    const propRec = inst.store.getProposal(prop.data.proposal_token, 'owner_primary', projectId);
    const approvalToken = inst.auth.mintApprovalToken({
      owner_id: 'owner_primary', project_id: projectId,
      base_revision: propRec.base_revision, proposal_fingerprint: propRec.fingerprint,
    });
    const applied = await req('POST', `/v1/projects/${projectId}/scene-edits:apply`, {
      proposal_token: prop.data.proposal_token, expected_revision: rev1,
    }, { 'x-studio-approval-token': approvalToken });
    const after = await req('GET', `/v1/projects/${projectId}`);

    const v2Dir = path.join(OUT_ROOT, 'v2');
    const v2Res = renderFullTimeline(after.data.spec, v2Dir);
    const v2Probe = probeVideo(v2Res.mp4);
    const hashCmp = compareFrameHashes(path.join(v1Dir, 'frame_hashes.json'), path.join(v2Dir, 'frame_hashes.json'));

    const comparePath = path.join(OUT_ROOT, 'benchmark_before_after.jpg');
    const pyCompare = `
from PIL import Image, ImageDraw, ImageFont
from pathlib import Path
fdir1, fdir2 = Path(${JSON.stringify(path.join(v1Dir, 'keyframes'))}), Path(${JSON.stringify(path.join(v2Dir, 'keyframes'))})
fnt = ImageFont.truetype("/data/video-studio/fonts/inter-latin-700-normal.ttf", 16)
tw, th, pad = 380, 675, 24
rows = [(88, "F088 (2.93s) CHANGED"), (300, "F300 (10.00s) UNCHANGED")]
sheet = Image.new("RGB", (tw * 2 + pad * 3, (th + 54) * len(rows) + pad * (len(rows) + 1)), (10, 18, 30))
d = ImageDraw.Draw(sheet)
for r, (fnum, label) in enumerate(rows):
    y0 = pad + r * (th + 54 + pad)
    sheet.paste(Image.open(fdir1 / f"extra_{fnum:06d}.png").resize((tw, th), Image.Resampling.LANCZOS), (pad, y0 + 38))
    sheet.paste(Image.open(fdir2 / f"extra_{fnum:06d}.png").resize((tw, th), Image.Resampling.LANCZOS), (pad * 2 + tw, y0 + 38))
    d.text((pad, y0), f"v1 (f=30) · {label}", font=fnt, fill=(248, 250, 252))
    d.text((pad * 2 + tw, y0), f"v2 (f=24) · {label}", font=fnt, fill=(94, 240, 210))
sheet.save(${JSON.stringify(comparePath)}, quality=92)
`;
    execFileSync(PY_GL, ['-c', pyCompare], { encoding: 'utf8' });

    fs.copyFileSync(v1Res.mp4, path.join(OUT_ROOT, 'benchmark_v1.mp4'));
    fs.copyFileSync(v2Res.mp4, path.join(OUT_ROOT, 'benchmark_v2.mp4'));
    fs.copyFileSync(v1Res.storyboard, path.join(OUT_ROOT, 'benchmark_v1_storyboard.jpg'));

    const report = {
      benchmark: 'saas_outreach_v5_12s_polished',
      resolution: '1080x1920', fps: 30, total_frames: 360,
      project_id: projectId, revision_v1: rev1, revision_v2: applied.data.revision,
      proposal_diff: prop.data.diff,
      original_preserved_before_apply: originalPreserved,
      isolated_context_guard: { status: isoCheck.status, code: isoCheck.data?.error?.code || null, affected_scene_ids: prop.data.impact.affected_scene_ids },
      v1: { probe: v1Probe, sha256: sha256File(path.join(OUT_ROOT, 'benchmark_v1.mp4')), render_seconds: v1Res.qc.render_seconds, render_fps: v1Res.qc.render_fps, audio_qc: v1Res.qc.audio_qc, qc_inspection: v1QcInspection },
      v2: { probe: v2Probe, sha256: sha256File(path.join(OUT_ROOT, 'benchmark_v2.mp4')), render_seconds: v2Res.qc.render_seconds, render_fps: v2Res.qc.render_fps, audio_qc: v2Res.qc.audio_qc },
      frame_hash_comparison: hashCmp,
    };
    fs.writeFileSync(path.join(OUT_ROOT, 'benchmark_report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    inst.server.closeAllConnections?.();
    await inst.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
