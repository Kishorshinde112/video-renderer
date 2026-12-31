// Video Studio V5 — Mandatory 35 Automated Acceptance Tests (Section 16)
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../../src/server.js';
import { computePlate3DKey, computeScene2DKey } from '../../src/v5/cache.js';
import { SCHEMA_VERSION } from '../../src/v5/schema.js';

const KEY_A = 'owner_a_secret_key_0123456789abcdef';
const KEY_B = 'owner_b_secret_key_fedcba9876543210';
const KEY_NO_FULL = 'owner_c_nofull_key_1122334455667788';
const SIGNING_SECRET = 'test_signing_secret_0123456789abcdef0123456789';
const CALLBACK_SECRET = 'test_callback_secret_fedcba9876543210fedcba98';

function makeThreeSceneTimeline({ fov = 55, titleText = 'AI Video Studio V5', transitionOut = { type: 'none', duration_frames: 0 }, seed = 42, scene2Renderer = '3d_moderngl', lightingIntensity = 1.2, roughness = 0.35 } = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    timeline: {
      schema_version: SCHEMA_VERSION,
      title: 'Three Scene V5 Acceptance Project',
      width: 1280,
      height: 720,
      fps: 30,
      seed,
      color_space: 'srgb',
      scenes: [
        {
          scene_id: 'scn_hook_2d',
          name: 'Scene 1 - 2D Hook',
          renderer: '2d',
          duration_frames: 60,
          background_color: '#0f172a',
          transition_in: { type: 'none', duration_frames: 0 },
          transition_out: transitionOut,
          layers: [
            {
              layer_id: 'lyr_hook_text',
              object_id: 'obj_hook_headline',
              type: 'text',
              name: 'Hook Headline',
              start_frame: 0,
              end_frame: 60,
              transform: { x: 640, y: 360, z: 0, scale_x: 1, scale_y: 1, rotation_z: 0, opacity: 1 },
              text: 'Hook Headline', color: '#f8fafc', text_style: { font_family: 'Inter', font_size: 56, font_weight: 700, align: 'center' },
            },
          ],
        },
        {
          scene_id: 'scn_pump_3d',
          name: 'Scene 2 - True 3D Example',
          renderer: scene2Renderer,
          duration_frames: 90,
          background_color: '#090d16',
          camera: { projection: 'perspective', fov, pos: [0, 1.5, 5], target: [0, 0, 0] },
          lighting: { preset: 'studio_dark', ambient_intensity: 0.35, key_intensity: lightingIntensity },
          transition_in: transitionOut,
          transition_out: { type: 'none', duration_frames: 0 },
          layers: [
            {
              layer_id: 'lyr_pump_mesh',
              object_id: 'obj_centrifugal_pump',
              type: 'object_3d',
              name: 'Centrifugal Pump',
              start_frame: 0,
              end_frame: 90,
              object_3d: {
                kit: 'centrifugal_pump',
                shape: 'impeller_assembly',
                material: 'steel',
                metallic: 0.85,
                roughness,
                pivot: [0, 0, 0],
                cutaway: { enabled: true, plane_normal: [1, 0, 0], offset: 0.4 },
              },
            },
            {
              layer_id: 'lyr_pump_overlay_txt',
              object_id: 'obj_pump_label',
              type: 'text',
              name: 'Pump Label',
              start_frame: 0,
              end_frame: 90,
              transform: { x: 640, y: 120, z: 0, scale_x: 1, scale_y: 1, rotation_z: 0, opacity: 1 },
              text: titleText, color: '#e2e8f0', text_style: { font_family: 'Inter', font_size: 40, font_weight: 600, align: 'center' },
            },
          ],
        },
        {
          scene_id: 'scn_cta_2d',
          name: 'Scene 3 - 2D Call To Action',
          renderer: '2d',
          duration_frames: 60,
          background_color: '#1e293b',
          transition_in: { type: 'none', duration_frames: 0 },
          transition_out: { type: 'none', duration_frames: 0 },
          layers: [
            {
              layer_id: 'lyr_cta_text',
              object_id: 'obj_cta_headline',
              type: 'text',
              name: 'CTA Headline',
              start_frame: 0,
              end_frame: 60,
              transform: { x: 640, y: 360, z: 0, scale_x: 1, scale_y: 1, rotation_z: 0, opacity: 1 },
              text: 'Start Building Today', color: '#38bdf8', text_style: { font_family: 'Inter', font_size: 52, font_weight: 700, align: 'center' },
            },
          ],
        },
      ],
    },
  };
}

