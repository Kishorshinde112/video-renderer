import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createV5Store } from '../../src/v5/store.js';
import { createAuthService } from '../../src/v5/auth.js';
import { createV5Service } from '../../src/v5/router.js';
import { getTimelineSchemaPayload } from '../../src/v5/schema.js';
import { validateTimelineSpec } from '../../src/v5/validator.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const FFMPEG = '/data/video-studio/bin/ffmpeg';

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-upg-'));
  const libDir = path.join(tmp, 'library');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // Create a sample image (bright orange PNG) and a 1s MP4 clip with audio
  spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=orange:s=320x180:d=0.1', '-frames:v', '1', path.join(libDir, 'sample_bg.png')], { check: true });
  spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(libDir, 'clip_a.mp4')], { check: true });
  spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=1', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(libDir, 'clip_b.mp4')], { check: true });

  const store = createV5Store({ dataDir, legacyProjectsDir: path.join(tmp, 'legacy') });
  const auth = createAuthService({
    apiKey: 'owner-key-123',
    principals: [
      { key: 'owner-key-123', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:owner_direct_apply', 'studio:full_preview', 'studio:final_render'] },
      { key: 'limited-key-456', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
      { key: 'other-key-789', owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
      { key: 'inspect-key-000', owner_id: 'owner_a', scopes: ['studio:read', 'studio:inspect'] },
    ],
  });
  const svc = createV5Service({
    store,
    auth,
    worker: { getStats: () => ({ backend: 'local', allowRealGpu: false }) },
    publicBaseUrl: 'https://studio-v5-staging.indiannews360.live',
    libraryDir: libDir,
  });
  return { tmp, libDir, dataDir, store, auth, svc };
}

function baseTimeline(extra = {}) {
  return {
    schema_version: '5.0.0',
    title: 'Upgrade Test',
    fps: 30,
    width: 1280,
    height: 720,
    aspect_preset: '16:9',
    scenes: [
      {
        scene_id: 's1',
        duration_frames: 60,
        renderer: '2d',
        layers: [
          { layer_id: 'bg', type: 'image', z_index: 0, start_frame: 0, end_frame: 60, width: 1280, height: 720, asset_src: 'sample_bg.png' },
        ],
      },
    ],
    ...extra,
  };
}

test('Schema exposes animatable_properties, coordinate_and_timing_rules, audio_presets, component_examples', () => {
  const s = getTimelineSchemaPayload({}, { section: 'full' });
  assert.ok(s.animatable_properties.all_layer_keys.includes('trim_end'));
  assert.ok(s.animatable_properties.all_layer_keys.includes('trim_path.end'));
  assert.ok(s.animatable_properties.by_layer_type.vector_path.includes('route_style.marker_progress'));
  assert.match(s.coordinate_and_timing_rules.layer_position, /TOP-LEFT/i);
  assert.match(s.coordinate_and_timing_rules.pivot_vs_anchor, /pivot_x/i);
  assert.match(s.coordinate_and_timing_rules.keyframe_timebase, /SCENE-RELATIVE/i);
  assert.ok(s.audio_presets.sfx.some((x) => x.src === 'synth:water_hiss'));
  assert.ok(s.audio_presets.sfx.some((x) => x.src === 'synth:beep'));
  assert.ok(s.audio_presets.music_beds.some((x) => x.src === 'bed:ambient_maritime'));
  assert.equal(s.audio_presets.default_ducking_under_voiceover, true);
  assert.ok(s.component_examples.gauge);
});

test('Validator warns on unknown keyframe property, unknown asset ID, and missing asset_src', () => {
  const { libDir, svc } = makeEnv();
  const tl = baseTimeline();
  tl.scenes[0].layers.push(
    {
      layer_id: 'txt',
      type: 'text',
      start_frame: 0,
      end_frame: 60,
      text: 'Test',
      keyframes: { bogus_magic_prop: { keyframes: [{ frame: 0, value: 0 }, { frame: 30, value: 1 }] } },
    },
    { layer_id: 'miss_id', type: 'image', start_frame: 0, end_frame: 60, asset_src: 'ast_doesnotexist999' },
    { layer_id: 'miss_file', type: 'image', start_frame: 0, end_frame: 60, asset_src: 'no_such_file.jpg' },
  );
  const res = svc.validateTimeline({ schema_version: '5.0.0', timeline: tl }, { owner_id: 'owner_a' });
  assert.equal(res.valid, true);
  const codes = res.warnings.map((w) => w.code);
  assert.ok(codes.includes('UNKNOWN_KEYFRAME_PROPERTY'), `Expected UNKNOWN_KEYFRAME_PROPERTY in ${codes}`);
  assert.ok(codes.includes('UNKNOWN_ASSET_ID'), `Expected UNKNOWN_ASSET_ID in ${codes}`);
  assert.ok(codes.includes('ASSET_NOT_FOUND'), `Expected ASSET_NOT_FOUND in ${codes}`);

  // Direct validator without assetService still catches missing library filename
  const res2 = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl }, { libraryDir: libDir });
  assert.ok(res2.warnings.some((w) => w.code === 'ASSET_NOT_FOUND'));
});

