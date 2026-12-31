import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createStudioServer } from '../../src/server.js';

const FF = '/data/video-studio/bin/ffmpeg';

function makeSyntheticMp4(outDir) {
  const mp4 = path.join(outDir, 'synth_multiscene.mp4');
  // 4 seconds, 360x640, 25fps (100 frames) with distinct colored scenes + audible 440Hz sine
  execFileSync(FF, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1e40af:s=360x640:r=25:d=2',
    '-f', 'lavfi', '-i', 'color=c=#be123c:s=360x640:r=25:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-shortest',
    mp4,
  ]);
  return mp4;
}

function assertNoInternalPaths(obj) {
  const s = JSON.stringify(obj);
  assert.doesNotMatch(s, /\/data\/|\/tmp\/|\/home\//, `Leaked internal path in payload: ${s.slice(0, 300)}`);
}

async function withTestServer(fn, extraOpts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_mm_mcp_'));
  const mp4 = makeSyntheticMp4(tmp);
  const fullKey = 'full_owner_a_key_12345678901234567890';
  const inspectKey = 'inspect_owner_a_key_12345678901234567';
  const otherKey = 'other_owner_b_key_1234567890123456789';
  const inst = createStudioServer({
    apiKey: fullKey,
    signingSecret: 'test-sign-secret-multimodal-mcp-123456',
    approvalIssuerKey: 'approval_issuer_secret_key_1234567890123',
    publicUrl: 'https://staging.example.test',
    v5Enabled: true,
    dataDir: path.join(tmp, 'data'),
    workerBackend: 'colab',
    allowRealGpu: false,
    allowBlender: false,
    autoDispatch: false,
    principals: [
      { key: fullKey, owner_id: 'owner_a', label: 'full', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
      { key: inspectKey, owner_id: 'owner_a', label: 'ai_inspector_readonly', scopes: ['studio:read', 'studio:inspect'] },
      { key: otherKey, owner_id: 'owner_b', label: 'other', scopes: ['studio:read', 'studio:write', 'studio:preview'] },
    ],
    ...extraOpts,
  });

  const proj = inst.store.createProject({
    owner_id: 'owner_a',
    title: 'Multimodal Test Video',
    spec: {
      schema_version: '5.0.0',
      title: 'Multimodal Test Video',
      fps: 25,
      width: 360,
      height: 640,
      scenes: [
        { scene_id: 'sc0', duration_frames: 50, renderer: '2d', layers: [] },
        { scene_id: 'sc1', duration_frames: 50, renderer: '2d', layers: [] },
      ],
    },
  });
  const { job } = inst.store.reservePreviewJobAtomic({
    owner_id: 'owner_a',
    project_id: proj.project_id,
    request_id: `req_${crypto.randomBytes(6).toString('hex')}`,
    request_fingerprint: `fp_${crypto.randomBytes(6).toString('hex')}`,
    proposal_token: null,
    scope: 'full_timeline',
    scene_ids: ['sc0', 'sc1'],
    mode: 'preview',
    requested_renderer: '2d_compositor',
    scene_mix: { '2d': 2 },
    snapshot: proj.spec,
  });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(mp4)).digest('hex');
  inst.store.commitJobResultAtomic({
    job_id: job.job_id,
    status: 'ready',
    actual_renderer: 'test_renderer',
    artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: mp4, bytes: fs.statSync(mp4).size, sha256: sha }],
  });

  await new Promise((resolve) => inst.server.listen(0, '127.0.0.1', resolve));
  const addr = inst.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const connectClient = async (key, profile = null) => {
    const headers = { Authorization: `Bearer ${key}` };
    if (profile) headers['X-MCP-Client-Profile'] = profile;
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    return { client, transport };
  };

  try {
    await fn({ baseUrl, fullKey, inspectKey, otherKey, proj, job, mp4, connectClient, inst });
  } finally {
    await inst.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('least-privilege inspection key restricts tools and blocks REST mutations', async () => {
  await withTestServer(async ({ baseUrl, fullKey, inspectKey, proj, connectClient }) => {
    const insp = await connectClient(inspectKey, 'claude');
    const inspTools = (await insp.client.listTools()).tools.map((t) => t.name);
    for (const forbidden of [
      'create_project_v5', 'replace_project_timeline', 'render_project_v5',
      'render_scene_preview', 'propose_scene_edit', 'apply_scene_edit',
      'rollback_project', 'cancel_render', 'resume_render', 'issue_result_link',
      'create_project', 'render', 'upload_asset', 'import_asset', 'register_asset',
    ]) {
      assert.ok(!inspTools.includes(forbidden), `Inspection key must NOT expose ${forbidden}`);
    }
    for (const allowed of ['inspect_frame', 'inspect_frame_range', 'get_audio_preview', 'get_quality_report', 'get_render_result']) {
      assert.ok(inspTools.includes(allowed), `Inspection key MUST expose ${allowed}`);
    }
    await insp.transport.close();

    // Full key retains all authoring, render, delivery, and legacy tools
    const full = await connectClient(fullKey);
    const fullTools = (await full.client.listTools()).tools.map((t) => t.name);
    for (const expected of ['create_project_v5', 'render_project_v5', 'issue_result_link', 'inspect_frame_range', 'create_project']) {
      assert.ok(fullTools.includes(expected), `Full key must retain ${expected}`);
    }
    await full.transport.close();

    // REST 403 checks
    for (const [url, method, body] of [
      [`${baseUrl}/v1/projects`, 'POST', { timeline: {} }],
      [`${baseUrl}/v1/projects/${proj.project_id}/renders`, 'POST', { mode: 'preview', request_id: 'r1' }],
      [`${baseUrl}/v1/approvals/scene-edit`, 'POST', {}],
      [`${baseUrl}/api/projects`, 'GET', null],
    ]) {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${inspectKey}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, `Expected 403 for ${method} ${url}, got ${res.status}`);
    }
  });
});

