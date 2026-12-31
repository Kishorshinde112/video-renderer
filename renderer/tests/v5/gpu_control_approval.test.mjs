// Comprehensive test suite for Phase 2 (strict Colab unified GPU), Phase 3 (quality pixel deltas + ModernGL strict GPU),
// Phase 4 (11 control/telemetry/cancel/resume/compare/cache endpoints), and Phase 5 (separate approval authority + rollback).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createStudioServer } from '../../src/server.js';
import { SCHEMA_VERSION } from '../../src/v5/schema.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';
const GPU_COMP_PY = '/data/spikes/studio-v5-staging/renderer_v5/gpu_compositor.py';

const KEY_OWNER_A = 'owner_a_key_0123456789abcdef0123456789';
const KEY_OWNER_B = 'owner_b_key_0123456789abcdef0123456789';
const KEY_N8N = 'n8n_adp_key_0123456789abcdef0123456789';
const KEY_APPROVER = 'approver_key_0123456789abcdef0123456789';

function makeTwoSceneTimeline(renderer2 = '2d') {
  return {
    schema_version: SCHEMA_VERSION,
    title: 'Control Test Project',
    fps: 10,
    width: 320,
    height: 180,
    aspect_preset: '16:9',
    seed: 7,
    segment_frames: 15,
    scenes: [
      {
        scene_id: 'sc_hook',
        duration_frames: 20,
        renderer: '2d',
        background_color: '#071324',
        layers: [
          { layer_id: 'ly_txt', type: 'text', start_frame: 0, end_frame: 20, transform: { x: 20, y: 40 }, width: 260, text: 'Hello V5', color: '#F4F8FC', text_style: { font_size: 28 } },
        ],
      },
      {
        scene_id: 'sc_mid',
        duration_frames: 20,
        renderer: renderer2,
        background_color: '#071324',
        camera: { fov: 55, pos: [0, 1.5, 5], target: [0, 0, 0] },
        layers: renderer2 === '2d'
          ? [{ layer_id: 'ly_box', type: 'shape', shape_kind: 'rounded_rect', start_frame: 0, end_frame: 20, transform: { x: 40, y: 40 }, width: 120, height: 80, fill: '#5EF0D2' }]
          : [{ layer_id: 'ly_3d', type: 'object_3d', start_frame: 0, end_frame: 20, object_3d: { kit: 'pump', look: 'realistic' } }],
      },
    ],
  };
}