test('Large timeline (>=100KB) via timeline_asset + append_scenes_v5 + replace_scene_v5 + concurrency conflict', () => {
  const { libDir, svc, store } = makeEnv();
  const owner = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] };
  const big = baseTimeline({ title: 'Big 110KB Timeline', scenes: [] });
  const padText = 'Ultrasonic hatch cover tightness inspection verification note. '.repeat(25);
  for (let i = 0; i < 65; i++) {
    big.scenes.push({
      scene_id: `sc_${String(i).padStart(2, '0')}`,
      duration_frames: 60,
      renderer: '2d',
      metadata: { note: padText },
      layers: [{ layer_id: 'bg', type: 'image', start_frame: 0, end_frame: 60, width: 1280, height: 720, asset_src: 'sample_bg.png' }],
    });
  }
  const bigJson = JSON.stringify(big);
  assert.ok(bigJson.length >= 100 * 1024, `Expected >=100KB got ${bigJson.length}`);
  fs.writeFileSync(path.join(libDir, 'big_110kb.json'), bigJson);

  const created = svc.createProject(owner, { timeline_asset: 'big_110kb.json' });
  assert.equal(created.scene_ids.length, 65);
  assert.equal(created.loaded_from_asset.timeline_asset, 'big_110kb.json');

  // append_scenes_v5
  const appended = svc.appendScenes(owner, created.project_id, {
    expected_revision: created.revision,
    scenes: [{ scene_id: 'sc_65', duration_frames: 45, renderer: '2d', layers: [] }],
  });
  assert.equal(appended.total_scenes, 66);
  assert.throws(() => svc.appendScenes(owner, created.project_id, {
    expected_revision: created.revision, // stale!
    scenes: [{ scene_id: 'sc_66', duration_frames: 45, renderer: '2d', layers: [] }],
  }), /Expected revision/);

  // replace_scene_v5
  const replaced = svc.replaceScene(owner, created.project_id, 'sc_65', {
    expected_revision: appended.revision,
    scene: { scene_id: 'sc_65', duration_frames: 90, renderer: '2d', layers: [] },
  });
  assert.equal(replaced.scene_id, 'sc_65');
  assert.equal(store.getProject(created.project_id, 'owner_a').spec.scenes[65].duration_frames, 90);
});

test('concat_renders_v5 joins 2 finished MP4s with audio continuity and enforces owner isolation', () => {
  const { libDir, svc, store } = makeEnv();
  const ownerA = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] };
  const ownerB = { owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview'] };
  const prj = svc.createProject(ownerA, { timeline: baseTimeline() });
  const ca = path.join(libDir, 'clip_a.mp4');
  const cb = path.join(libDir, 'clip_b.mp4');
  const j1 = store.createSyntheticReadyJob({
    owner_id: 'owner_a', project_id: prj.project_id, duration_seconds: 1.0,
    artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: ca, bytes: fs.statSync(ca).size, sha256: 'aa' }],
  });
  const j2 = store.createSyntheticReadyJob({
    owner_id: 'owner_a', project_id: prj.project_id, duration_seconds: 1.0,
    artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: cb, bytes: fs.statSync(cb).size, sha256: 'bb' }],
  });
  // ownerB cannot concat ownerA's jobs
  assert.throws(() => svc.concatRenders(ownerB, { job_ids: [j1.job_id, j2.job_id] }));
  const cat = svc.concatRenders(ownerA, { job_ids: [j1.job_id, j2.job_id], title: 'Joined AB' });
  assert.equal(cat.status, 'ready');
  assert.equal(cat.actual_renderer, 'ffmpeg_concat_v5');
  assert.ok(cat.duration_seconds >= 1.9 && cat.duration_seconds <= 2.2, `Got dur=${cat.duration_seconds}`);
});

