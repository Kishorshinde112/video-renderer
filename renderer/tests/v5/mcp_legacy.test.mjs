// Smoke test: MCP tool registration (all 8 V5 tools + legacy coexistence) & lazy legacy project import.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../../src/server.js';

const KEY = 'mcp_smoke_test_key_0123456789abcdef012345';

function parseMcpResponse(text, contentType) {
  if (contentType.includes('application/json')) return JSON.parse(text);
  // Parse SSE event stream ("data: {...}")
  const lines = text.split('\n').filter((l) => l.startsWith('data:'));
  assert.ok(lines.length > 0, `Expected SSE data line in: ${text.slice(0, 300)}`);
  return JSON.parse(lines.at(-1).slice(5).trim());
}

describe('Video Studio V5 — MCP & Legacy Coexistence Smoke Tests', () => {
  test('mcp_exposes_all_8_v5_tools_alongside_legacy_tools', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v5-mcp-'));
    const inst = createStudioServer({
      apiKey: KEY,
      dataDir,
      workerBackend: 'stub',
      allowRealGpu: false,
      autoDispatch: false,
    });
    await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${inst.server.address().port}`;
    try {
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'x-api-key': KEY,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'v5-smoke-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const initJson = parseMcpResponse(await initRes.text(), initRes.headers.get('content-type') || '');
      assert.equal(initJson.result?.serverInfo?.name, 'video-studio');

      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'x-api-key': KEY,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listRes.status, 200);
      const listJson = parseMcpResponse(await listRes.text(), listRes.headers.get('content-type') || '');
      const names = new Set((listJson.result?.tools || []).map((t) => t.name));

      const expectedV5 = [
        'get_timeline_schema',
        'validate_timeline',
        'get_project_v5',
        'propose_scene_edit',
        'render_scene_preview',
        'apply_scene_edit',
        'get_render_result',
        'issue_result_link',
      ];
      for (const n of expectedV5) assert.ok(names.has(n), `Missing V5 MCP tool: ${n}`);

      const expectedLegacy = ['studio_catalog', 'create_project', 'get_project', 'list_projects', 'render'];
      for (const n of expectedLegacy) assert.ok(names.has(n), `Missing legacy MCP tool: ${n}`);
    } finally {
      inst.server.closeAllConnections?.();
      await inst.close();
    }
  });

  test('legacy_project_lazy_import_preserves_stable_ids', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v5-legimp-'));
    const legacyDir = path.join(tmpRoot, 'legacy_projects');
    const legId = 'abc123def456';
    fs.mkdirSync(path.join(legacyDir, legId), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, legId, 'project.json'), JSON.stringify({
      id: legId,
      spec: {
        title: 'Synthetic Legacy Pump Video',
        format: 'landscape',
        language: 'en',
        style: 'night',
        scenes: [
          { block: 'title', heading: 'Intro', duration: 4, narration: 'Welcome' },
          { block: 'scene3d', heading: 'Centrifugal Pump', duration: 6, kit: 'centrifugal_pump', camera: [{ fov: 50, pos: [0, 2, 5], target: [0, 0, 0] }] },
        ],
      },
    }));

    const inst = createStudioServer({
      apiKey: KEY,
      dataDir: path.join(tmpRoot, 'v5_data'),
      legacyProjectsDir: legacyDir,
      workerBackend: 'stub',
      allowRealGpu: false,
      autoDispatch: false,
    });
    await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${inst.server.address().port}`;
    try {
      const r1 = await fetch(`${baseUrl}/v1/projects/${legId}`, { headers: { 'x-api-key': KEY } });
      assert.equal(r1.status, 200);
      const p1 = await r1.json();
      assert.equal(p1.project_id, `prj_leg_${legId}`);
      assert.deepEqual(p1.scene_ids, [`sc_${legId}_00`, `sc_${legId}_01`]);
      assert.equal(p1.spec.scenes[1].renderer, '3d_moderngl');
      assert.equal(p1.spec.scenes[1].camera.fov, 50);

      // Second read returns identical IDs and revision
      const r2 = await fetch(`${baseUrl}/v1/projects/prj_leg_${legId}`, { headers: { 'x-api-key': KEY } });
      assert.equal(r2.status, 200);
      const p2 = await r2.json();
      assert.equal(p2.revision, p1.revision);
      assert.deepEqual(p2.scene_ids, p1.scene_ids);
    } finally {
      inst.server.closeAllConnections?.();
      await inst.close();
    }
  });
});
