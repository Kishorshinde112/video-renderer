import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { createAuthService } from '../../src/v5/auth.js';
import { createV5Store } from '../../src/v5/store.js';
import { createRenderWorker } from '../../src/v5/render_worker.js';
import { createV5Service } from '../../src/v5/router.js';
import { checkColabAvailability, resolveOwnerAssetsForColab, buildV5UnifiedColabBoard } from '../../src/v5/colab_bridge.js';
import { validateTimelineSpec } from '../../src/v5/validator.js';

function makeTmpEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_gpu_only_'));
  const auth = createAuthService({
    apiKey: 'test_owner_key_123456789012345678',
    approvalIssuerKey: 'test_approval_issuer_key_1234567890',
    principals: [
      { key: 'test_owner_key_123456789012345678', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'] },
      { key: 'test_other_key_123456789012345678', owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
    ],
  });
  const store = createV5Store({ dataDir: dir });
  const worker = createRenderWorker({
    store,
    dataDir: dir,
    auth,
    backend: opts.backend ?? 'colab',
    allowRealGpu: opts.allowRealGpu ?? false,
    allowBlender: opts.allowBlender ?? false,
  });
  const v5 = createV5Service({ store, auth, worker, autoDispatch: false });
  worker.setAssetService(v5.assetService);
  return { dir, auth, store, worker, v5, pA: { owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'] }, pB: { owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] } };
}

test('GPU status & capabilities separate configuration vs runtime_availability and never hardcode true', () => {
  const envOff = makeTmpEnv({ backend: 'colab', allowRealGpu: false, allowBlender: false });
  try {
    const offStatus = envOff.v5.getGpuStatus();
    assert.equal(offStatus.configuration.backend, 'colab');
    assert.equal(offStatus.configuration.allow_real_gpu, false);
    assert.equal(offStatus.configuration.allow_blender, false);
    assert.equal(offStatus.configuration.default_gpu, 'T4');
    assert.equal(offStatus.runtime_availability.status, 'unavailable');
    assert.equal(offStatus.live_api_checked, false);
    const offCaps = envOff.v5.getRenderCapabilities();
    assert.equal(offCaps.colab_gpu_available, false);
    assert.equal(offCaps.engines.blender_5_3_1.available, false);
    assert.equal(offCaps.engines.blender_5_3_1.gpu_supported, false);

    const availTrue = checkColabAvailability({ allowRealGpu: true });
    assert.equal(availTrue.configuration.allow_real_gpu, true);
    assert.equal(availTrue.runtime_availability.allocation_mode, 'on_demand');
    assert.equal(availTrue.runtime_availability.live_api_checked, false);
  } finally {
    envOff.store.close();
    fs.rmSync(envOff.dir, { recursive: true, force: true });
  }
});

test('Blender 3d_blender scenes are explicitly rejected in Colab GPU-only mode (zero CPU fallback)', async () => {
  const env = makeTmpEnv({ backend: 'colab', allowRealGpu: true, allowBlender: false });
  try {
    const tl = {
      schema_version: '5.0.0', title: 'Blender Test', width: 1280, height: 720, fps: 30,
      scenes: [{ scene_id: 'sb1', duration_frames: 60, renderer: '3d_blender', layers: [{ layer_id: 'b1', type: 'object_3d', start_frame: 0, end_frame: 60, object_3d: { shape: 'cube' } }] }],
    };
    const p = env.v5.createProject(env.pA, { timeline: { schema_version: '5.0.0', title: 'Blender Test', width: 1280, height: 720, fps: 30, scenes: [{ scene_id: 'sb1', duration_frames: 60, renderer: '3d_moderngl', layers: [{ layer_id: 'b1', type: 'object_3d', start_frame: 0, end_frame: 60, object_3d: { shape: 'cube' } }] }] } });
    // Inject 3d_blender directly into stored spec to test runtime GPU-only rejection even for legacy/stored Blender projects
    env.store.replaceProjectTimelineAtomic({ owner_id: 'owner_a', project_id: p.project_id, expected_revision: p.revision, spec: { ...env.store.getProject(p.project_id, 'owner_a').spec, scenes: [{ ...env.store.getProject(p.project_id, 'owner_a').spec.scenes[0], renderer: '3d_blender' }] } });
    assert.throws(() => {
      env.v5.renderProject(env.pA, p.project_id, { mode: 'preview', request_id: 'req_bl_1' }, { idempotencyKey: 'req_bl_1' });
    }, /RENDERER_UNAVAILABLE|Blender GPU/i);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('Complete V5 timeline replace & project render preserve revisions and enforce HMAC approvals', () => {
  const env = makeTmpEnv({ backend: 'colab', allowRealGpu: false, allowBlender: false });
  try {
    const tl1 = {
      schema_version: '5.0.0', title: 'V1', width: 1080, height: 1920, fps: 30,
      scenes: [{ scene_id: 'sc1', duration_frames: 60, renderer: '2d', layers: [] }],
    };
    const created = env.v5.createProject(env.pA, { timeline: tl1 });
    const tl2 = {
      schema_version: '5.0.0', title: 'V2 Replaced', width: 1080, height: 1920, fps: 30,
      scenes: [
        { scene_id: 'sc1', duration_frames: 60, renderer: '2d', layers: [{ layer_id: 't1', type: 'text', text: 'Updated', start_frame: 0, end_frame: 60, transform: { x: 100, y: 200 } }] },
        { scene_id: 'sc2', duration_frames: 60, renderer: '2d', layers: [] },
      ],
    };
    const norm = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl2 }).normalized;
    const sha = crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');

    // Forged approval rejected
    assert.throws(() => {
      env.v5.replaceProjectTimeline(env.pA, created.project_id, { expected_revision: created.revision, timeline: tl2, approval_token: 'forged.token' });
    }, /approval/i);

    // Valid issuer-signed approval succeeds & preserves previous revision
    const app = env.v5.issueTimelineReplaceApproval({ owner_id: 'owner_a', project_id: created.project_id, base_revision: created.revision, timeline_sha256: sha });
    const rep = env.v5.replaceProjectTimeline(env.pA, created.project_id, { expected_revision: created.revision, timeline: tl2, approval_token: app.approval_token });
    assert.equal(rep.status, 'replaced');
    assert.equal(rep.previous_revision, created.revision);
    assert.notEqual(rep.revision, created.revision);
    assert.equal(env.store.listRevisions(created.project_id, 'owner_a').length, 2);

    // Final render requires approval_token AND blocks unavailable GPU
    assert.throws(() => {
      env.v5.renderProject(env.pA, created.project_id, { mode: 'final', request_id: 'req_fin_1' }, { idempotencyKey: 'req_fin_1' });
    }, /approval/i);
    const rApp = env.v5.issueProjectRenderApproval({ owner_id: 'owner_a', project_id: created.project_id, base_revision: rep.revision, mode: 'final' });
    assert.throws(() => {
      env.v5.renderProject(env.pA, created.project_id, { mode: 'final', request_id: 'req_fin_1', approval_token: rApp.approval_token }, { idempotencyKey: 'req_fin_1' });
    }, /RENDERER_UNAVAILABLE|Colab GPU/i);
  } finally {
    env.store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('Do Chai actual 10 registered V5 assets resolve strictly per owner and dry-run pack cleanly into inputs.tar.gz', () => {
  const realDbPath = '/data/spikes/studio-v5-staging/staging_data/service';
  if (!fs.existsSync(path.join(realDbPath, 'studio_v5.sqlite'))) return;
  const store = createV5Store({ dataDir: realDbPath });
  try {
    const assets = store.listAssets('owner_n8n_adapter');
    const dcImgs = assets.filter((a) => a.name.startsWith('do-chai-amv-')).sort((a, b) => a.name.localeCompare(b.name));
    const dcAudio = assets.find((a) => a.name === 'Do-Chai-Vocals.mp3');
    assert.equal(dcImgs.length, 9);
    assert.ok(dcAudio);

    // Build mock service wrapping real read-only catalog
    const fakeSvc = {
      resolveAssetFile(ownerId, ref) {
        if (ownerId !== 'owner_n8n_adapter') return null;
        const cleaned = ref.replace(/^asset:\/\//i, '');
        if (/^ast_/.test(cleaned)) return store.getAsset(ownerId, cleaned);
        if (/^av_/.test(cleaned)) return store.getAssetVersion(ownerId, cleaned);
        return store.findAssetByName(ownerId, path.basename(cleaned));
      },
    };
    const tl = {
      schema_version: '5.0.0', title: 'Do Chai Asset Pack Dry-Run', width: 1080, height: 1920, fps: 30,
      audio_tracks: [{ track_id: 'voc', kind: 'music', asset_src: `asset://${dcAudio.asset_id}`, start_frame: 0, end_frame: 1800 }],
      scenes: dcImgs.map((img, i) => ({
        scene_id: `sc_${i}`, duration_frames: 200, renderer: '2d',
        layers: [{ layer_id: `im_${i}`, type: 'image', asset_src: `asset://${img.asset_id}`, asset_version: img.current_version_id, start_frame: 0, end_frame: 200, width: 1080, height: 1920, transform: { x: 0, y: 0 } }],
      })),
    };
    // Validation allows asset:// registered URIs
    const val = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl });
    assert.equal(val.valid, true, JSON.stringify(val.issues));

    // Cross-owner must fail cleanly
    assert.throws(() => {
      resolveOwnerAssetsForColab(tl, { assetService: fakeSvc, ownerId: 'owner_attacker' });
    }, /ASSET_NOT_FOUND|not found/i);

    // Owner resolution bundles all 10 files (9 JPG + 1 MP3)
    const res = resolveOwnerAssetsForColab(tl, { assetService: fakeSvc, ownerId: 'owner_n8n_adapter' });
    assert.equal(Object.keys(res.bundledAssetFiles).length, 10);

    // Dry-run packager bundles all 10 into inputs.tar.gz (ZERO GPU!)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dc_pack_'));
    try {
      const board = buildV5UnifiedColabBoard({ timeline: res.timeline, bundledAssetFiles: res.bundledAssetFiles, useGpuCompositor: true, requireGpu: true, preferNvenc: true });
      const bp = path.join(tmp, 'board.json');
      fs.writeFileSync(bp, JSON.stringify(board));
      const pyOut = execFileSync('/data/video-studio/colab_render/.venv/bin/python', ['-c', `
import json, sys, tarfile
from pathlib import Path
sys.path.insert(0, '/data/video-studio/colab_render')
from colab_render.packager import package_v4_job
pkg = package_v4_job(job_id='dry_do_chai_10', board_path=Path(${JSON.stringify(bp)}), v4_dir=Path('/data/video-studio/v4'), staging_dir=Path(${JSON.stringify(tmp)}) / 'stg')
with tarfile.open(pkg.archive_path, 'r:gz') as tf:
    libs = [n for n in tf.getnames() if n.startswith('library/')]
print(json.dumps({'count': len(libs), 'bytes': pkg.archive_path.stat().st_size}))
`], { encoding: 'utf8' });
      const parsed = JSON.parse(pyOut.trim());
      assert.equal(parsed.count, 10, `Expected 10 bundled Do Chai assets in archive, got ${parsed.count}`);
      assert.ok(parsed.bytes > 1_000_000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    store.close();
  }
});