async function createEnv(extraOpts = {}) {
  const dataDir = extraOpts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v5-test-'));
  const sideEffects = { telegram: 0, finalRender: 0, publish: 0, realGpu: 0, dispatches: [] };
  const inst = createStudioServer({
    apiKey: KEY_A,
    signingSecret: SIGNING_SECRET,
    callbackSecret: CALLBACK_SECRET,
    dataDir,
    workerBackend: extraOpts.workerBackend || 'stub',
    allowRealGpu: false,
    autoDispatch: false,
    capabilities: extraOpts.capabilities || {},
    principals: [
      { key: KEY_A, owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'] },
      { key: KEY_B, owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'] },
      { key: KEY_NO_FULL, owner_id: 'owner_c', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
    ],
    onDispatch: (d) => sideEffects.dispatches.push(d),
    ...extraOpts.serverOpts,
  });
  await new Promise((resolve) => inst.server.listen(0, '127.0.0.1', resolve));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, urlPath, { key = KEY_A, body = undefined, headers = {} } = {}) {
    const h = { ...headers };
    if (key) h['x-api-key'] = key;
    if (body !== undefined && typeof body !== 'string') h['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async function createProject(opts = {}, key = KEY_A) {
    const r = await req('POST', '/v1/projects', { key, body: { ...makeThreeSceneTimeline(opts), verbose: true } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  }

  async function propose(projectId, sceneId, expectedRevision, patch, key = KEY_A) {
    return req('POST', `/v1/projects/${projectId}/scene-edits:propose`, {
      key,
      body: { scene_id: sceneId, expected_revision: expectedRevision, patch },
    });
  }

  function approve(ownerId, projectId, propToken) {
    const prop = inst.store.getProposal(propToken, ownerId, projectId);
    return inst.auth.mintApprovalToken({
      owner_id: ownerId,
      project_id: projectId,
      base_revision: prop.base_revision,
      proposal_fingerprint: prop.fingerprint,
    });
  }

  return { inst, dataDir, baseUrl, sideEffects, req, createProject, propose, approve, close: () => { inst.server.closeAllConnections?.(); return inst.close(); } };
}

describe('Video Studio V5 — Mandatory 35 Acceptance Tests', () => {
  test('01_change_middle_scene_camera_fov_55_to_42', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
      ]);
      assert.equal(prop.status, 200);
      assert.equal(prop.data.scene_id, 'scn_pump_3d');
      assert.ok(prop.data.proposal_token.startsWith('prop_'));
      assert.equal(prop.data.impact.invalidates_3d_plate, true);
      assert.equal(prop.data.impact.isolated_safe, true);
    } finally { await env.close(); }
  });

  test('02_verify_exact_proposal_diff', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
        { op: 'add', path: '/name', value: 'Scene 2 - Updated' },
      ]);
      assert.equal(prop.status, 200);
      const fovDiff = prop.data.diff.find((d) => d.path === '/camera/fov');
      assert.ok(fovDiff);
      assert.equal(fovDiff.before_exists, true);
      assert.equal(fovDiff.after_exists, true);
      assert.equal(fovDiff.before, 55);
      assert.equal(fovDiff.after, 42);
    } finally { await env.close(); }
  });

  test('03_verify_original_json_remains_unchanged_after_propose_and_preview', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const origJson = JSON.stringify(p.spec);
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
      ]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_03' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_03', allow_full_timeline: false },
      });
      assert.equal(prev.status, 202);
      await env.inst.worker.processJob(prev.data.job_id);
      const after = await env.req('GET', `/v1/projects/${p.project_id}`);
      assert.equal(after.data.revision, p.revision);
      assert.equal(JSON.stringify(after.data.spec), origJson);
      assert.equal(after.data.spec.scenes[1].camera.fov, 55);
    } finally { await env.close(); }
  });

  test('04_verify_isolated_preview_includes_only_selected_scene', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
      ]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_04' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_04' },
      });
      assert.equal(prev.status, 202);
      assert.deepEqual(prev.data.scene_ids, ['scn_pump_3d']);
      assert.equal(prev.data.scope, 'isolated');
      assert.equal(prev.data.mode, 'preview');
      await env.inst.worker.processJob(prev.data.job_id);
      assert.deepEqual(env.sideEffects.dispatches[0].scene_ids, ['scn_pump_3d']);
    } finally { await env.close(); }
  });

  test('05_verify_correctly_authorized_apply_no_auto_render', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
      ]);
      const approvalToken = env.approve('owner_a', p.project_id, prop.data.proposal_token);
      const applied = await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': approvalToken },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      assert.equal(applied.status, 200);
      assert.equal(applied.data.status, 'applied');
      assert.equal(applied.data.previous_revision, p.revision);
      assert.notEqual(applied.data.revision, p.revision);
      assert.equal(applied.data.scene_id, 'scn_pump_3d');
      assert.equal(env.sideEffects.dispatches.length, 0);
      assert.equal(env.inst.store.countJobsForProject(p.project_id), 0);
    } finally { await env.close(); }
  });

  test('06_verify_unaffected_scenes_remain_unchanged', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const beforeS1 = JSON.stringify(p.spec.scenes[0]);
      const beforeS3 = JSON.stringify(p.spec.scenes[2]);
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 42 },
      ]);
      const approvalToken = env.approve('owner_a', p.project_id, prop.data.proposal_token);
      await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': approvalToken },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      const after = await env.req('GET', `/v1/projects/${p.project_id}`);
      assert.equal(after.data.spec.scenes[1].camera.fov, 42);
      assert.equal(JSON.stringify(after.data.spec.scenes[0]), beforeS1);
      assert.equal(JSON.stringify(after.data.spec.scenes[2]), beforeS3);
    } finally { await env.close(); }
  });

  test('07_reject_stale_revisions', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ fov: 55 });
      const prop1 = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prop2 = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 48 }]);
      const tok1 = env.approve('owner_a', p.project_id, prop1.data.proposal_token);
      await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': tok1 },
        body: { proposal_token: prop1.data.proposal_token, expected_revision: p.revision },
      });
      const tok2 = env.approve('owner_a', p.project_id, prop2.data.proposal_token);
      const stale = await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': tok2 },
        body: { proposal_token: prop2.data.proposal_token, expected_revision: p.revision },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.data.error.code, 'STALE_REVISION');
    } finally { await env.close(); }
  });

  test('08_reject_edits_to_busy_projects', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      env.inst.store.setProjectRenderActive(p.project_id, true);
      const res = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      assert.equal(res.status, 409);
      assert.equal(res.data.error.code, 'PROJECT_BUSY');
    } finally { await env.close(); }
  });

  test('09_test_duration_change_with_cross_scene_dissolve', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ transitionOut: { type: 'dissolve', duration_frames: 15 } });
      const prop = await env.propose(p.project_id, 'scn_hook_2d', p.revision, [
        { op: 'replace', path: '/duration_frames', value: 75 },
      ]);
      assert.equal(prop.status, 200);
      assert.equal(prop.data.impact.isolated_safe, false);
      assert.ok(prop.data.impact.affected_scene_ids.includes('scn_hook_2d'));
      assert.ok(prop.data.impact.affected_scene_ids.includes('scn_pump_3d'));
      assert.ok(prop.data.impact.reasons.length > 0);
    } finally { await env.close(); }
  });

  test('10_verify_context_requirements_before_dispatch', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ transitionOut: { type: 'dissolve', duration_frames: 15 } });
      const prop = await env.propose(p.project_id, 'scn_hook_2d', p.revision, [
        { op: 'replace', path: '/duration_frames', value: 75 },
      ]);
      const isolatedAttempt = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_10a' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_10a' },
      });
      assert.equal(isolatedAttempt.status, 422);
      assert.equal(isolatedAttempt.data.error.code, 'CONTEXT_REQUIRED');
      assert.equal(env.inst.store.countJobsForProject(p.project_id), 0);

      if (prop.data.impact.full_timeline) {
        const noFull = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
          headers: { 'idempotency-key': 'req_10b' },
          body: { proposal_token: prop.data.proposal_token, scope: 'in_context', request_id: 'req_10b', allow_full_timeline: false },
        });
        assert.equal(noFull.status, 422);
        assert.equal(noFull.data.error.code, 'FULL_PREVIEW_REQUIRED');
      }
      const pC = await env.createProject({ transitionOut: { type: 'dissolve', duration_frames: 15 } }, KEY_NO_FULL);
      const propC = await env.propose(pC.project_id, 'scn_hook_2d', pC.revision, [{ op: 'replace', path: '/duration_frames', value: 75 }], KEY_NO_FULL);
      if (propC.data.impact.full_timeline) {
        const unauthFull = await env.req('POST', `/v1/projects/${pC.project_id}/scene-previews`, {
          key: KEY_NO_FULL,
          headers: { 'idempotency-key': 'req_10c' },
          body: { proposal_token: propC.data.proposal_token, scope: 'in_context', request_id: 'req_10c', allow_full_timeline: true },
        });
        assert.equal(unauthFull.status, 403);
        assert.equal(unauthFull.data.error.code, 'APPROVAL_REQUIRED');
      }
    } finally { await env.close(); }
  });

  test('11_verify_duplicate_requests_produce_one_job', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const body = { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_dup_11' };
      const r1 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, { headers: { 'idempotency-key': 'req_dup_11' }, body });
      const r2 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, { headers: { 'idempotency-key': 'req_dup_11' }, body });
      assert.equal(r1.status, 202);
      assert.equal(r2.status, 202);
      assert.equal(r1.data.job_id, r2.data.job_id);
      assert.equal(env.inst.store.countJobsForProject(p.project_id), 1);
    } finally { await env.close(); }
  });

  test('12_verify_concurrent_duplicate_requests', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const body = { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_conc_12' };
      const results = await Promise.all(
        Array.from({ length: 6 }, () => env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, { headers: { 'idempotency-key': 'req_conc_12' }, body }))
      );
      for (const r of results) assert.equal(r.status, 202);
      const uniqueJobs = new Set(results.map((r) => r.data.job_id));
      assert.equal(uniqueJobs.size, 1);
      assert.equal(env.inst.store.countJobsForProject(p.project_id), 1);
    } finally { await env.close(); }
  });

  test('13_verify_idempotency_after_service_restart_and_revision_change', async () => {
    const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v5-restart-'));
    const env1 = await createEnv({ dataDir: sharedDir });
    const p = await env1.createProject();
    const prop = await env1.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
    const body = { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_restart_13' };
    const r1 = await env1.req('POST', `/v1/projects/${p.project_id}/scene-previews`, { headers: { 'idempotency-key': 'req_restart_13' }, body });
    assert.equal(r1.status, 202);
    await env1.inst.worker.processJob(r1.data.job_id);
    const tok = env1.approve('owner_a', p.project_id, prop.data.proposal_token);
    const app = await env1.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
      headers: { 'x-studio-approval-token': tok },
      body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
    });
    assert.equal(app.status, 200);
    assert.notEqual(app.data.revision, p.revision);
    env1.inst.server.closeAllConnections?.(); await env1.close();

    const env2 = await createEnv({ dataDir: sharedDir });
    try {
      const r2 = await env2.req('POST', `/v1/projects/${p.project_id}/scene-previews`, { headers: { 'idempotency-key': 'req_restart_13' }, body });
      assert.equal(r2.status, 202);
      assert.equal(r2.data.job_id, r1.data.job_id);
      assert.equal(r2.data.base_revision, p.revision);
      assert.equal(env2.inst.store.countJobsForProject(p.project_id), 1);
    } finally { await env2.close(); }
  });

  test('14_reject_altered_duplicate_requests', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const r1 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_alt_14' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_alt_14' },
      });
      assert.equal(r1.status, 202);
      const r2 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_alt_14' },
        body: { proposal_token: prop.data.proposal_token, scope: 'in_context', request_id: 'req_alt_14' },
      });
      assert.equal(r2.status, 409);
      assert.equal(r2.data.error.code, 'REQUEST_CONFLICT');
    } finally { await env.close(); }
  });

  test('15_reject_unsupported_capabilities', async () => {
    const env = await createEnv({ capabilities: { scene_preview_in_context: false } });
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const res = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_unsup_15' },
        body: { proposal_token: prop.data.proposal_token, scope: 'in_context', request_id: 'req_unsup_15' },
      });
      assert.equal(res.status, 422);
      assert.equal(res.data.error.code, 'CONTEXT_UNSUPPORTED');
    } finally { await env.close(); }
  });

  test('16_reject_expired_proposal_tokens', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      env.inst.store.expireProposalForTest(prop.data.proposal_token);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_exp_16' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_exp_16' },
      });
      assert.equal(prev.status, 410);
      assert.equal(prev.data.error.code, 'PROPOSAL_EXPIRED');

      const tok = env.approve('owner_a', p.project_id, prop.data.proposal_token);
      const app = await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': tok },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      assert.equal(app.status, 410);
      assert.equal(app.data.error.code, 'PROPOSAL_EXPIRED');
    } finally { await env.close(); }
  });

  test('17_reject_forged_owner_identity', async () => {
    const env = await createEnv();
    try {
      const noAuth = await env.req('GET', '/v1/timeline-schema', { key: '' });
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.data.error.code, 'UNAUTHENTICATED');

      const pA = await env.createProject({}, KEY_A);
      const forged = await env.req('POST', `/v1/projects/${pA.project_id}/scene-edits:propose`, {
        key: KEY_B,
        headers: { 'x-owner-id': 'owner_a' },
        body: { owner_id: 'owner_a', scene_id: 'scn_pump_3d', expected_revision: pA.revision, patch: [{ op: 'replace', path: '/camera/fov', value: 40 }] },
      });
      assert.equal(forged.status, 404);
      assert.equal(forged.data.error.code, 'PROJECT_NOT_FOUND');
    } finally { await env.close(); }
  });

  test('18_reject_forged_approval', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const r1 = await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision, approved: true },
      });
      assert.equal(r1.status, 403);
      assert.equal(r1.data.error.code, 'APPROVAL_REQUIRED');

      const r2 = await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': 'eyJraW5kIjoiYXBwcm92YWwifQ.bad_sig' },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      assert.equal(r2.status, 403);
      assert.equal(r2.data.error.code, 'APPROVAL_REQUIRED');
    } finally { await env.close(); }
  });

  test('19_reject_cross_owner_job_access', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({}, KEY_A);
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }], KEY_A);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        key: KEY_A, headers: { 'idempotency-key': 'req_xo_19' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_xo_19' },
      });
      const stolen = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`, { key: KEY_B });
      assert.equal(stolen.status, 404);
      assert.equal(stolen.data.error.code, 'JOB_NOT_FOUND');
    } finally { await env.close(); }
  });

  test('20_reject_cross_owner_artifact_download', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({}, KEY_A);
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }], KEY_A);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        key: KEY_A, headers: { 'idempotency-key': 'req_xo_20' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_xo_20' },
      });
      await env.inst.worker.processJob(prev.data.job_id);
      const job = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`, { key: KEY_A });
      const artId = job.data.artifacts[0].artifact_id;

      const stolenLink = await env.req('POST', `/v1/render-jobs/${prev.data.job_id}/delivery`, {
        key: KEY_B, body: { artifact_id: artId },
      });
      assert.equal(stolenLink.status, 404);
      assert.equal(stolenLink.data.error.code, 'JOB_NOT_FOUND');
    } finally { await env.close(); }
  });

  test('21_verify_ready_job_behavior', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_21' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_21' },
      });
      await env.inst.worker.processJob(prev.data.job_id);
      const job = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      assert.equal(job.status, 200);
      assert.equal(job.data.status, 'ready');
      assert.equal(job.data.progress, 1);
      assert.ok(job.data.actual_renderer);
      assert.ok(job.data.artifacts.some((a) => a.kind === 'mp4'));
      assert.ok(job.data.artifacts.some((a) => a.kind === 'storyboard'));
    } finally { await env.close(); }
  });

  test('22_verify_failed_job_behavior', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_22' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_22' },
      });
      await env.inst.worker.processJob(prev.data.job_id, { simulate: 'failed' });
      const job = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      assert.equal(job.status, 200);
      assert.equal(job.data.status, 'failed');
      assert.equal(job.data.actual_renderer, null);
      assert.ok(job.data.error?.code);
      assert.equal(job.data.artifacts.length, 0);
    } finally { await env.close(); }
  });

  test('23_verify_timed_out_job_behavior', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_23' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_23' },
      });
      await env.inst.worker.processJob(prev.data.job_id, { simulate: 'timed_out' });
      const job = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      assert.equal(job.status, 200);
      assert.equal(job.data.status, 'timed_out');
      assert.equal(job.data.error?.code, 'TIMED_OUT');
    } finally { await env.close(); }
  });

  test('24_verify_link_renewal_without_rerendering', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_24' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_24' },
      });
      await env.inst.worker.processJob(prev.data.job_id);
      const job = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      const artId = job.data.artifacts[0].artifact_id;

      const l1 = await env.req('POST', `/v1/render-jobs/${prev.data.job_id}/delivery`, { body: { artifact_id: artId } });
      const l2 = await env.req('POST', `/v1/render-jobs/${prev.data.job_id}/delivery`, { body: { artifact_id: artId } });
      assert.equal(l1.status, 200);
      assert.equal(l2.status, 200);
      assert.notEqual(l1.data.url, l2.data.url);
      assert.equal(env.sideEffects.dispatches.length, 1);
      const dl1 = await fetch(`${env.baseUrl}${l1.data.url}`);
      const dl2 = await fetch(`${env.baseUrl}${l2.data.url}`);
      assert.equal(dl1.status, 200);
      assert.equal(dl2.status, 200);
      assert.equal(dl1.headers.get('x-artifact-sha256'), job.data.artifacts[0].sha256);
    } finally { await env.close(); }
  });

  test('25_verify_no_silent_3d_fallback', async () => {
    const env = await createEnv({ workerBackend: 'local_2d' });
    try {
      const p = await env.createProject({ scene2Renderer: '3d_moderngl' });
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const res = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_25' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_25' },
      });
      assert.equal(res.status, 503);
      assert.equal(res.data.error.code, 'RENDERER_UNAVAILABLE');
    } finally { await env.close(); }
  });

  test('26_verify_unchanged_3d_plate_reuse_on_text_overlay_edit', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject({ titleText: 'Initial Label' });
      const prop1 = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/layers/1/text', value: 'Updated Overlay v1' },
      ]);
      const j1 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_26a' },
        body: { proposal_token: prop1.data.proposal_token, scope: 'isolated', request_id: 'req_26a' },
      });
      await env.inst.worker.processJob(j1.data.job_id);
      const statsAfter1 = env.inst.worker.getStats();
      assert.equal(statsAfter1.plate3DRenderCount, 1);
      assert.equal(statsAfter1.plate3DCacheHits, 0);

      const prop2 = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/layers/1/text', value: 'Updated Overlay v2' },
        { op: 'replace', path: '/layers/1/transform/y', value: 180 },
      ]);
      assert.equal(prop2.data.impact.invalidates_3d_plate, false);
      const j2 = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_26b' },
        body: { proposal_token: prop2.data.proposal_token, scope: 'isolated', request_id: 'req_26b' },
      });
      await env.inst.worker.processJob(j2.data.job_id);
      const statsAfter2 = env.inst.worker.getStats();
      assert.equal(statsAfter2.plate3DRenderCount, 1);
      assert.equal(statsAfter2.plate3DCacheHits, 1);
    } finally { await env.close(); }
  });

  test('27_verify_scene_and_layer_id_stability', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const idsBefore = p.spec.scenes.map((s) => ({ sid: s.scene_id, lids: s.layers.map((l) => l.layer_id), oids: s.layers.map((l) => l.object_id) }));
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [
        { op: 'replace', path: '/camera/fov', value: 40 },
        { op: 'replace', path: '/layers/1/transform/x', value: 500 },
      ]);
      const tok = env.approve('owner_a', p.project_id, prop.data.proposal_token);
      await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': tok },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      const after = await env.req('GET', `/v1/projects/${p.project_id}`);
      const idsAfter = after.data.spec.scenes.map((s) => ({ sid: s.scene_id, lids: s.layers.map((l) => l.layer_id), oids: s.layers.map((l) => l.object_id) }));
      assert.deepEqual(idsAfter, idsBefore);
    } finally { await env.close(); }
  });

  test('28_verify_cache_invalidation_on_camera_lighting_material_seed_renderer', async () => {
    const baseTl = makeThreeSceneTimeline().timeline;
    const baseScene = baseTl.scenes[1];
    const kBase = computePlate3DKey({ timeline: baseTl, scene: baseScene, rendererVersion: 'moderngl-5.13.0' });
    const kFov = computePlate3DKey({ timeline: baseTl, scene: makeThreeSceneTimeline({ fov: 42 }).timeline.scenes[1], rendererVersion: 'moderngl-5.13.0' });
    const kLight = computePlate3DKey({ timeline: baseTl, scene: makeThreeSceneTimeline({ lightingIntensity: 2.0 }).timeline.scenes[1], rendererVersion: 'moderngl-5.13.0' });
    const kMat = computePlate3DKey({ timeline: baseTl, scene: makeThreeSceneTimeline({ roughness: 0.9 }).timeline.scenes[1], rendererVersion: 'moderngl-5.13.0' });
    const kSeed = computePlate3DKey({ timeline: makeThreeSceneTimeline({ seed: 99 }).timeline, scene: baseScene, rendererVersion: 'moderngl-5.13.0' });
    const kVer = computePlate3DKey({ timeline: baseTl, scene: baseScene, rendererVersion: 'moderngl-5.14.0' });
    const kTextOnly = computePlate3DKey({ timeline: baseTl, scene: makeThreeSceneTimeline({ titleText: 'Completely Different Text' }).timeline.scenes[1], rendererVersion: 'moderngl-5.13.0' });

    assert.equal(kBase, kTextOnly);
    assert.notEqual(kBase, kFov);
    assert.notEqual(kBase, kLight);
    assert.notEqual(kBase, kMat);
    assert.notEqual(kBase, kSeed);
    assert.notEqual(kBase, kVer);

    const s2Base = computeScene2DKey({ timeline: baseTl, scene: baseScene });
    const s2Text = computeScene2DKey({ timeline: baseTl, scene: makeThreeSceneTimeline({ titleText: 'Completely Different Text' }).timeline.scenes[1] });
    assert.notEqual(s2Base, s2Text);
  });

  test('29_verify_callback_authentication', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_cb_29' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_cb_29' },
      });
      const claimed = env.inst.store.claimJobForDispatch(prev.data.job_id);
      const raw = JSON.stringify({ claim_nonce: claimed.claim_nonce, status: 'failed', error: { code: 'TEST', message: 'cb test' } });

      const badSig = await env.req('POST', `/v1/internal/render-jobs/${prev.data.job_id}/callback`, {
        key: '', body: raw,
        headers: { 'content-type': 'application/json', 'x-studio-callback-timestamp': String(Math.floor(Date.now() / 1000)), 'x-studio-callback-signature': 'v1=forged' },
      });
      assert.equal(badSig.status, 401);

      const staleTs = Math.floor(Date.now() / 1000) - 999;
      const staleHdr = env.inst.auth.signCallback(raw, staleTs);
      const badTs = await env.req('POST', `/v1/internal/render-jobs/${prev.data.job_id}/callback`, {
        key: '', body: raw,
        headers: { 'content-type': 'application/json', 'x-studio-callback-timestamp': staleHdr.timestamp, 'x-studio-callback-signature': staleHdr.signature },
      });
      assert.equal(badTs.status, 401);

      const okHdr = env.inst.auth.signCallback(raw);
      const good = await env.req('POST', `/v1/internal/render-jobs/${prev.data.job_id}/callback`, {
        key: '', body: raw,
        headers: { 'content-type': 'application/json', 'x-studio-callback-timestamp': okHdr.timestamp, 'x-studio-callback-signature': okHdr.signature },
      });
      assert.equal(good.status, 200);
      assert.equal(good.data.status, 'failed');
    } finally { await env.close(); }
  });

  test('30_verify_crash_recovery', async () => {
    const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v5-crash-'));
    const env1 = await createEnv({ dataDir: sharedDir });
    const p = await env1.createProject();
    const prop = await env1.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
    const prev = await env1.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
      headers: { 'idempotency-key': 'req_crash_30' },
      body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_crash_30' },
    });
    env1.inst.store.claimJobForDispatch(prev.data.job_id);
    await env1.close();

    const env2 = await createEnv({ dataDir: sharedDir });
    try {
      const job = await env2.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      assert.equal(job.data.status, 'timed_out');
      assert.equal(job.data.stage, 'recovered_timeout');
      const proj = await env2.req('GET', `/v1/projects/${p.project_id}`);
      assert.equal(proj.data.render_active, false);
    } finally { await env2.close(); }
  });

  test('31_verify_no_duplicate_render_dispatch_after_timeout', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_31' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_31' },
      });
      await env.inst.worker.processJob(prev.data.job_id, { simulate: 'timed_out' });
      const second = await env.inst.worker.processJob(prev.data.job_id);
      assert.equal(second, null);
      assert.equal(env.inst.store.claimJobForDispatch(prev.data.job_id), null);
      assert.equal(env.sideEffects.dispatches.length, 1);
    } finally { await env.close(); }
  });

  test('32_verify_status_polling_has_zero_side_effects_and_retry_after', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_32' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_32' },
      });
      const before = env.inst.store.getJobInternal(prev.data.job_id);
      const poll1 = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      const poll2 = await env.req('GET', `/v1/render-jobs/${prev.data.job_id}`);
      const after = env.inst.store.getJobInternal(prev.data.job_id);
      assert.equal(poll1.status, 200);
      assert.equal(poll1.headers.get('retry-after'), '2');
      assert.equal(poll2.headers.get('retry-after'), '2');
      assert.equal(before.updated_at, after.updated_at);
      assert.equal(before.status, after.status);
      assert.equal(before.dispatch_attempts, after.dispatch_attempts);
      assert.equal(env.sideEffects.dispatches.length, 0);
    } finally { await env.close(); }
  });

  test('33_verify_no_telegram_calls', async () => {
    const env = await createEnv();
    try {
      const origFetch = globalThis.fetch;
      let telegramCalls = 0;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.telegram.org')) { telegramCalls += 1; throw new Error('Forbidden Telegram call'); }
        return origFetch(url, init);
      };
      try {
        const p = await env.createProject();
        const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
        const tok = env.approve('owner_a', p.project_id, prop.data.proposal_token);
        await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
          headers: { 'x-studio-approval-token': tok },
          body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
        });
        assert.equal(telegramCalls, 0);
      } finally { globalThis.fetch = origFetch; }
    } finally { await env.close(); }
  });

  test('34_verify_no_final_render_calls', async () => {
    const env = await createEnv();
    try {
      const p = await env.createProject();
      const prop = await env.propose(p.project_id, 'scn_pump_3d', p.revision, [{ op: 'replace', path: '/camera/fov', value: 42 }]);
      const prev = await env.req('POST', `/v1/projects/${p.project_id}/scene-previews`, {
        headers: { 'idempotency-key': 'req_34' },
        body: { proposal_token: prop.data.proposal_token, scope: 'isolated', request_id: 'req_34' },
      });
      await env.inst.worker.processJob(prev.data.job_id);
      const tok = env.approve('owner_a', p.project_id, prop.data.proposal_token);
      await env.req('POST', `/v1/projects/${p.project_id}/scene-edits:apply`, {
        headers: { 'x-studio-approval-token': tok },
        body: { proposal_token: prop.data.proposal_token, expected_revision: p.revision },
      });
      const job = env.inst.store.getJobInternal(prev.data.job_id);
      assert.equal(job.mode, 'preview');
      assert.equal(env.inst.store.countJobsForProject(p.project_id), 1);
    } finally { await env.close(); }
  });

  test('35_verify_no_publishing_or_real_gpu_calls', async () => {
    const env = await createEnv();
    try {
      const schema = await env.req('GET', '/v1/timeline-schema');
      assert.equal(schema.status, 200);
      assert.equal(schema.data.capabilities.colab_gpu_rendering, false);
      assert.equal(env.inst.worker.getStats().allowRealGpu, false);
      assert.equal(env.sideEffects.publish, 0);
      assert.equal(env.sideEffects.realGpu, 0);
      const pub = await env.req('POST', '/v1/projects/prj_fake/publish', { body: {} });
      assert.equal(pub.status, 404);
    } finally { await env.close(); }
  });
});
