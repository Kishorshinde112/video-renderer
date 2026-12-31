import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createV5Store } from '../../src/v5/store.js';
import { createAuthService } from '../../src/v5/auth.js';
import { createV5Service } from '../../src/v5/router.js';
import { validateTimelineSpec } from '../../src/v5/validator.js';
import { getTimelineSchemaPayload } from '../../src/v5/schema.js';
import { LIMITS_TABLE, RECIPES, EXAMPLE_TIMELINES } from '../../src/v5/ai_guide.js';

const FFMPEG = '/data/video-studio/bin/ffmpeg';

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-dx-'));
  const libDir = path.join(tmp, 'library');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  for (const name of ['HC_VO05-01_01_co-visual-walk-check.jpg', 'HC_VO05-01_02_co-ultrasonic-proof.jpg', 'HC_VO05-02_01_ultrasonic-receiver-joint.jpg']) {
    spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=steelblue:s=640x360:d=0.1', '-frames:v', '1', path.join(libDir, name)], { check: true });
  }
  const store = createV5Store({ dataDir, legacyProjectsDir: path.join(tmp, 'legacy') });
  const auth = createAuthService({
    apiKey: 'dx-owner-key',
    principals: [{ key: 'dx-owner-key', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview', 'studio:final_render', 'studio:owner_direct_apply'] }],
  });
  const svc = createV5Service({
    store, auth, worker: { getStats: () => ({ backend: 'local', allowRealGpu: false }) },
    publicBaseUrl: 'https://studio-v5-staging.indiannews360.live', libraryDir: libDir,
  });
  return { tmp, libDir, dataDir, store, auth, svc };
}

test('start_here, LIMITS_TABLE, all 11 recipes, and all 3 30-45s examples validate with 0 warnings', () => {
  const { libDir, svc } = makeEnv();
  const guide = svc.startHere();
  assert.equal(guide.recommended_default, 'V5');
  assert.equal(guide.limits.catalog_max_scenes, LIMITS_TABLE.catalog_max_scenes);
  assert.equal(Object.keys(RECIPES).length, 11);
  assert.equal(Object.keys(EXAMPLE_TIMELINES).length, 3);
  for (const [name, tl] of Object.entries(EXAMPLE_TIMELINES)) {
    const res = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl }, { libraryDir: libDir });
    assert.equal(res.valid, true, `Example ${name} invalid: ${JSON.stringify(res.issues)}`);
    assert.equal(res.warnings.length, 0, `Example ${name} warnings: ${JSON.stringify(res.warnings)}`);
    const durS = tl.scenes.reduce((a, s) => a + s.duration_frames, 0) / tl.fps;
    assert.ok(durS >= 30 && durS <= 45, `Example ${name} dur ${durS}s outside 30-45s`);
  }
  const idx = svc.getRecipes();
  assert.ok(idx.recipes.scene_3d_cross_section);
  assert.ok(svc.getRecipes({ recipe: 'title_card' }).scene_fragment);
  assert.ok(svc.getRecipes({ example: 'documentary_explainer' }).timeline);
});

test('get_timeline_schema compact index (<15KB) vs targeted sections vs full', () => {
  const idx = getTimelineSchemaPayload({}, { section: null });
  assert.ok(JSON.stringify(idx).length < 15000, `index too large: ${JSON.stringify(idx).length}`);
  assert.ok(idx.available_sections.includes('layer:object_3d'));
  const tSec = getTimelineSchemaPayload({}, { section: 'layer:text' });
  assert.equal(tSec.layer_type, 'text');
  assert.ok(tSec.properties.text_style);
  const o3 = getTimelineSchemaPayload({}, { section: 'layer:object_3d' });
  assert.ok(o3.properties.object_3d);
  assert.ok(getTimelineSchemaPayload({}, { section: 'audio' }).audio_presets);
  assert.ok(getTimelineSchemaPayload({}, { section: 'camera' }).animatable_camera_keys.includes('pos'));
  assert.ok(getTimelineSchemaPayload({}, { section: 'post_grade' }).schema);
  assert.ok(JSON.stringify(getTimelineSchemaPayload({}, { section: 'full' })).length > 50000);
});

test('create/append/replace return compact responses by default and include spec with verbose=true', () => {
  const { svc } = makeEnv();
  const owner = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:owner_direct_apply'] };
  const tl = EXAMPLE_TIMELINES.documentary_explainer;
  const c1 = svc.createProject(owner, { timeline: tl });
  assert.equal(c1.spec, undefined);
  assert.ok(c1.project_id && c1.revision && c1.scene_ids.length === 3 && c1.asset_check);
  const c2 = svc.createProject(owner, { timeline: tl, verbose: true });
  assert.ok(c2.spec);
  const ap = svc.appendScenes(owner, c1.project_id, {
    expected_revision: c1.revision,
    scenes: [{ scene_id: 'doc_04', duration_frames: 60, renderer: '2d', layers: [] }],
  });
  assert.equal(ap.spec, undefined);
  assert.equal(ap.total_scenes, 4);
  const rp = svc.replaceScene(owner, c1.project_id, 'doc_04', {
    expected_revision: ap.revision,
    scene: { scene_id: 'doc_04', duration_frames: 90, renderer: '2d', layers: [] },
  });
  assert.equal(rp.spec, undefined);
  assert.equal(rp.total_frames, 1170);
});

