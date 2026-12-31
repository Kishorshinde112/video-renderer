import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createUnifiedGateway } from '../server.js';

function startJsonRpcMock(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = handler(body, req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${addr.port}/mcp`, close: () => new Promise((r) => srv.close(r)) });
    });
  });
}

async function rpc(url, key, method, params = {}, id = 1) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: resp.status, body: await resp.json() };
}

test('Unified MCP Gateway: 53 tools dedup, multimodal passthrough, params_json unwrap, auth, suspended fallback', async () => {
  const seenN8nCalls = [];
  const seenStudioCalls = [];

  const mockTools = [];
  for (let i = 0; i < 48; i++) mockTools.push({ name: `tool_${i}`, description: `n8n tool ${i}`, inputSchema: { type: 'object' } });
  mockTools.push(
    { name: 'wake_server', description: 'Wake InstaBox', inputSchema: { type: 'object' } },
    { name: 'inspect_frame', description: 'Frame PNG', inputSchema: { type: 'object', properties: { params_json: { type: 'string' } } } },
    { name: 'inspect_frame_range', description: 'Contact sheet', inputSchema: { type: 'object', properties: { params_json: { type: 'string' } } } },
    { name: 'get_audio_preview', description: 'Audio clip', inputSchema: { type: 'object', properties: { params_json: { type: 'string' } } } },
    { name: 'get_render_result', description: 'Render status', inputSchema: { type: 'object', properties: { params_json: { type: 'string' } } } },
    // Duplicate entry in upstream must be deduplicated
    { name: 'inspect_frame', description: 'Duplicate', inputSchema: { type: 'object' } },
  );

  const n8nMock = await startJsonRpcMock((body, req) => {
    assert.equal(req.headers.authorization, 'Bearer n8n-secret');
    if (body.method === 'tools/list') return { tools: mockTools };
    if (body.method === 'tools/call') {
      seenN8nCalls.push(body.params);
      return { content: [{ type: 'text', text: JSON.stringify({ routed: 'n8n', tool: body.params.name }) }] };
    }
    return {};
  });

  const studioMock = await startJsonRpcMock((body, req) => {
    assert.equal(req.headers.authorization, 'Bearer studio-inspect-secret');
    seenStudioCalls.push(body);
    if (body.method === 'tools/call' && body.params.name === 'inspect_frame') {
      return {
        content: [
          { type: 'text', text: JSON.stringify({ job_id: body.params.arguments.job_id, frame: body.params.arguments.frame }) },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        ],
      };
    }
    if (body.method === 'tools/call' && body.params.name === 'get_audio_preview') {
      return { content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }] };
    }
    if (body.method === 'tools/call' && body.params.name === 'get_render_result') {
      return {
        content: [
          { type: 'text', text: JSON.stringify({ status: 'ready' }) },
          { type: 'resource_link', uri: 'studio://jobs/j1/video', name: 'j1.mp4', mimeType: 'video/mp4' },
        ],
      };
    }
    if (body.method === 'resources/read') {
      return { contents: [{ uri: body.params.uri, mimeType: 'video/mp4', blob: 'AAAAIGZ0eXA=' }] };
    }
    return { resources: [] };
  });

  const gw = createUnifiedGateway({
    gatewayApiKey: 'gw-secret',
    n8nMcpUrl: n8nMock.url,
    n8nMcpApiKey: 'n8n-secret',
    studioMcpUrl: studioMock.url,
    studioInspectApiKey: 'studio-inspect-secret',
    studioTimeoutMs: 5000,
  });
  await new Promise((r) => gw.server.listen(0, '127.0.0.1', r));
  const gwUrl = `http://127.0.0.1:${gw.server.address().port}/mcp`;

  try {
    // 1. Auth enforcement
    const unauth = await rpc(gwUrl, 'wrong', 'tools/list');
    assert.equal(unauth.status, 401);

    // 2. /health unauthenticated
    const health = await fetch(`http://127.0.0.1:${gw.server.address().port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.upstreams.n8n_configured, true);

    // 3. tools/list returns 53 unique tools
    const listRes = await rpc(gwUrl, 'gw-secret', 'tools/list');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.result.tools.length, 53);
    assert.equal(new Set(listRes.body.result.tools.map((t) => t.name)).size, 53);

    // 4. Legacy params_json unwrap + native ImageContent passthrough
    const imgLegacy = await rpc(gwUrl, 'gw-secret', 'tools/call', {
      name: 'inspect_frame',
      arguments: { params_json: JSON.stringify({ job_id: 'j1', frame: 12 }) },
    });
    assert.equal(imgLegacy.body.result.content[1].type, 'image');
    assert.equal(imgLegacy.body.result.content[1].data, 'iVBORw0KGgo=');
    assert.equal(seenStudioCalls.at(-1).params.arguments.job_id, 'j1');
    assert.equal(seenStudioCalls.at(-1).params.arguments.frame, 12);

    // 5. Flat args + native AudioContent + ResourceLink + resources/read
    const aud = await rpc(gwUrl, 'gw-secret', 'tools/call', { name: 'get_audio_preview', arguments: { job_id: 'j1', duration_seconds: 3 } });
    assert.equal(aud.body.result.content[0].type, 'audio');
    const resLink = await rpc(gwUrl, 'gw-secret', 'tools/call', { name: 'get_render_result', arguments: { job_id: 'j1' } });
    assert.equal(resLink.body.result.content[1].type, 'resource_link');
    const resRead = await rpc(gwUrl, 'gw-secret', 'resources/read', { uri: 'studio://jobs/j1/video' });
    assert.equal(resRead.body.result.contents[0].blob, 'AAAAIGZ0eXA=');

    // 6. Regular tool routes to n8n
    const n8nCall = await rpc(gwUrl, 'gw-secret', 'tools/call', { name: 'wake_server', arguments: {} });
    assert.equal(JSON.parse(n8nCall.body.result.content[0].text).routed, 'n8n');
    assert.equal(seenN8nCalls.length, 1);

    // 7. Stop Studio mock -> tools/list and wake_server stay online; inspect_frame returns clean STUDIO_SUSPENDED_OR_UNREACHABLE
    await studioMock.close();
    const listStillUp = await rpc(gwUrl, 'gw-secret', 'tools/list');
    assert.equal(listStillUp.body.result.tools.length, 53);
    const wakeStillUp = await rpc(gwUrl, 'gw-secret', 'tools/call', { name: 'wake_server', arguments: {} });
    assert.equal(JSON.parse(wakeStillUp.body.result.content[0].text).routed, 'n8n');
    const suspended = await rpc(gwUrl, 'gw-secret', 'tools/call', { name: 'inspect_frame', arguments: { job_id: 'j1', frame: 0 } });
    assert.equal(suspended.body.result.isError, true);
    assert.equal(JSON.parse(suspended.body.result.content[0].text).error.code, 'STUDIO_SUSPENDED_OR_UNREACHABLE');
  } finally {
    await new Promise((r) => gw.server.close(r));
    await n8nMock.close();
    await studioMock.close().catch(() => {});
  }
});