test('Owner approval: studio:apply works directly, limited key gets 403, one-click link unlocks apply', () => {
  const { svc } = makeEnv();
  const ownerFull = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:owner_direct_apply', 'studio:final_render'] };
  const ownerLimited = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] };

  const p = svc.createProject(ownerFull, { timeline: baseTimeline() });
  const prop1 = svc.proposeSceneEdit(ownerLimited, p.project_id, {
    scene_id: 's1',
    expected_revision: p.revision,
    patch: [{ op: 'replace', path: '/duration_frames', value: 75 }],
  });

  // Limited key without token (even with forged approved:true) must be rejected
  assert.throws(() => svc.applySceneEdit(ownerLimited, p.project_id, {
    proposal_token: prop1.proposal_token, expected_revision: p.revision, approved: true,
  }), /approval/i);

  // One-click approval link flow unlocks limited key
  const reqObj = svc.createOwnerApprovalRequest(ownerLimited, {
    project_id: p.project_id, action: 'scene_edit', proposal_token: prop1.proposal_token,
  });
  assert.match(reqObj.approval_url, /\/v1\/approvals\/click\//);
  const tok = reqObj.approval_url.split('/click/')[1];
  const approved = svc.approveClickToken(tok);
  assert.equal(approved.status, 'approved');
  const applied1 = svc.applySceneEdit(ownerLimited, p.project_id, {
    proposal_token: prop1.proposal_token, expected_revision: p.revision, approval_request_id: reqObj.approval_request_id,
  });
  assert.ok(applied1.revision !== p.revision);

  // Owner with studio:apply scope applies directly without approval_token
  const prop2 = svc.proposeSceneEdit(ownerFull, p.project_id, {
    scene_id: 's1',
    expected_revision: applied1.revision,
    patch: [{ op: 'replace', path: '/duration_frames', value: 90 }],
  });
  const applied2 = svc.applySceneEdit(ownerFull, p.project_id, {
    proposal_token: prop2.proposal_token, expected_revision: applied1.revision,
  });
  assert.ok(applied2.revision !== applied1.revision);
});