test('inspect_frame returns native ImageContent without signed URL by default', async () => {
  await withTestServer(async ({ inspectKey, job, connectClient }) => {
    const { client, transport } = await connectClient(inspectKey, 'claude');
    const res = await client.callTool({
      name: 'inspect_frame',
      arguments: { job_id: job.job_id, timestamp_seconds: 1.0, preview_resolution: '480p' },
    });
    const textBlock = res.content.find((c) => c.type === 'text');
    const imgBlock = res.content.find((c) => c.type === 'image');
    const linkBlock = res.content.find((c) => c.type === 'resource_link');
    assert.ok(textBlock && imgBlock && linkBlock, 'Expected text + image + resource_link');
    assert.equal(imgBlock.mimeType, 'image/png');
    const rawPng = Buffer.from(imgBlock.data, 'base64');
    assert.equal(rawPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const json = JSON.parse(textBlock.text);
    assert.equal(json.artifact.url, undefined, 'Signed URL must be omitted by default');
    assert.ok(json.artifact.resource_uri.startsWith(`studio://jobs/${job.job_id}/artifacts/`));
    assertNoInternalPaths(json);
    await transport.close();
  });
});

test('inspect_frame_range delivers gemini embedded clip+audio vs claude auto fallback bundle', async () => {
  await withTestServer(async ({ inspectKey, job, connectClient }) => {
    // Gemini profile: native image + embedded mp4 clip + resource_link
    const g = await connectClient(inspectKey, 'gemini');
    const gr = await g.client.callTool({
      name: 'inspect_frame_range',
      arguments: {
        job_id: job.job_id,
        start_seconds: 0.5,
        end_seconds: 2.5,
        sample_count: 4,
        include_clip: true,
        include_audio: true,
        preview_resolution: '480p',
      },
    });
    assert.ok(gr.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'), 'gemini should get ImageContent');
    const emb = gr.content.find((c) => c.type === 'resource' && c.resource?.mimeType === 'video/mp4');
    assert.ok(emb, 'gemini should get EmbeddedResource video/mp4 clip');
    const clipBuf = Buffer.from(emb.resource.blob, 'base64');
    assert.ok(clipBuf.length > 1000 && clipBuf.subarray(4, 8).toString('ascii') === 'ftyp');
    const gJson = JSON.parse(gr.content[0].text);
    assert.equal(gJson.contact_sheet.url, undefined);
    assert.equal(gJson.clip.url, undefined);
    assertNoInternalPaths(gJson);
    await g.transport.close();

    // Claude profile with include_clip=true -> auto fallback bundle, ZERO audio, ZERO video blob
    const c = await connectClient(inspectKey, 'claude');
    const cr = await c.client.callTool({
      name: 'inspect_frame_range',
      arguments: {
        job_id: job.job_id,
        start_seconds: 0.5,
        end_seconds: 2.5,
        sample_count: 4,
        include_clip: true,
        preview_resolution: '480p',
      },
    });
    const imgs = cr.content.filter((x) => x.type === 'image');
    assert.ok(imgs.length >= 2, `claude fallback bundle should include contact sheet + transition strip/highlights (got ${imgs.length})`);
    assert.ok(!cr.content.some((x) => x.type === 'audio'), 'claude must NOT receive AudioContent');
    assert.ok(!cr.content.some((x) => x.type === 'resource' && x.resource?.mimeType === 'video/mp4'), 'claude must NOT receive raw video blob');
    const cJson = JSON.parse(cr.content[0].text);
    assert.equal(cJson.inspection_bundle, true);
    assert.ok(cJson.transition_strip, 'expected transition_strip in fallback bundle');
    assert.ok(cJson.audio_preview?.has_audio === true, 'expected audio QC metadata in fallback bundle');
    assert.ok(cJson.quality_report, 'expected quality_report in fallback bundle');
    assertNoInternalPaths(cJson);
    await c.transport.close();
  });
});

test('get_audio_preview returns AudioContent for gemini and omits for claude', async () => {
  await withTestServer(async ({ inspectKey, job, connectClient }) => {
    const g = await connectClient(inspectKey, 'gemini');
    const gr = await g.client.callTool({
      name: 'get_audio_preview',
      arguments: { job_id: job.job_id, start_seconds: 0, duration_seconds: 2, audio_format: 'wav' },
    });
    const aud = gr.content.find((x) => x.type === 'audio');
    assert.ok(aud, 'gemini should get AudioContent');
    assert.equal(aud.mimeType, 'audio/wav');
    assert.equal(Buffer.from(aud.data, 'base64').subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(JSON.parse(gr.content[0].text).artifact.url, undefined);
    await g.transport.close();

    const c = await connectClient(inspectKey, 'claude');
    const cr = await c.client.callTool({
      name: 'get_audio_preview',
      arguments: { job_id: job.job_id, start_seconds: 0, duration_seconds: 2, audio_format: 'mp3' },
    });
    assert.ok(!cr.content.some((x) => x.type === 'audio'), 'claude must NOT receive AudioContent');
    assert.equal(JSON.parse(cr.content[0].text).has_audio, true);
    await c.transport.close();
  });
});

test('resources/list, resources/read, owner isolation, byte cap, and get_render_result ResourceLink', async () => {
  await withTestServer(async ({ inspectKey, otherKey, job, connectClient }) => {
    const a = await connectClient(inspectKey, 'gemini');
    const rr = await a.client.callTool({ name: 'get_render_result', arguments: { job_id: job.job_id } });
    const link = rr.content.find((x) => x.type === 'resource_link');
    assert.ok(link && link.uri === `studio://jobs/${job.job_id}/video` && link.mimeType === 'video/mp4');
    assert.equal(JSON.parse(rr.content[0].text).artifacts[0].url, undefined);

    const listRes = await a.client.listResources();
    assert.ok(listRes.resources.some((r) => r.uri === `studio://jobs/${job.job_id}/video`));

    const readRes = await a.client.readResource({ uri: `studio://jobs/${job.job_id}/video` });
    assert.equal(readRes.contents[0].mimeType, 'video/mp4');
    const vidBuf = Buffer.from(readRes.contents[0].blob, 'base64');
    assert.equal(vidBuf.subarray(4, 8).toString('ascii'), 'ftyp');

    // Enforce tight response budget
    const capped = await a.client.callTool({
      name: 'inspect_frame_range',
      arguments: {
        job_id: job.job_id,
        sample_count: 9,
        inspection_bundle: true,
        max_response_bytes: 65536,
      },
    });
    const actualBytes = Buffer.byteLength(JSON.stringify({ content: capped.content }), 'utf8');
    assert.ok(actualBytes <= 65536, `Expected <= 65536 bytes, got ${actualBytes}`);
    const capJson = JSON.parse(capped.content[0].text);
    assert.equal(capJson.multimodal_delivery.response_budget.truncated, true);
    assert.ok(capJson.multimodal_delivery.response_budget.omitted_blocks.length > 0);
    await a.transport.close();

    // Cross-owner isolation
    const b = await connectClient(otherKey, 'gemini');
    await assert.rejects(() => b.client.readResource({ uri: `studio://jobs/${job.job_id}/video` }));
    await b.transport.close();
  });
});

test('resources/read enforces STUDIO_MCP_MAX_RESOURCE_BYTES cleanly', async () => {
  const prev = process.env.STUDIO_MCP_MAX_RESOURCE_BYTES;
  process.env.STUDIO_MCP_MAX_RESOURCE_BYTES = '65536';
  try {
    await withTestServer(async ({ inspectKey, job, connectClient, mp4 }) => {
      if (fs.statSync(mp4).size <= 65536) return;
      const a = await connectClient(inspectKey, 'gemini');
      await assert.rejects(
        () => a.client.readResource({ uri: `studio://jobs/${job.job_id}/video` }),
        /exceeds MCP resources\/read limit/i,
      );
      await a.transport.close();
    });
  } finally {
    if (prev === undefined) delete process.env.STUDIO_MCP_MAX_RESOURCE_BYTES;
    else process.env.STUDIO_MCP_MAX_RESOURCE_BYTES = prev;
  }
});
