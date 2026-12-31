import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createStudioServer } from '../../src/server.js';
import { createV5Store } from '../../src/v5/store.js';
import { resolveOwnerAssetsForColab, buildV5UnifiedColabBoard } from '../../src/v5/colab_bridge.js';

const KEY_A = 'key_owner_a_approval_test_1234567890';
const KEY_B = 'key_owner_b_approval_test_1234567890';
const KEY_ISSUER = 'key_issuer_authority_test_1234567890';

async function startTestServer(allowRealGpu = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_tapp_'));
  const inst = createStudioServer({
    apiKey: KEY_A,
    approvalIssuerKey: KEY_ISSUER,
    dataDir: dir,
    workerBackend: 'stub',
    allowRealGpu,
    autoDispatch: false,
    principals: [
      { key: KEY_A, owner_id: 'owner_n8n_adapter', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
      { key: KEY_B, owner_id: 'owner_other', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
    ],
  });
  await new Promise((res) => inst.server.listen(0, '127.0.0.1', res));
  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;
  async function req(method, urlPath, { key, headers = {}, body = null } = {}) {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        ...(key ? { 'X-API-Key': key } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }
  return { inst, dir, req, close: async () => { await inst.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('Trusted render approvals: header token, single-use jti, idempotent replay, bindings, budget guard, and two-step flow', async () => {
  const srv = await startTestServer(true);
  try {
    const tl = {
      schema_version: '5.0.0',
      title: 'Full Approval Test',
      width: 1080, height: 1920, fps: 30,
      scenes: [
        { scene_id: 's1', duration_frames: 90, renderer: '2d', layers: [] },
        { scene_id: 's2', duration_frames: 90, renderer: '2d', layers: [] },
      ],
    };
    const cr = await srv.req('POST', '/v1/projects', { key: KEY_A, body: { timeline: tl } });
    assert.equal(cr.status, 201);
    const pid = cr.json.project_id;
    const rev = cr.json.revision;

    // 1. Ordinary MCP key cannot access /v1/approvals/* or bypass via approved:true
    const badMint = await srv.req('POST', '/v1/approvals/project-render', { key: KEY_A, body: { owner_id: 'owner_n8n_adapter', project_id: pid, mode: 'preview' } });
    assert.equal(badMint.status, 403);
    const boolBypass = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_bool_1' },
      body: { mode: 'preview', gpu: 'T4', request_id: 'req_bool_1', approved: true },
    });
    assert.equal(boolBypass.status, 403);
    assert.equal(boolBypass.json.error.code, 'APPROVAL_REQUIRED');

    // 2. Budget guard rejects over-budget approval issuance
    const overBud = await srv.req('POST', '/v1/approvals/project-render', {
      key: KEY_ISSUER,
      body: { owner_id: 'owner_n8n_adapter', project_id: pid, base_revision: rev, mode: 'final', gpu: 'T4', max_estimated_cu: 0.0001 },
    });
    assert.equal(overBud.status, 422);
    assert.equal(overBud.json.error.code, 'BUDGET_EXCEEDED');

    // 3. Stale revision rejected at issuance (409)
    const staleIss = await srv.req('POST', '/v1/approvals/project-render', {
      key: KEY_ISSUER,
      body: { owner_id: 'owner_n8n_adapter', project_id: pid, base_revision: 'rev_9999_deadbeef', mode: 'preview', gpu: 'T4' },
    });
    assert.equal(staleIss.status, 409);

    // 4. Approval issuer cannot act as project owner on data routes
    const issuerOnData = await srv.req('GET', `/v1/projects/${pid}`, { key: KEY_ISSUER });
    assert.equal(issuerOnData.status, 403);

    // 5. Two-step flow: unprivileged request -> trusted approve -> header token render (zero token in response!)
    const reqStep = await srv.req('POST', `/v1/projects/${pid}/render-approvals:request`, {
      key: KEY_A,
      body: { mode: 'preview', gpu: 'T4' },
    });
    assert.equal(reqStep.status, 201);
    assert.equal(reqStep.json.status, 'pending');
    assert.ok(reqStep.json.cost_estimate?.estimated_compute_units > 0);
    const areqId = reqStep.json.approval_request_id;

    // Wrong owner cannot approve
    const badApprove = await srv.req('POST', `/v1/approvals/requests/${areqId}:approve`, { key: KEY_A, body: {} });
    assert.equal(badApprove.status, 403);

    // Trusted authority approves
    const approved = await srv.req('POST', `/v1/approvals/requests/${areqId}:approve`, { key: KEY_ISSUER, body: { max_estimated_cu: 0.5 } });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.single_use, true);
    const tok = approved.json.approval_token;
    assert.ok(tok);

    // Re-approving same request rejected
    const reApprove = await srv.req('POST', `/v1/approvals/requests/${areqId}:approve`, { key: KEY_ISSUER, body: {} });
    assert.equal(reApprove.status, 409);

    // Cross-owner cannot use token
    const crossUse = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_B, headers: { 'Idempotency-Key': 'req_cross_1', 'X-Studio-Approval-Token': tok },
      body: { mode: 'preview', gpu: 'T4', request_id: 'req_cross_1' },
    });
    assert.equal(crossUse.status, 404);

    // Wrong mode (preview token for final) rejected
    const wrongMode = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_wmode_1', 'X-Studio-Approval-Token': tok },
      body: { mode: 'final', gpu: 'T4', request_id: 'req_wmode_1' },
    });
    assert.equal(wrongMode.status, 403);

    // Wrong GPU (T4 token for A100) rejected
    const wrongGpu = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_wgpu_1', 'X-Studio-Approval-Token': tok },
      body: { mode: 'preview', gpu: 'A100', request_id: 'req_wgpu_1' },
    });
    assert.equal(wrongGpu.status, 403);

    // Valid execution via X-Studio-Approval-Token header succeeds & never echoes token
    const okRun = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_ok_1', 'X-Studio-Approval-Token': tok },
      body: { mode: 'preview', gpu: 'T4', request_id: 'req_ok_1' },
    });
    assert.equal(okRun.status, 202);
    assert.equal(okRun.json.duplicate, false);
    assert.ok(!okRun.text.includes(tok), 'Response must never echo approval token');
    assert.ok(!okRun.text.includes(approved.json.jti), 'Response must never echo jti');

    // Exact idempotent replay with SAME request_id succeeds cleanly
    const idemReplay = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_ok_1', 'X-Studio-Approval-Token': tok },
      body: { mode: 'preview', gpu: 'T4', request_id: 'req_ok_1' },
    });
    assert.equal(idemReplay.status, 202);
    assert.equal(idemReplay.json.duplicate, true);
    assert.equal(idemReplay.json.job_id, okRun.json.job_id);

    // Single-use jti replay with a DIFFERENT request_id MUST be rejected!
    const jtiReplay = await srv.req('POST', `/v1/projects/${pid}/renders`, {
      key: KEY_A, headers: { 'Idempotency-Key': 'req_replay_2', 'X-Studio-Approval-Token': tok },
      body: { mode: 'preview', gpu: 'T4', request_id: 'req_replay_2' },
    });
    assert.equal(jtiReplay.status, 403);
    assert.match(jtiReplay.json.error.message, /already been used/i);
  } finally {
    await srv.close();
  }
});