test('Python renderer: gradient alpha reveal, ping_pong/cycle loops, trim_path.end alias, parameterised composition_ref', () => {
  const { libDir } = makeEnv();
  const py = `
import sys, json, numpy as np
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
import render_frames as rf

# 1. hex_to_rgba handles rgba/rgb/#RGBA/transparent
assert rf.hex_to_rgba('rgba(6, 10, 18, 0.0)') == (6, 10, 18, 0)
assert rf.hex_to_rgba('rgba(6, 10, 18, 0.5)')[3] == 128
assert rf.hex_to_rgba('transparent') == (0, 0, 0, 0)

# 2. Gradient CPU alpha compositing over bright orange image
sc = {
    'scene_id': 'gs', 'duration_frames': 10, 'renderer': '2d',
    'layers': [
        {'layer_id': 'bg', 'type': 'background', 'z_index': 0, 'start_frame': 0, 'end_frame': 10, 'fill': '#FF7700'},
        {'layer_id': 'gr', 'type': 'gradient', 'z_index': 1, 'start_frame': 0, 'end_frame': 10,
         'gradient': {'kind': 'linear', 'angle': 90, 'stops': [{'at': 0.0, 'color': 'rgba(6,10,18,0.92)'}, {'at': 1.0, 'color': 'rgba(6,10,18,0.0)'}]}},
    ],
}
_, img = rf._render_scene_frame_core(sc, 0, 0, 320, 180, 30, '#000000', {}, ${JSON.stringify(libDir)}, {}, gpu_comp=None)
arr = np.array(img)
assert arr[-4, 160, 0] > 220 and arr[-4, 160, 1] > 100, f"Bottom should show orange, got {arr[-4, 160]}"
assert arr[4, 160, 0] < 40, f"Top should be dark scrim, got {arr[4, 160]}"

# 3. eval_track cycle + ping_pong
tr_cyc = {'loop': 'cycle', 'keyframes': [{'frame': 0, 'value': 0}, {'frame': 10, 'value': 100, 'easing': {'type': 'linear'}}]}
assert abs(rf.eval_track(tr_cyc, 15, 0) - 50) < 0.1
tr_pp = {'loop': 'ping_pong', 'keyframes': [{'frame': 0, 'value': 0}, {'frame': 10, 'value': 100, 'easing': {'type': 'linear'}}]}
assert abs(rf.eval_track(tr_pp, 15, 0) - 50) < 0.1
assert abs(rf.eval_track(tr_pp, 20, 0) - 0) < 0.1

# 4. trim_path.end alias helper
assert rf._kf_get({'trim_path.end': {'keyframes': []}}, 'trim_end', 'trim_path.end') is not None

# 5. Parameterised composition_ref renders distinct gauges
comp = {
    'composition_id': 'g_comp', 'width': 160, 'height': 160, 'duration_frames': 30,
    'params_schema': {'label': {'default': 'DEF'}, 'color': {'default': '#38BDF8'}, 'val': {'default': 50}},
    'layers': [
        {'layer_id': 'box', 'type': 'shape', 'shape_kind': 'rect', 'z_index': 1, 'start_frame': 0, 'end_frame': 30, 'width': 140, 'height': 140, 'transform': {'x': 10, 'y': 10}, 'fill': '{{color}}'},
        {'layer_id': 'txt', 'type': 'text', 'z_index': 2, 'start_frame': 0, 'end_frame': 30, 'width': 140, 'height': 60, 'transform': {'x': 10, 'y': 50}, 'text': '{{val}}% {{label}}', 'text_style': {'font_size': 22, 'color': '#FFFFFF', 'align': 'center'}},
    ],
}
sc_c = {
    'scene_id': 'cs', 'duration_frames': 30, 'renderer': '2d',
    'layers': [
        {'layer_id': 'g1', 'type': 'composition_ref', 'z_index': 1, 'start_frame': 0, 'end_frame': 30, 'width': 160, 'height': 160, 'transform': {'x': 10, 'y': 10}, 'composition_ref': {'composition_id': 'g_comp', 'params': {'val': 20, 'label': 'A', 'color': '#EF4444'}}},
        {'layer_id': 'g2', 'type': 'composition_ref', 'z_index': 1, 'start_frame': 0, 'end_frame': 30, 'width': 160, 'height': 160, 'transform': {'x': 200, 'y': 10}, 'composition_ref': {'composition_id': 'g_comp', 'params': {'val': 85, 'label': 'B', 'color': '#10B981'}}},
    ],
}
_, img_c = rf._render_scene_frame_core(sc_c, 0, 0, 400, 200, 30, '#000000', {}, ${JSON.stringify(libDir)}, {'g_comp': comp}, gpu_comp=None)
ac = np.array(img_c)
assert ac[30, 50, 0] > 200 and ac[30, 50, 1] < 100, f"Gauge 1 should be red, got {ac[30,50]}"
assert ac[30, 240, 1] > 150 and ac[30, 240, 0] < 80, f"Gauge 2 should be green, got {ac[30,240]}"
print('PY_RENDER_CHECKS_OK')
`;
  const r = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `Python failed: ${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /PY_RENDER_CHECKS_OK/);
});

test('Python audio_mix: new SFX presets, music beds, and default VO ducking (with opt-out)', () => {
  const { tmp, libDir } = makeEnv();
  const outWav = path.join(tmp, 'mix_duck.wav');
  const outWavNo = path.join(tmp, 'mix_noduck.wav');
  const py = `
import sys, json
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
import audio_mix as am

tracks = [
    {'track_id': 'vo1', 'kind': 'voiceover', 'asset_src': 'synth:voice', 'start_frame': 0, 'end_frame': 60, 'volume': 1.0},
    {'track_id': 'mus1', 'kind': 'music', 'asset_src': 'bed:ambient_maritime', 'start_frame': 0, 'end_frame': 60, 'volume': 0.8},
    {'track_id': 'sfx1', 'kind': 'sfx', 'asset_src': 'synth:beep', 'start_frame': 5, 'end_frame': 15, 'volume': 0.7},
    {'track_id': 'sfx2', 'kind': 'sfx', 'asset_src': 'synth:water_hiss', 'start_frame': 20, 'end_frame': 50, 'volume': 0.5},
    {'track_id': 'sfx3', 'kind': 'sfx', 'asset_src': 'synth:tick', 'start_frame': 30, 'end_frame': 35, 'volume': 0.6},
    {'track_id': 'sfx4', 'kind': 'sfx', 'asset_src': 'synth:whoosh', 'start_frame': 40, 'end_frame': 55, 'volume': 0.6},
]
qc = am.mix_audio_tracks(tracks, 30.0, 60, ${JSON.stringify(libDir)}, ${JSON.stringify(outWav)})
assert qc['track_metrics']['mus1']['ducked'] is True, qc['track_metrics']
assert qc['track_metrics']['mus1']['auto_ducked'] is True, qc['track_metrics']
assert qc['track_metrics']['mus1']['duck_attenuation_db'] > 0, qc['track_metrics']

# Opt-out via duck_under: []
tracks_no = [
    {'track_id': 'vo1', 'kind': 'voiceover', 'asset_src': 'synth:voice', 'start_frame': 0, 'end_frame': 60, 'volume': 1.0},
    {'track_id': 'mus1', 'kind': 'music', 'asset_src': 'bed:tech_pulse', 'start_frame': 0, 'end_frame': 60, 'volume': 0.7, 'duck_under': []},
]
qc_no = am.mix_audio_tracks(tracks_no, 30.0, 60, ${JSON.stringify(libDir)}, ${JSON.stringify(outWavNo)})
assert qc_no['track_metrics']['mus1']['ducked'] is False
print('PY_AUDIO_CHECKS_OK', json.dumps(qc['track_metrics']['mus1']))
`;
  const r = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `Audio test failed: ${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /PY_AUDIO_CHECKS_OK/);
});