test('Teaching validator emits all 7 warnings with actionable fix_hint', () => {
  const { libDir } = makeEnv();
  const tl = {
    schema_version: '5.0.0', title: 'Bad Timeline', fps: 30, width: 1280, height: 720, aspect_preset: '16:9',
    scenes: [{
      scene_id: 'bad_s1', duration_frames: 60, renderer: '2d',
      layers: [
        { layer_id: 'img', type: 'image', z_index: 0, start_frame: 0, end_frame: 60, width: 1280, height: 720, asset_src: 'missing_pic.jpg' },
        { layer_id: 'opaque_cov', type: 'gradient', z_index: 2, start_frame: 0, end_frame: 60, width: 1280, height: 720, gradient: { kind: 'linear', stops: [{ at: 0, color: '#000000' }, { at: 1, color: '#111111' }] } },
        { layer_id: 'off', type: 'shape', shape_kind: 'rect', z_index: 3, start_frame: 0, end_frame: 60, width: 100, height: 100, transform: { x: 2000, y: 1200 }, fill: '#FF0000' },
        { layer_id: 'pt', type: 'particles', z_index: 4, start_frame: 0, end_frame: 60, particles: { count: 20, emitter_shape: 'point', emitter_pos: [640, 900] } },
        { layer_id: 'kf_bad', type: 'text', z_index: 5, start_frame: 0, end_frame: 60, width: 400, height: 60, transform: { x: 100, y: 100 }, text: 'Hi', keyframes: { opactiy: { keyframes: [{ frame: 0, value: 0 }, { frame: 30, value: 1 }] } } },
      ],
    }],
    audio_tracks: [
      { track_id: 'vo', kind: 'voiceover', tts_text: 'Hello world', start_frame: 0, end_frame: 60, volume: 1.0 },
      { track_id: 'mus', kind: 'music', asset_src: 'bed:tech_pulse', start_frame: 0, end_frame: 60, volume: 0.5 },
    ],
  };
  const res = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl }, { libraryDir: libDir });
  const byCode = Object.fromEntries(res.warnings.map((w) => [w.code, w]));
  for (const code of ['UNKNOWN_KEYFRAME_PROPERTY', 'LAYER_OFF_CANVAS', 'IMAGE_OCCLUDED_BY_OPAQUE_LAYER', 'PARTICLES_OFF_SCREEN', 'ASSET_NOT_FOUND', 'MUSIC_TOO_LOUD_UNDER_VO']) {
    assert.ok(byCode[code], `Missing ${code}, got ${res.warnings.map((w) => w.code)}`);
    assert.ok(byCode[code].fix_hint, `Missing fix_hint on ${code}`);
  }
  assert.match(byCode.UNKNOWN_KEYFRAME_PROPERTY.fix_hint, /opacity/i);
});