test('Real Do Chai project prj_155727e7cf19ccd7 resolves all 10 pinned assets (incl. audio version) and dry-run packs into inputs.tar.gz', () => {
  const realDbDir = '/data/spikes/studio-v5-staging/staging_data/service';
  if (!fs.existsSync(path.join(realDbDir, 'studio_v5.sqlite'))) return;
  const store = createV5Store({ dataDir: realDbDir });
  try {
    const p = store.getProject('prj_155727e7cf19ccd7', 'owner_n8n_adapter');
    assert.equal(p.revision, 'rev_0001_44639525');
    assert.equal(p.spec.scenes.length, 18);
    assert.equal(p.spec.audio_tracks.length, 1);

    const fakeSvc = {
      resolveAssetFile(ownerId, ref) {
        if (ownerId !== 'owner_n8n_adapter') return null;
        const cleaned = String(ref).replace(/^asset:\/\//i, '');
        if (/^av_/.test(cleaned)) return store.getAssetVersion(ownerId, cleaned);
        if (/^ast_/.test(cleaned)) return store.getAsset(ownerId, cleaned);
        return store.findAssetByName(ownerId, path.basename(cleaned));
      },
    };
    const res = resolveOwnerAssetsForColab(p.spec, { assetService: fakeSvc, ownerId: 'owner_n8n_adapter' });
    assert.equal(Object.keys(res.bundledAssetFiles).length, 10);
    // Confirm pinned audio version av_fd1724c83282625b is honored!
    const audEntry = res.resolvedDetails.find((d) => d.original_ref === 'asset://ast_4b9d1184093d2fe6');
    assert.ok(audEntry, 'Missing Do Chai audio track resolution');
    assert.equal(audEntry.version_id, 'av_fd1724c83282625b');

    // Dry-run packager bundles all 10 files into inputs.tar.gz (zero GPU allocated!)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dc_real_pack_'));
    try {
      const board = buildV5UnifiedColabBoard({
        timeline: res.timeline,
        bundledAssetFiles: res.bundledAssetFiles,
        useGpuCompositor: true,
        requireGpu: true,
        preferNvenc: true,
      });
      const bp = path.join(tmp, 'board.json');
      fs.writeFileSync(bp, JSON.stringify(board));
      const pyOut = execFileSync('/data/video-studio/colab_render/.venv/bin/python', ['-c', `
import json, sys, tarfile
from pathlib import Path
sys.path.insert(0, '/data/video-studio/colab_render')
from colab_render.packager import package_v4_job
pkg = package_v4_job(job_id='dry_dc_real', board_path=Path(${JSON.stringify(bp)}), v4_dir=Path('/data/video-studio/v4'), staging_dir=Path(${JSON.stringify(tmp)}) / 'stg')
with tarfile.open(pkg.archive_path, 'r:gz') as tf:
    libs = sorted([n for n in tf.getnames() if n.startswith('library/')])
print(json.dumps({'count': len(libs), 'bytes': pkg.archive_path.stat().st_size, 'has_audio': any(n.endswith('.mp3') for n in libs)}))
`], { encoding: 'utf8' });
      const parsed = JSON.parse(pyOut.trim());
      assert.equal(parsed.count, 10);
      assert.equal(parsed.has_audio, true);
      assert.ok(parsed.bytes > 1_000_000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    store.close();
  }
});