test('create_project_v5_from_asset, register_asset(.json), rollback_project owner approval, and concat issue_result_link', () => {
  const { libDir, svc, store } = makeEnv();
  const ownerFull = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:owner_direct_apply', 'studio:full_preview', 'studio:final_render'] };
  const ownerLimited = { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview'] };

  // Write valid JSON timeline file to library and register via register_asset(library_filename)
  const tl = baseTimeline({ title: 'From Asset MCP Test' });
  fs.writeFileSync(path.join(libDir, 'mcp_from_asset.json'), JSON.stringify(tl));
  const toolHandlers = new Map();
  svc.registerMcpTools({ tool: (name, _desc, _schema, fn) => toolHandlers.set(name, fn) }, ownerFull);
  assert.ok(toolHandlers.has('create_project_v5_from_asset'));
  assert.ok(toolHandlers.has('append_scenes_v5'));
  assert.ok(toolHandlers.has('replace_scene_v5'));
  assert.ok(toolHandlers.has('concat_renders_v5'));

  // Direct create_project_v5_from_asset
  const created = svc.createProject(ownerFull, { timeline_asset: 'mcp_from_asset.json' });
  assert.equal(created.loaded_from_asset.timeline_asset, 'mcp_from_asset.json');

  // Append a scene so we have 2 revisions to roll back between
  const rev2 = svc.appendScenes(ownerFull, created.project_id, {
    expected_revision: created.revision,
    scenes: [{ scene_id: 's2_rb', duration_frames: 30, renderer: '2d', layers: [] }],
  });

  // Limited key without token gets APPROVAL_REQUIRED on rollback
  assert.throws(() => svc.rollbackProject(ownerLimited, created.project_id, {
    target_revision: created.revision, expected_revision: rev2.revision, approved: true,
  }), /approval/i);

  // One-click approval unlocks limited key rollback
  const rbReq = svc.createOwnerApprovalRequest(ownerLimited, {
    project_id: created.project_id, action: 'rollback', target_revision: created.revision,
  });
  svc.approveClickToken(rbReq.approval_url.split('/click/')[1]);
  const rb1 = svc.rollbackProject(ownerLimited, created.project_id, {
    target_revision: created.revision, expected_revision: rev2.revision, approval_request_id: rbReq.approval_request_id,
  });
  assert.ok(rb1.revision !== rev2.revision);

  // Owner with studio:owner_direct_apply rolls back directly without token
  const rb2 = svc.rollbackProject(ownerFull, created.project_id, {
    target_revision: rev2.revision, expected_revision: rb1.revision,
  });
  assert.ok(rb2.revision !== rb1.revision);

  // concat_renders_v5 artifact works with issue_result_link
  const ca = path.join(libDir, 'clip_a.mp4');
  const cb = path.join(libDir, 'clip_b.mp4');
  const j1 = store.createSyntheticReadyJob({ owner_id: 'owner_a', project_id: created.project_id, duration_seconds: 1.0, artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: ca, bytes: fs.statSync(ca).size, sha256: 'aa' }] });
  const j2 = store.createSyntheticReadyJob({ owner_id: 'owner_a', project_id: created.project_id, duration_seconds: 1.0, artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: cb, bytes: fs.statSync(cb).size, sha256: 'bb' }] });
  const cat = svc.concatRenders(ownerFull, { job_ids: [j1.job_id, j2.job_id], title: 'Link Test' });
  const link = svc.issueResultLink(ownerFull, cat.job_id, { artifact_id: cat.artifacts[0].artifact_id });
  assert.match(link.url, /\/v1\/delivery\//);
});
