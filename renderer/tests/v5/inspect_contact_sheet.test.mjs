import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createV5Store } from '../../src/v5/store.js';
import { createAuthService } from '../../src/v5/auth.js';
import { createV5Service } from '../../src/v5/router.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const FF = '/data/video-studio/bin/ffmpeg';
const FP = '/data/video-studio/bin/ffprobe';

function makeTestEnv(mp4Path) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_ins_cs_'));
  const store = createV5Store({ dataDir: tmp });
  const auth = createAuthService({
    signingSecret: 'test-signing-secret-for-inspect-cs-1234567890',
    principals: [
      { key: 'owner_a_key_123456789012345', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
      { key: 'owner_b_key_123456789012345', owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
    ],
  });
  const baseUrlHolder = { url: '' };
  const service = createV5Service({
    store,
    auth,
    worker: { getStats: () => ({ backend: 'colab', allowRealGpu: true, allowBlender: false }) },
    publicBaseUrl: 'http://127.0.0.1:0',
    autoDispatch: false,
  });

  // Create a minimal project & committed render job pointing to mp4Path
  const proj = store.createProject({
    owner_id: 'owner_a',
    title: 'Inspect Test',
    spec: {
      schema_version: '5.0.0',
      title: 'Inspect Test',
      fps: 25,
      width: 540,
      height: 960,
      scenes: [{ scene_id: 'sc0', duration_frames: 75, renderer: '2d', layers: [] }],
    },
  });
  const { job } = store.reservePreviewJobAtomic({
    owner_id: 'owner_a',
    project_id: proj.project_id,
    request_id: `req_${crypto.randomBytes(6).toString('hex')}`,
    request_fingerprint: `fp_${crypto.randomBytes(6).toString('hex')}`,
    proposal_token: null,
    scope: 'full_timeline',
    scene_ids: ['sc0'],
    mode: 'preview',
    requested_renderer: '2d_compositor',
    scene_mix: { '2d': 1 },
    snapshot: proj.spec,
  });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(mp4Path)).digest('hex');
  store.commitJobResultAtomic({
    job_id: job.job_id,
    status: 'ready',
    actual_renderer: 'test_renderer',
    artifacts: [{
      kind: 'mp4',
      mime_type: 'video/mp4',
      file_path: mp4Path,
      bytes: fs.statSync(mp4Path).size,
      sha256: sha,
    }],
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host}`);
    const handled = await service.handleHttp(req, res, u.pathname);
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });

  return { tmp, store, auth, service, job, server, baseUrlHolder };
}

function assertNoInternalPaths(obj) {
  const s = JSON.stringify(obj);
  assert.ok(!s.includes('/tmp/'), `Response leaked /tmp/ path: ${s.slice(0, 400)}`);
  assert.ok(!s.includes('/data/'), `Response leaked /data/ path: ${s.slice(0, 400)}`);
  assert.ok(!s.includes('"sheet_path"'), 'Response leaked sheet_path');
  assert.ok(!s.includes('"clip_path"'), 'Response leaked clip_path');
  assert.ok(!s.includes('"output_path"'), 'Response leaked output_path');
  assert.ok(!s.includes('"file_path"'), 'Response leaked file_path');
}

test('inspect_frame_range PNG contact sheet: full-video, legacy, seconds, exact frames, max 36, conflicts, audio clip, rational FPS, VFR PTS, owner isolation, MCP inline image', async () => {
  const mediaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_ins_media_'));
  const cfrMp4 = path.join(mediaTmp, 'cfr_25_audio.mp4');
  const ntscMp4 = path.join(mediaTmp, 'ntsc_2997.mp4');
  const vfrMp4 = path.join(mediaTmp, 'vfr_test.mp4');

  // 1. CFR 25fps portrait 360x640 with 3.0s = 75 frames + audible sine audio
  execFileSync(FF, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=25:duration=3.0',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=3.0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'aac', '-b:a', '128k', '-shortest',
    cfrMp4,
  ]);
  // 2. Non-integer rational FPS 30000/1001 (~29.97fps), 60 frames
  execFileSync(FF, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30000/1001:duration=2.0',
    '-frames:v', '60',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    ntscMp4,
  ]);
  // 3. Synthetic VFR MP4 by concatenating a 0.2s segment (2f @ 10fps) + 0.6s segment (18f @ 30fps) via concat timestamps (mk -> remux mp4)
  const vfrSegA = path.join(mediaTmp, 'vfr_a.mp4');
  const vfrSegB = path.join(mediaTmp, 'vfr_b.mp4');
  const vfrMkv = path.join(mediaTmp, 'vfr.mkv');
  execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:rate=10:duration=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', vfrSegA]);
  execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:rate=30:duration=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', vfrSegB]);
  const vfrList = path.join(mediaTmp, 'vfr.txt');
  fs.writeFileSync(vfrList, `file '${vfrSegA}'\nfile '${vfrSegB}'\n`);
  execFileSync(FF, ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', vfrList, '-c', 'copy', vfrMkv]);
  execFileSync(FF, ['-v', 'error', '-y', '-i', vfrMkv, '-c:v', 'copy', '-fps_mode', 'passthrough', vfrMp4]);

  const env = makeTestEnv(cfrMp4);
  const envNtsc = makeTestEnv(ntscMp4);
  const envVfr = makeTestEnv(vfrMp4);

  await new Promise((r) => env.server.listen(0, '127.0.0.1', r));
  const port = env.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const reqPost = async (pathUrl, body, key = 'owner_a_key_123456789012345') => {
    const resp = await fetch(`${baseUrl}${pathUrl}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
    });
    return { status: resp.status, json: await resp.json() };
  };

  try {
    // (a) Full-video contact_sheet=true with no range -> default 3x3 PNG, endpoints 0 and 74, signed URL download, no internal paths
    const full = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { contact_sheet: true });
    assert.equal(full.status, 200);
    assertNoInternalPaths(full.json);
    assert.equal(full.json.sampled_count, 9);
    assert.equal(full.json.contact_sheet.mime_type, 'image/png');
    assert.deepEqual(full.json.contact_sheet.grid.cols, 3);
    assert.deepEqual(full.json.contact_sheet.grid.rows, 3);
    assert.equal(full.json.contact_sheet.frame_indices[0], 0);
    assert.equal(full.json.contact_sheet.frame_indices[8], 74);
    assert.equal(full.json.contact_sheet.fps.rational, '25/1');
    assert.match(full.json.contact_sheet.timestamps[0], /^00:00\.000$/);
    assert.match(full.json.contact_sheet.timestamps[8], /^00:02\.960$/);
    assert.ok(full.json.contact_sheet.url.includes('/v1/delivery/'));
    assert.ok(full.json.contact_sheet.expires_at);

    // Download signed PNG artifact & verify magic bytes + SHA-256
    const dlPath = new URL(full.json.contact_sheet.url).pathname;
    const dlResp = await fetch(`${baseUrl}${dlPath}`);
    assert.equal(dlResp.status, 200);
    assert.equal(dlResp.headers.get('content-type'), 'image/png');
    const dlBuf = Buffer.from(await dlResp.arrayBuffer());
    assert.deepEqual([...dlBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]); // PNG magic
    assert.equal(crypto.createHash('sha256').update(dlBuf).digest('hex'), full.json.contact_sheet.sha256);

    // Tampered token rejected
    const badDl = await fetch(`${baseUrl}${dlPath}tamper`);
    assert.equal(badDl.status, 401);

    // (b) Backward-compatible legacy { start_frame, end_frame, step }
    const leg = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { start_frame: 0, end_frame: 60, step: 10 });
    assert.equal(leg.status, 200);
    assertNoInternalPaths(leg.json);
    assert.deepEqual(leg.json.contact_sheet.frame_indices, [0, 10, 20, 30, 40, 50, 60]);

    // (c) Seconds range with endpoint-inclusive even sampling
    const secR = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { start_seconds: 0.4, end_seconds: 2.0, sample_count: 4 });
    assert.equal(secR.status, 200);
    assert.equal(secR.json.sampled_count, 4);
    assert.equal(secR.json.contact_sheet.frame_indices[0], 10);
    assert.equal(secR.json.contact_sheet.frame_indices[3], 50);

    // (d) Exact frames array preserves requested ordering
    const exact = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { frames: [40, 5, 20, 74] });
    assert.equal(exact.status, 200);
    assert.deepEqual(exact.json.contact_sheet.frame_indices, [40, 5, 20, 74]);
    assert.equal(exact.json.contact_sheet.grid.cols, 2);
    assert.equal(exact.json.contact_sheet.grid.rows, 2);

    // (e) Max sample_count=36 succeeds (6x6), 37 fails (400)
    const max36 = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { contact_sheet: true, sample_count: 36 });
    assert.equal(max36.status, 200);
    assert.equal(max36.json.sampled_count, 36);
    assert.equal(max36.json.contact_sheet.grid.cols, 6);
    assert.equal(max36.json.contact_sheet.grid.rows, 6);

    const bad37 = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { contact_sheet: true, sample_count: 37 });
    assert.equal(bad37.status, 400);

    // (f) Conflicting selection modes rejected with 400
    for (const badBody of [
      { frames: [0, 10], start_frame: 0 },
      { frames: [0, 10], start_seconds: 0 },
      { frames: [0, 10], sample_count: 2 },
      { frames: [0, 10], step: 5 },
      { start_frame: 0, start_seconds: 0.5 },
      { start_frame: 0, end_frame: 50, step: 10, sample_count: 4 },
      { frames: [9999] },
    ]) {
      const r = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, badBody);
      assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(badBody)}, got ${r.status}`);
    }

    // (g) include_clip with include_audio=true (audio stream present) vs include_audio=false (no audio stream)
    const clipAud = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, {
      start_seconds: 0.5, end_seconds: 2.0, contact_sheet: false, include_clip: true, include_audio: true,
    });
    assert.equal(clipAud.status, 200);
    assert.equal(clipAud.json.contact_sheet, null);
    assert.equal(clipAud.json.clip.has_audio, true);
    const clipAudBytes = Buffer.from(await (await fetch(`${baseUrl}${new URL(clipAud.json.clip.url).pathname}`)).arrayBuffer());
    const clipAudFile = path.join(mediaTmp, 'dl_aud.mp4');
    fs.writeFileSync(clipAudFile, clipAudBytes);
    const probeAud = JSON.parse(execFileSync(FP, ['-v', 'error', '-show_streams', '-of', 'json', clipAudFile], { encoding: 'utf8' }));
    assert.ok(probeAud.streams.some((s) => s.codec_type === 'audio'), 'Expected synchronized audio stream');

    const clipNoAud = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, {
      start_seconds: 0.5, end_seconds: 2.0, contact_sheet: false, include_clip: true, include_audio: false,
    });
    assert.equal(clipNoAud.status, 200);
    assert.equal(clipNoAud.json.clip.has_audio, false);
    const clipNoAudBytes = Buffer.from(await (await fetch(`${baseUrl}${new URL(clipNoAud.json.clip.url).pathname}`)).arrayBuffer());
    const clipNoAudFile = path.join(mediaTmp, 'dl_noaud.mp4');
    fs.writeFileSync(clipNoAudFile, clipNoAudBytes);
    const probeNoAud = JSON.parse(execFileSync(FP, ['-v', 'error', '-show_streams', '-of', 'json', clipNoAudFile], { encoding: 'utf8' }));
    assert.ok(!probeNoAud.streams.some((s) => s.codec_type === 'audio'), 'Expected no audio stream when include_audio=false');

    // (h) Owner isolation
    const wrongOwner = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-range`, { contact_sheet: true }, 'owner_b_key_123456789012345');
    assert.equal(wrongOwner.status, 404);

    // (i) Single-frame inspect_frame still works and leaks no paths
    const sf = await reqPost(`/v1/render-jobs/${env.job.job_id}/inspect-frame`, { frame: 10 });
    assert.equal(sf.status, 200);
    assertNoInternalPaths(sf.json);
    assert.equal(sf.json.frame, 10);
    assert.equal(sf.json.timecode, '00:00.400');

    // (j) Non-integer rational FPS (30000/1001)
    const ntscRes = envNtsc.service.inspectFrameRange({ owner_id: 'owner_a' }, envNtsc.job.job_id, { contact_sheet: true, sample_count: 4 });
    assert.equal(ntscRes.contact_sheet.fps.rational, '30000/1001');
    assert.equal(ntscRes.contact_sheet.fps.is_vfr, false);
    assert.equal(ntscRes.contact_sheet.fps.timestamp_source, 'rational_fps');
    // Frame 30 @ 30000/1001 = 1.001s -> 00:01.001
    const ntscExact = envNtsc.service.inspectFrameRange({ owner_id: 'owner_a' }, envNtsc.job.job_id, { frames: [0, 30] });
    assert.equal(ntscExact.contact_sheet.timestamps[0], '00:00.000');
    assert.equal(ntscExact.contact_sheet.timestamps[1], '00:01.001');

    // (k) VFR media uses decoded presentation timestamps (pts_time)
    const vfrRes = envVfr.service.inspectFrameRange({ owner_id: 'owner_a' }, envVfr.job.job_id, { contact_sheet: true, sample_count: 6 });
    assert.equal(vfrRes.contact_sheet.fps.is_vfr, true, `Expected VFR detected, got ${JSON.stringify(vfrRes.contact_sheet.fps)}`);
    assert.equal(vfrRes.contact_sheet.fps.timestamp_source, 'decoded_pts');
    assert.ok(vfrRes.contact_sheet.timestamps.length >= 2);

    // (l) MCP inspect_frame_range returns inline PNG image content alongside JSON text; no duplicate tool added
    const mcp = new McpServer({ name: 'test', version: '1.0.0' });
    const regNames = [];
    const origTool = mcp.tool.bind(mcp);
    const handlers = {};
    mcp.tool = (name, desc, schema, handler) => {
      regNames.push(name);
      handlers[name] = handler;
      return origTool(name, desc, schema, handler);
    };
    env.service.registerMcpTools(mcp, { owner_id: 'owner_a' });
    assert.equal(regNames.filter((n) => n.includes('contact_sheet')).length, 0, 'Must NOT add a separate contact_sheet MCP tool');
    const mcpOut = await handlers.inspect_frame_range({ job_id: env.job.job_id, contact_sheet: true, sample_count: 4 });
    assert.equal(mcpOut.content[0].type, 'text');
    assert.equal(mcpOut.content[1].type, 'image');
    assert.equal(mcpOut.content[1].mimeType, 'image/png');
    const inlineBuf = Buffer.from(mcpOut.content[1].data, 'base64');
    assert.deepEqual([...inlineBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assertNoInternalPaths(JSON.parse(mcpOut.content[0].text));
  } finally {
    env.server.close();
    fs.rmSync(env.tmp, { recursive: true, force: true });
    fs.rmSync(envNtsc.tmp, { recursive: true, force: true });
    fs.rmSync(envVfr.tmp, { recursive: true, force: true });
    fs.rmSync(mediaTmp, { recursive: true, force: true });
  }
});