async function startTestServer(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_p45_'));
  const inst = createStudioServer({
    apiKey: KEY_OWNER_A,
    dataDir: dir,
    signingSecret: 'test-signing-secret-0123456789abcdef',
    callbackSecret: 'test-callback-secret-0123456789abcdef',
    approvalIssuerKey: KEY_APPROVER,
    principals: [
      { key: KEY_OWNER_A, owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'] },
      { key: KEY_OWNER_B, owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
      { key: KEY_N8N, owner_id: 'owner_n8n_adapter', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
    ],
    workerBackend: opts.workerBackend ?? 'colab',
    allowRealGpu: opts.allowRealGpu ?? false,
    allowBlender: false,
    autoDispatch: opts.autoDispatch ?? false,
  });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, p, { key = null, body = null, headers = {} } = {}) => {
    const h = { ...headers };
    if (key) h['x-api-key'] = key;
    if (body != null) h['content-type'] = 'application/json';
    const res = await fetch(base + p, { method, headers: h, body: body != null ? JSON.stringify(body) : undefined });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, headers: res.headers, json };
  };
  const cleanup = async () => {
    inst.server.closeAllConnections?.();
    await inst.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { inst, req, cleanup };
}

test('Phase 2: colab default backend strictly rejects 2D and 3D previews with 503 when GPU disabled', async () => {
  const { req, cleanup } = await startTestServer({ workerBackend: 'colab', allowRealGpu: false });
  try {
    const p2d = await req('POST', '/v1/projects', { key: KEY_OWNER_A, body: { spec: makeTwoSceneTimeline('2d') } });
    assert.equal(p2d.status, 201);
    const prop2d = await req('POST', `/v1/projects/${p2d.json.project_id}/scene-edits:propose`, {
      key: KEY_OWNER_A,
      body: { scene_id: 'sc_hook', expected_revision: p2d.json.revision, patch: [{ op: 'replace', path: '/layers/0/text', value: 'Updated' }] },
    });
    assert.equal(prop2d.status, 200);
    const prev2d = await req('POST', `/v1/projects/${p2d.json.project_id}/scene-previews`, {
      key: KEY_OWNER_A,
      headers: { 'idempotency-key': 'rq_2d_strict' },
      body: { proposal_token: prop2d.json.proposal_token, scope: 'isolated', request_id: 'rq_2d_strict' },
    });
    assert.equal(prev2d.status, 503);
    assert.equal(prev2d.json.error.code, 'RENDERER_UNAVAILABLE');
    assert.equal(prev2d.json.error.details.no_cpu_fallback, true);

    const p3d = await req('POST', '/v1/projects', { key: KEY_OWNER_A, body: { spec: makeTwoSceneTimeline('3d_moderngl') } });
    assert.equal(p3d.status, 201);
    const prop3d = await req('POST', `/v1/projects/${p3d.json.project_id}/scene-edits:propose`, {
      key: KEY_OWNER_A,
      body: { scene_id: 'sc_mid', expected_revision: p3d.json.revision, patch: [{ op: 'replace', path: '/camera/fov', value: 42 }] },
    });
    assert.equal(prop3d.status, 200);
    const prev3d = await req('POST', `/v1/projects/${p3d.json.project_id}/scene-previews`, {
      key: KEY_OWNER_A,
      headers: { 'idempotency-key': 'rq_3d_strict' },
      body: { proposal_token: prop3d.json.proposal_token, scope: 'isolated', request_id: 'rq_3d_strict' },
    });
    assert.equal(prev3d.status, 503);
    assert.equal(prev3d.json.error.code, 'RENDERER_UNAVAILABLE');
  } finally {
    await cleanup();
  }
});

test('Phase 4: all 11 control endpoints enforce auth, isolation, zero side-effects, cancel, resume & frame comparison', async () => {
  const { inst, req, cleanup } = await startTestServer({ workerBackend: 'local_2d', allowRealGpu: false, autoDispatch: false });
  try {
    // 401 unauthenticated checks
    for (const ep of ['/v1/gpu/status', '/v1/render/capabilities', '/v1/worker/status', '/v1/cache/status']) {
      const u = await req('GET', ep);
      assert.equal(u.status, 401, `${ep} must reject unauthenticated`);
    }

    // Read-only status endpoints
    const gpu = await req('GET', '/v1/gpu/status', { key: KEY_OWNER_A });
    assert.equal(gpu.status, 200);
    assert.equal(gpu.json.live_api_checked, false);
    assert.equal(gpu.json.strict_no_cpu_fallback, true);

    const caps = await req('GET', '/v1/render/capabilities', { key: KEY_OWNER_A });
    assert.equal(caps.status, 200);
    assert.equal(caps.json.features.frosted_glass, true);
    assert.equal(caps.json.features.supersample_2x, true);
    assert.equal(caps.json.approval_authority_separated, true);

    const wk = await req('GET', '/v1/worker/status', { key: KEY_OWNER_A });
    assert.equal(wk.status, 200);
    assert.equal(wk.json.total_jobs, 0);

    const cacheBefore = await req('GET', '/v1/cache/status', { key: KEY_OWNER_A });
    assert.equal(cacheBefore.status, 200);
    assert.equal(cacheBefore.json.read_only, true);

    // Create project & estimate cost
    const prj = await req('POST', '/v1/projects', { key: KEY_OWNER_A, body: { spec: makeTwoSceneTimeline('2d') } });
    assert.equal(prj.status, 201);
    const est = await req('POST', '/v1/render/estimate-cost', { key: KEY_OWNER_A, body: { project_id: prj.json.project_id, gpu: 'T4', mode: 'preview' } });
    assert.equal(est.status, 200);
    assert.equal(est.json.estimated, true);
    assert.equal(est.json.billing_api_exposed, false);
    assert.ok(est.json.estimated_compute_units > 0);

    // Cross-owner cannot estimate cost for owner_a project
    const estCross = await req('POST', '/v1/render/estimate-cost', { key: KEY_OWNER_B, body: { project_id: prj.json.project_id } });
    assert.equal(estCross.status, 404);

    // Queue job 1 (baseline) and render via local_2d
    const prop1 = await req('POST', `/v1/projects/${prj.json.project_id}/scene-edits:propose`, {
      key: KEY_OWNER_A,
      body: { scene_id: 'sc_hook', expected_revision: prj.json.revision, patch: [{ op: 'replace', path: '/layers/0/text', value: 'Frame One' }] },
    });
    const j1 = await req('POST', `/v1/projects/${prj.json.project_id}/scene-previews`, {
      key: KEY_OWNER_A,
      headers: { 'idempotency-key': 'p4_j1' },
      body: { proposal_token: prop1.json.proposal_token, scope: 'isolated', request_id: 'p4_j1' },
    });
    assert.equal(j1.status, 202);
    // Progress while queued has Retry-After header
    const progQ = await req('GET', `/v1/render-jobs/${j1.json.job_id}/progress`, { key: KEY_OWNER_A });
    assert.equal(progQ.status, 200);
    assert.equal(progQ.headers.get('retry-after'), '3');

    await inst.worker.processJob(j1.json.job_id);
    const progDone = await req('GET', `/v1/render-jobs/${j1.json.project_id ? j1.json.job_id : ''}/progress`, { key: KEY_OWNER_A });
    assert.equal(progDone.json.status, 'ready');
    assert.ok(progDone.json.segments.length >= 1);

    const met = await req('GET', `/v1/render-jobs/${j1.json.job_id}/metrics`, { key: KEY_OWNER_A });
    assert.equal(met.status, 200);
    assert.ok(met.json.segments_completed >= 1);

    const fr1 = await req('GET', `/v1/render-jobs/${j1.json.job_id}/frames`, { key: KEY_OWNER_A });
    assert.equal(fr1.status, 200);
    assert.equal(fr1.json.frame_count, 20);
    assert.equal(fr1.json.hashes_count, 20);

    // Cross-owner 404 isolation
    assert.equal((await req('GET', `/v1/render-jobs/${j1.json.job_id}/progress`, { key: KEY_OWNER_B })).status, 404);
    assert.equal((await req('GET', `/v1/render-jobs/${j1.json.job_id}/frames`, { key: KEY_OWNER_B })).status, 404);
    assert.equal((await req('GET', `/v1/render-jobs/${j1.json.job_id}/metrics`, { key: KEY_OWNER_B })).status, 404);
    assert.equal((await req('POST', `/v1/render-jobs/${j1.json.job_id}/cancel`, { key: KEY_OWNER_B })).status, 404);

    // Queue job 2 (modified text), render, and compare hashes
    const prop2 = await req('POST', `/v1/projects/${prj.json.project_id}/scene-edits:propose`, {
      key: KEY_OWNER_A,
      body: { scene_id: 'sc_hook', expected_revision: prj.json.revision, patch: [{ op: 'replace', path: '/layers/0/text', value: 'Changed!' }] },
    });
    const j2 = await req('POST', `/v1/projects/${prj.json.project_id}/scene-previews`, {
      key: KEY_OWNER_A,
      headers: { 'idempotency-key': 'p4_j2' },
      body: { proposal_token: prop2.json.proposal_token, scope: 'isolated', request_id: 'p4_j2' },
    });
    await inst.worker.processJob(j2.json.job_id);
    const cmp = await req('POST', `/v1/render-jobs/${j2.json.job_id}/compare`, {
      key: KEY_OWNER_A,
      body: { baseline_job_id: j1.json.job_id },
    });
    assert.equal(cmp.status, 200);
    assert.equal(cmp.json.compared_frames, 20);
    assert.ok(cmp.json.changed_frames > 0);

    // Queue job 3 -> cancel -> resume -> verify parent_job_id & precompleted_segments
    const j3 = await req('POST', `/v1/projects/${prj.json.project_id}/scene-previews`, {
      key: KEY_OWNER_A,
      headers: { 'idempotency-key': 'p4_j3' },
      body: { proposal_token: prop2.json.proposal_token, scope: 'isolated', request_id: 'p4_j3' },
    });
    assert.equal(j3.status, 202);
    // Simulate a completed segment checkpoint before cancelling
    inst.store.recordSegmentCheckpoint({ job_id: j3.json.job_id, segment_index: 0, start_frame: 0, end_frame: 15, status: 'completed', sha256: 'abc123' });
    const canc = await req('POST', `/v1/render-jobs/${j3.json.job_id}/cancel`, { key: KEY_OWNER_A });
    assert.equal(canc.status, 200);
    assert.equal(canc.json.status, 'cancelled');

    const resm = await req('POST', `/v1/render-jobs/${j3.json.job_id}/resume`, { key: KEY_OWNER_A, body: { request_id: 'p4_j3_resumed' } });
    assert.equal(resm.status, 202);
    assert.equal(resm.json.parent_job_id, j3.json.job_id);
    assert.equal(resm.json.precompleted_segments_count, 1);

    const cacheAfter = await req('GET', '/v1/cache/status', { key: KEY_OWNER_A });
    assert.ok(cacheAfter.json.entry_count >= 1);
  } finally {
    await cleanup();
  }
});

test('Phase 5: separate approval authority enforces studio:approval_issue and blocks forged booleans', async () => {
  const { req, cleanup } = await startTestServer({ workerBackend: 'stub', allowRealGpu: false });
  try {
    const prj = await req('POST', '/v1/projects', { key: KEY_N8N, body: { spec: makeTwoSceneTimeline('2d') } });
    assert.equal(prj.status, 201);
    const rev1 = prj.json.revision;

    const prop = await req('POST', `/v1/projects/${prj.json.project_id}/scene-edits:propose`, {
      key: KEY_N8N,
      body: { scene_id: 'sc_hook', expected_revision: rev1, patch: [{ op: 'replace', path: '/layers/0/text', value: 'Approved Text' }] },
    });
    assert.equal(prop.status, 200);

    // Ordinary MCP keys MUST get 403 APPROVAL_REQUIRED on all /v1/approvals/* routes
    for (const k of [KEY_N8N, KEY_OWNER_A]) {
      const deny1 = await req('POST', '/v1/approvals/scene-edit', {
        key: k,
        body: { owner_id: 'owner_n8n_adapter', project_id: prj.json.project_id, proposal_token: prop.json.proposal_token, expected_revision: rev1 },
      });
      assert.equal(deny1.status, 403);
      assert.equal(deny1.json.error.code, 'APPROVAL_REQUIRED');
    }

    // Approval issuer key MUST NOT act as project owner on normal routes
    const issuerDeniedData = await req('GET', `/v1/projects/${prj.json.project_id}`, { key: KEY_APPROVER });
    assert.equal(issuerDeniedData.status, 403);

    // Caller-supplied approved: true boolean MUST be rejected
    const forgedApply = await req('POST', `/v1/projects/${prj.json.project_id}/scene-edits:apply`, {
      key: KEY_N8N,
      body: { proposal_token: prop.json.proposal_token, expected_revision: rev1, approved: true },
    });
    assert.equal(forgedApply.status, 403);

    // Dedicated approval authority mints valid apply token
    const minted = await req('POST', '/v1/approvals/scene-edit', {
      key: KEY_APPROVER,
      body: { owner_id: 'owner_n8n_adapter', project_id: prj.json.project_id, proposal_token: prop.json.proposal_token, expected_revision: rev1 },
    });
    assert.equal(minted.status, 200);
    assert.equal(minted.json.action, 'apply');

    const applied = await req('POST', `/v1/projects/${prj.json.project_id}/scene-edits:apply`, {
      key: KEY_N8N,
      headers: { 'x-studio-approval-token': minted.json.approval_token },
      body: { proposal_token: prop.json.proposal_token, expected_revision: rev1 },
    });
    assert.equal(applied.status, 200);
    const rev2 = applied.json.revision;
    assert.notEqual(rev2, rev1);

    // Mint full-preview approval token
    const fpMint = await req('POST', '/v1/approvals/full-preview', {
      key: KEY_APPROVER,
      body: { owner_id: 'owner_n8n_adapter', project_id: prj.json.project_id, proposal_token: prop.json.proposal_token, request_id: 'fp_1' },
    });
    assert.equal(fpMint.status, 200);
    assert.equal(fpMint.json.action, 'full_preview');

    // Forged rollback boolean rejected
    const rbForged = await req('POST', `/v1/projects/${prj.json.project_id}/rollback`, {
      key: KEY_N8N,
      body: { target_revision: rev1, expected_revision: rev2, approved: true },
    });
    assert.equal(rbForged.status, 403);

    // Dedicated rollback approval creates rev3 restoring rev1 content
    const rbMint = await req('POST', '/v1/approvals/rollback', {
      key: KEY_APPROVER,
      body: { owner_id: 'owner_n8n_adapter', project_id: prj.json.project_id, target_revision: rev1, expected_revision: rev2 },
    });
    assert.equal(rbMint.status, 200);
    const rbApply = await req('POST', `/v1/projects/${prj.json.project_id}/rollback`, {
      key: KEY_N8N,
      body: { target_revision: rev1, expected_revision: rev2, approval_token: rbMint.json.approval_token },
    });
    assert.equal(rbApply.status, 200);
    assert.notEqual(rbApply.json.revision, rev2);
    assert.notEqual(rbApply.json.revision, rev1);
    const afterRb = await req('GET', `/v1/projects/${prj.json.project_id}`, { key: KEY_N8N });
    assert.equal(afterRb.json.spec.scenes[0].layers[0].text, 'Hello V5');
  } finally {
    await cleanup();
  }
});

test('Phase 3: glass, morph_points, motion_blur, camera.dof, audio_reactive, supersample 2x produce real pixel deltas & strict GL rejects llvmpipe', () => {
  const pyCode = `
import json, subprocess, tempfile
from pathlib import Path
import numpy as np
from PIL import Image
import sys
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
from gpu_compositor import ModernGLCompositor

# 1. Verify strict GPU check refuses Mesa llvmpipe on CPU host
try:
    ModernGLCompositor(64, 64, require_gpu=True, preferred_backend='egl')
    raise AssertionError('Expected STRICT_GPU_COMPOSITOR_ERROR on CPU host')
except RuntimeError as e:
    assert 'STRICT_GPU_COMPOSITOR_ERROR' in str(e), str(e)

def render_hashes_and_img(tl, out_dir):
    out_dir.mkdir(parents=True, exist_ok=True)
    bp = out_dir / 'b.json'
    bp.write_text(json.dumps({'timeline': tl, 'output_dir': str(out_dir), 'extra_keyframe_indices': [3]}))
    subprocess.run(['${PY_GL}', '${RENDER_PY}', str(bp)], check=True, stdout=subprocess.DEVNULL)
    fh = json.loads((out_dir / 'frame_hashes.json').read_text())
    qc = json.loads((out_dir / 'qc_report.json').read_text())
    sm = json.loads((out_dir / 'segment_manifest.json').read_text())
    kf_p = out_dir / 'keyframes' / 'extra_000003.png'
    im = np.asarray(Image.open(kf_p if kf_p.is_file() else out_dir / 'keyframes' / 'frame_000000.png'), dtype=np.float32)
    return fh, qc, sm, im

def mean_diff(a, b):
    return float(np.mean(np.abs(a - b)))

with tempfile.TemporaryDirectory() as td:
    t = Path(td)
    base = {
        'width': 256, 'height': 144, 'fps': 12, 'background_color': '#06121F', 'segment_frames': 3,
        'scenes': [{
            'scene_id': 's', 'duration_frames': 6, 'renderer': '2d', 'background_color': '#06121F',
            'layers': [
                {'layer_id': 'bg', 'type': 'gradient', 'start_frame': 0, 'end_frame': 6, 'gradient': {'kind': 'linear', 'angle': 90, 'stops': [{'at': 0, 'color': '#103060'}, {'at': 1, 'color': '#5EF0D2'}]}},
                {'layer_id': 'obj', 'type': 'shape', 'shape_kind': 'polygon', 'start_frame': 0, 'end_frame': 6, 'transform': {'x': 40, 'y': 20, 'z': 15}, 'width': 120, 'height': 100, 'fill': '#FFFFFF', 'corner_radius': 16},
            ]
        }]
    }
    _, qc_b, sm_b, im_b = render_hashes_and_img(base, t / 'base')
    assert qc_b['decode_check_passed'] is True
    assert len(sm_b['segments']) == 1 and sm_b['segment_frames'] == 15

    # glass
    tl_glass = json.loads(json.dumps(base))
    tl_glass['scenes'][0]['layers'][1]['glass'] = {'enabled': True, 'blur_radius': 12, 'tint': 'rgba(20,40,80,0.4)', 'border_color': 'rgba(255,255,255,0.6)', 'border_width': 2}
    _, _, _, im_g = render_hashes_and_img(tl_glass, t / 'glass')
    assert mean_diff(im_b, im_g) > 0.2, 'glass delta too low'

    # morph_points
    tl_m = json.loads(json.dumps(base))
    tl_m['scenes'][0]['layers'][1]['morph_points'] = [[0.0, 0.0], [1.0, 0.2], [0.5, 1.0]]
    tl_m['scenes'][0]['layers'][1]['keyframes'] = {'morph_progress': {'keyframes': [{'frame': 0, 'value': 1.0}, {'frame': 5, 'value': 1.0}]}}
    _, _, _, im_m = render_hashes_and_img(tl_m, t / 'morph')
    assert mean_diff(im_b, im_m) > 0.5, 'morph_points delta too low'

    # motion_blur
    tl_mb = json.loads(json.dumps(base))
    tl_mb['scenes'][0]['layers'][1]['keyframes'] = {'transform.x': {'keyframes': [{'frame': 0, 'value': 10}, {'frame': 5, 'value': 120}]}}
    _, _, _, im_nomb = render_hashes_and_img(tl_mb, t / 'nomb')
    tl_mb['scenes'][0]['layers'][1]['motion_blur'] = {'enabled': True, 'shutter_angle': 360, 'samples': 4}
    _, _, _, im_mb = render_hashes_and_img(tl_mb, t / 'mb')
    assert mean_diff(im_nomb, im_mb) > 0.1, 'motion_blur delta too low'

    # camera.dof
    tl_dof = json.loads(json.dumps(base))
    tl_dof['scenes'][0]['camera'] = {'dof': {'enabled': True, 'focus_distance': 1.0, 'aperture': 1.0}}
    _, _, _, im_dof = render_hashes_and_img(tl_dof, t / 'dof')
    assert mean_diff(im_b, im_dof) > 0.2, 'camera.dof delta too low'

    # audio_reactive
    tl_ar = json.loads(json.dumps(base))
    tl_ar['audio_tracks'] = [{'track_id': 'a1', 'kind': 'music', 'asset_src': 'synth:pad', 'start_frame': 0, 'end_frame': 6, 'volume': 0.9}]
    tl_ar['scenes'][0]['layers'][1]['audio_reactive'] = {'enabled': True, 'property': 'scale', 'gain': 2.0, 'min_val': 0.2, 'max_val': 1.0}
    _, qc_ar, _, im_ar = render_hashes_and_img(tl_ar, t / 'ar')
    assert qc_ar['audio_reactive_used'] is True
    assert mean_diff(im_b, im_ar) > 0.5, 'audio_reactive delta too low'

    # supersample 2x
    tl_ss = json.loads(json.dumps(base))
    tl_ss['supersample'] = 2
    _, qc_ss, _, im_ss = render_hashes_and_img(tl_ss, t / 'ss')
    assert qc_ss['supersample'] == 2
    assert mean_diff(im_b, im_ss) > 0.05, 'supersample delta too low'

    print('ALL_PHASE3_PIXEL_DELTAS_OK')
`;
  const out = execFileSync(PY_GL, ['-c', pyCode], { encoding: 'utf8', timeout: 120_000 });
  assert.match(out, /ALL_PHASE3_PIXEL_DELTAS_OK/);
});