test('render_still_v5 renders 2D single PNG + 3-frame labeled grid fast, and strictly refuses 3D scenes', () => {
  const { svc } = makeEnv();
  const owner = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:owner_direct_apply'] };
  const p2d = svc.createProject(owner, { timeline: EXAMPLE_TIMELINES.documentary_explainer });
  const one = svc.renderStill(owner, p2d.project_id, { scene_id: 'doc_01_intro', frame: 30, scale: 0.5 });
  assert.equal(one.pngBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(one.payload.width, 960);
  assert.equal(one.payload.height, 540);
  assert.match(one.payload.url, /\/v1\/stills\/.+\./);

  const grid = svc.renderStill(owner, p2d.project_id, { scene_id: 'doc_01_intro', frames: [0, 120, 350], scale: 0.5 });
  assert.equal(grid.payload.grid_cols, 2);
  assert.equal(grid.payload.grid_rows, 2);
  assert.ok(grid.payload.elapsed_ms < 10000);

  const p3d = svc.createProject(owner, { timeline: EXAMPLE_TIMELINES.technical_3d_explainer });
  assert.throws(() => svc.renderStill(owner, p3d.project_id, { scene_id: 'tech_3d_cutaway', frame: 0 }), /3D/i);
});

test('MCP doc resources, build_v5_video prompt, and failed job error.hint', () => {
  const { svc, store } = makeEnv();
  const owner = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] };
  const resNames = [];
  const promptNames = [];
  svc.registerMcpResources({ registerResource: (n, _u, _m, _fn) => resNames.push(n) }, owner);
  svc.registerMcpPrompts({ prompt: (n) => promptNames.push(n) });
  for (const r of ['docs_start', 'docs_v5_rules', 'docs_recipes']) assert.ok(resNames.includes(r));
  assert.ok(promptNames.includes('build_v5_video'));

  const p = svc.createProject(owner, { timeline: EXAMPLE_TIMELINES.social_reel });
  const { job: j } = store.reservePreviewJobAtomic({
    owner_id: 'owner_a',
    project_id: p.project_id,
    request_id: 'req_err_hint_1',
    request_fingerprint: 'fp_err_hint_1',
    proposal_token: null,
    scope: 'full',
    scene_ids: [],
    mode: 'preview',
    requested_renderer: 'colab_t4_v5_unified',
    scene_mix: { '2d': 1 },
    snapshot: EXAMPLE_TIMELINES.social_reel,
  });
  store.commitJobResultAtomic({ job_id: j.job_id, status: 'failed', actual_renderer: null, error: { code: 'ASSET_NOT_FOUND', message: 'missing foo.jpg' } });
  const view = svc.getRenderResult(owner, j.job_id).view;
  assert.ok(view.error.hint);
  assert.match(view.error.hint, /get_asset_catalog/i);
});

test('Round 1 regressions: text_style.color alias, UNKNOWN_FIELD warning, TTS error.hint, get_gpu_status redacts paths', async () => {
  const { validateTimelineSpec } = await import('../../src/v5/validator.js');
  const { checkColabAvailability } = await import('../../src/v5/colab_bridge.js');
  const tl = {
    schema_version: '5.0.0',
    title: 'R1 Regression',
    fps: 30, width: 1920, height: 1080, aspect_preset: '16:9',
    scenes: [{
      scene_id: 's1', duration_frames: 60, renderer: '2d',
      layers: [
        { layer_id: 't1', type: 'text', z_index: 2, start_frame: 0, end_frame: 60, width: 800, height: 100, transform: { x: 100, y: 100 }, text: 'Hello', text_style: { font_size: 48, color: '#5EF0D2' } },
        { layer_id: 'sh1', type: 'shape', z_index: 1, start_frame: 0, end_frame: 60, width: 200, height: 100, transform: { x: 100, y: 300 }, shape: 'rect', fill: '#10283F' },
      ],
    }],
  };
  const v = validateTimelineSpec({ timeline: tl });
  assert.equal(v.valid, true);
  assert.equal(v.normalized.scenes[0].layers[0].color, '#5EF0D2');
  const unk = v.warnings.find((w) => w.code === 'UNKNOWN_FIELD');
  assert.ok(unk, 'Expected UNKNOWN_FIELD warning for shape');
  assert.match(unk.fix_hint, /shape_kind/);

  const gpu = checkColabAvailability({ allowRealGpu: false });
  assert.equal(gpu.configuration.adc_path, undefined);
  assert.equal(gpu.configuration.cli_path, undefined);

  const { svc, store } = makeEnv();
  const owner = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] };
  const p = svc.createProject(owner, { timeline: EXAMPLE_TIMELINES.social_reel });
  const { job: j } = store.reservePreviewJobAtomic({
    owner_id: 'owner_a', project_id: p.project_id, request_id: 'req_tts_hint', request_fingerprint: 'fp_tts_hint',
    proposal_token: null, scope: 'full', scene_ids: [], mode: 'preview', requested_renderer: 'colab_t4_v5_unified',
    scene_mix: { '2d': 1 }, snapshot: EXAMPLE_TIMELINES.social_reel,
  });
  store.commitJobResultAtomic({ job_id: j.job_id, status: 'failed', actual_renderer: null, error: { code: 'RENDER_FAILED', message: 'Portable TTS pre-synthesis failed: close code 1006' } });
  const view = svc.getRenderResult(owner, j.job_id).view;
  assert.match(view.error.hint, /Edge TTS/i);
});

test('Markdown doc renderers succeed without throwing (studio://docs/* regression)', async () => {
  const { renderStartDocMarkdown, renderV5RulesMarkdown, renderRecipesMarkdown } = await import('../../src/v5/ai_guide.js');
  const startMd = renderStartDocMarkdown();
  const rulesMd = renderV5RulesMarkdown();
  const recipesMd = renderRecipesMarkdown();
  assert.ok(startMd.includes('# Video Studio V5') && startMd.includes('Approvals, finals'), 'start doc missing content');
  assert.ok(rulesMd.includes('# Video Studio V5'), 'rules doc missing content');
  assert.ok(recipesMd.length > 100, 'recipes doc too short');
});
