import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createV5Store } from '../../src/v5/store.js';
import { createAuthService } from '../../src/v5/auth.js';
import { createV5Service } from '../../src/v5/router.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_DIR = '/data/spikes/studio-v5-staging/renderer_v5';

test('11G: All 18 new Phase 11 MCP tools register cleanly (37 total) and enforce owner isolation + HMAC approval', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-11g-'));
  const store = createV5Store({ dataDir: tmp });
  const auth = createAuthService({
    signingSecret: 'test-signing-secret-11g',
    approvalIssuerKey: 'key_appr',
    principals: [
      { key: 'key_a', owner_id: 'owner_a', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
      { key: 'key_b', owner_id: 'owner_b', scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply'] },
    ],
  });
  const svc = createV5Service({ store, auth, libraryDir: tmp, autoDispatch: false });

  // Count registered MCP tools via lightweight stub server
  const toolNames = [];
  svc.registerMcpTools({ tool: (name) => toolNames.push(name) }, { owner_id: 'owner_a' });
  assert.equal(toolNames.length, 48, `expected 48 V5 MCP tools, got ${toolNames.length}: ${toolNames.join(', ')}`);
  for (const required of [
    'get_creative_capabilities', 'create_storyboard', 'validate_storyboard',
    'get_asset_catalog', 'register_asset', 'analyze_reference',
    'get_scene', 'get_layer', 'propose_layer_edit', 'propose_keyframe_edit',
    'propose_camera_edit', 'propose_audio_edit', 'inspect_frame',
    'inspect_frame_range', 'get_audio_preview', 'get_quality_report',
    'compare_revisions', 'rollback_project',
  ]) {
    assert.ok(toolNames.includes(required), `missing MCP tool ${required}`);
  }

  // Test HTTP endpoints end-to-end
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const handled = await svc.handleHttp(req, res, u.pathname);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reqJson = async (method, p, key, body = null, extraHdrs = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json', ...extraHdrs },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    const caps = await reqJson('GET', '/v1/creative/capabilities', 'key_a');
    assert.equal(caps.status, 200);
    assert.ok(caps.json.procedural_shapes.includes('star'));
    assert.ok(caps.json.camera_rigs_3d.includes('orbit'));

    // Create storyboard + compile editable timeline project
    const sb = await reqJson('POST', '/v1/storyboards', 'key_a', {
      compile_timeline: true,
      storyboard: {
        schema_version: '5.0.0',
        creative_direction_id: 'dir_11g',
        brief: { title: 'MCP Test', target_audience: 'Devs', goal: 'Verify 11G', duration_seconds: 2, aspect_ratio: '16:9', fps: 30, tone: 'crisp', key_messages: ['Works'] },
        shots: [{ shot_id: 's1', scene_id: 'sc1', start_frame: 0, duration_frames: 60, renderer: '2d', headline_text: 'Hello V5' }],
      },
    });
    assert.equal(sb.status, 201);
    const pid = sb.json.compiled_project.project_id;
    const rev0 = sb.json.compiled_project.revision;

    // Cross-owner 404 isolation
    const foreign = await reqJson('GET', `/v1/projects/${pid}/scenes/sc1`, 'key_b');
    assert.equal(foreign.status, 404);

    // Targeted read + propose layer/keyframe/camera/audio edits
    const sc = await reqJson('GET', `/v1/projects/${pid}/scenes/sc1`, 'key_a');
    assert.equal(sc.status, 200);
    const lid = sc.json.layer_ids.find((x) => x.includes('headline'));
    const ly = await reqJson('GET', `/v1/projects/${pid}/scenes/sc1/layers/${lid}`, 'key_a');
    assert.equal(ly.status, 200);

    const pLayer = await reqJson('POST', `/v1/projects/${pid}/layer-edits:propose`, 'key_a', {
      scene_id: 'sc1', layer_id: lid, expected_revision: rev0, updates: { text: 'Updated V5' },
    });
    assert.equal(pLayer.status, 200);

    const pKf = await reqJson('POST', `/v1/projects/${pid}/keyframe-edits:propose`, 'key_a', {
      scene_id: 'sc1', layer_id: lid, property: 'x', expected_revision: rev0, op: 'add',
      track: { keyframes: [{ frame: 0, value: 40 }, { frame: 30, value: 120 }] },
    });
    assert.equal(pKf.status, 200);

    const pCam = await reqJson('POST', `/v1/projects/${pid}/camera-edits:propose`, 'key_a', {
      scene_id: 'sc1', expected_revision: rev0, camera_updates: { fov: 42 },
    });
    assert.equal(pCam.status, 200);

    const pAud = await reqJson('POST', `/v1/projects/${pid}/audio-edits:propose`, 'key_a', {
      expected_revision: rev0,
      audio_tracks: [{ track_id: 'm1', kind: 'music', asset_src: 'synth:pad', start_frame: 0, end_frame: 60, volume: 0.4 }],
    });
    assert.equal(pAud.status, 200);
    assert.equal(pAud.json.impact.audio_only_remux_eligible, true);

    // Apply audio edit via dedicated approval authority token
    const appr = await reqJson('POST', '/v1/approvals/scene-edit', 'key_appr', {
      owner_id: 'owner_a', project_id: pid, proposal_token: pAud.json.proposal_token, expected_revision: rev0,
    });
    assert.equal(appr.status, 200);
    const applied = await reqJson('POST', `/v1/projects/${pid}/scene-edits:apply`, 'key_a', {
      proposal_token: pAud.json.proposal_token, expected_revision: rev0,
    }, { 'X-Studio-Approval-Token': appr.json.approval_token });
    assert.equal(applied.status, 200);
    const rev1 = applied.json.revision;

    // Compare revisions
    const cmp = await reqJson('POST', `/v1/projects/${pid}/revisions:compare`, 'key_a', {
      from_revision: rev0, to_revision: rev1,
    });
    assert.equal(cmp.status, 200);
    assert.equal(cmp.json.audio_changed, true);
  } finally {
    server.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11H: Audio mix cache hit, phrase anchor memoization hits, and GPU-native persistent layers work cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-11h-'));
  try {
    const py = `
import sys, time, os, json, numpy as np
sys.path.insert(0, ${JSON.stringify(RENDER_DIR)})
import audio_mix as am
import phase9_fx as p9
import render_frames as rf
from gpu_compositor import ModernGLCompositor

# 1. Audio mix cache miss -> hit speedup
cache_dir = os.path.join(${JSON.stringify(tmp)}, "aud_cache")
tracks = [{"track_id": "m1", "kind": "music", "asset_src": "synth:pad", "start_frame": 0, "end_frame": 60, "volume": 0.4}]
t0 = time.monotonic()
q1 = am.mix_audio_tracks(tracks, 30, 60, ${JSON.stringify(tmp)}, os.path.join(${JSON.stringify(tmp)}, "w1.wav"), audio_cache_dir=cache_dir)
dt_miss = time.monotonic() - t0
t1 = time.monotonic()
q2 = am.mix_audio_tracks(tracks, 30, 60, ${JSON.stringify(tmp)}, os.path.join(${JSON.stringify(tmp)}, "w2.wav"), audio_cache_dir=cache_dir)
dt_hit = time.monotonic() - t1
assert q1["audio_cache_hit"] is False
assert q2["audio_cache_hit"] is True
assert dt_hit < dt_miss * 0.5, f"expected audio cache speedup: miss={dt_miss:.3f}s hit={dt_hit:.3f}s"

# 2. Phrase anchor memoization
p9.clear_anchor_cache()
sc = {
    "scene_id": "sc_memo", "renderer": "2d", "duration_frames": 30,
    "layers": [
        {"layer_id": "card", "type": "ui_browser_window", "start_frame": 0, "end_frame": 30, "width": 500, "height": 260,
         "transform": {"x": 40, "y": 40}, "ui_props": {"body": "We offer 24/7 airport pickups daily.", "body_font_size": 28}},
    ],
}
lm = {"card": sc["layers"][0]}
for _ in range(10):
    b = p9.resolve_phrase_anchor_screen_box(sc, {"layer_id": "card", "phrase": "24/7 airport pickups", "frame": 5}, lm, 10, 30, rf.evaluate_scene_layers, rf.get_font, rf.wrap_lines, rf.has_devanagari)
    assert b is not None and b["width"] > 20
stats = p9.get_anchor_cache_stats()
assert stats["misses"] == 1 and stats["hits"] == 9, f"bad anchor stats: {stats}"

# 3. GPU-native persistent layers render inside ModernGL (no CPU post round-trip)
persist = [{"layer_id": "p_bar", "type": "shape", "shape_kind": "rect", "start_frame": 0, "end_frame": 30,
            "width": 160, "height": 12, "fill": "#5EF0D2", "transform": {"x": 20, "y": 150}}]
sc_g = {"scene_id": "sc_g", "renderer": "2d", "duration_frames": 30, "layers": [
    {"layer_id": "bg", "type": "gradient", "start_frame": 0, "end_frame": 30, "width": 320, "height": 180,
     "gradient": {"kind": "linear", "angle": 120, "stops": [{"at": 0, "color": "#06121F"}, {"at": 1, "color": "#102840"}]}}
]}
with ModernGLCompositor(320, 180) as gc:
    rgb_no_p, _ = rf._render_scene_frame_core(sc_g, 0, 0, 320, 180, 30, "#06121F", {"small_text_count": 0, "margin_warnings": 0}, "", {}, gpu_comp=gc)
    rgb_with_p, _ = rf._render_scene_frame_core(sc_g, 0, 0, 320, 180, 30, "#06121F", {"small_text_count": 0, "margin_warnings": 0}, "", {}, gpu_comp=gc, persistent_layers=persist)
    assert rgb_no_p != rgb_with_p, "GPU-native persistent layer must modify frame pixels"
    assert gc.max_cached_sprites >= 256
print(json.dumps({"ok": True, "aud_miss_s": round(dt_miss, 3), "aud_hit_s": round(dt_hit, 3), "anchor_stats": stats}))
`;
    const proc = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60000 });
    assert.equal(proc.status, 0, `PY_GL 11H failed: ${proc.stderr || proc.stdout}`);
    const out = JSON.parse(proc.stdout.trim().split('\n').at(-1));
    assert.equal(out.ok, true);
    console.log('11H MEASURED:', out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
