import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { prefetchExternalAssetsForColab } from '../../src/v5/colab_bridge.js';
import { Spec } from '../../src/spec.js';
import { V5Error, sanitizeMultiline, toErrorPayload } from '../../src/v5/errors.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';

test('prefetchExternalAssetsForColab downloads valid external audio and rejects 404/private hosts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_pf_test_'));
  const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-audio-payload');
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(fakeMp3);
    } else if (req.url === '/missing.mp3') {
      res.writeHead(404);
      res.end('not found');
    } else {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(0));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const tl = {
      scenes: [{ scene_id: 's0', duration_frames: 60, layers: [] }],
      audio_tracks: [{ track_id: 'vo', asset_src: `${base}/ok.mp3` }],
    };
    const res = await prefetchExternalAssetsForColab(tl, { destDir: tmp, allowLocalhostForTests: true });
    assert.ok(res.timeline.audio_tracks[0].asset_src.startsWith('ext_'));
    assert.ok(res.timeline.audio_tracks[0].asset_src.endsWith('.mp3'));
    assert.equal(tl.audio_tracks[0].asset_src, `${base}/ok.mp3`, 'must not mutate input timeline');
    const bundledPath = res.bundledAssetFiles[res.timeline.audio_tracks[0].asset_src];
    assert.ok(fs.existsSync(bundledPath));
    assert.equal(fs.readFileSync(bundledPath).length, fakeMp3.length);

    // 404 fails cleanly with ASSET_NOT_FOUND
    await assert.rejects(
      () => prefetchExternalAssetsForColab({ scenes: [], audio_tracks: [{ track_id: 'vo', asset_src: `${base}/missing.mp3` }] }, { destDir: tmp, allowLocalhostForTests: true }),
      (err) => err instanceof V5Error && err.code === 'ASSET_NOT_FOUND' && /404/.test(err.message),
    );

    // SSRF guard blocks localhost when allowLocalhostForTests is false (default)
    await assert.rejects(
      () => prefetchExternalAssetsForColab({ scenes: [], audio_tracks: [{ track_id: 'vo', asset_src: `${base}/ok.mp3` }] }, { destDir: tmp }),
      (err) => err instanceof V5Error && err.code === 'ASSET_NOT_FOUND' && /Blocked private/.test(err.message),
    );
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render_frames.get_font resolves Gelasio/Noto Serif/DejaVu Serif cleanly without crashing', () => {
  const out = execFileSync(PY_GL, [
    '-c',
    `import sys, json; sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5'); import render_frames as rf; f = rf.get_font(64, 700, False, 'Gelasio', ['Noto Serif', 'DejaVu Serif']); f2 = rf.get_font(32, 400, False, 'Inter', []); print(json.dumps({'serif_path': str(getattr(f, 'path', '')), 'sans_path': str(getattr(f2, 'path', ''))}))`,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.match(parsed.serif_path, /Serif/i, `expected serif font, got ${parsed.serif_path}`);
  assert.match(parsed.sans_path, /inter/i, `expected Inter font, got ${parsed.sans_path}`);
});

test('errors.js maps RENDER_FAILED to 500 and preserves multiline tracebacks safely', () => {
  const longErr = new V5Error('RENDER_FAILED', 'Colab CLI failed: ' + 'x'.repeat(900), {
    details: { full_error: sanitizeMultiline('line1\nFileNotFoundError: missing\ntoken=ya29.secret') },
  });
  const payload = toErrorPayload(longErr, 'req_1');
  assert.equal(payload.status, 500);
  assert.equal(payload.body.error.code, 'RENDER_FAILED');
  assert.ok(payload.body.error.message.length > 500);
  assert.match(payload.body.error.details.full_error, /line1\nFileNotFoundError/);
  assert.doesNotMatch(payload.body.error.details.full_error, /ya29\.secret/);
});

test('legacy spec.js accepts 60 scenes and rejects 61 scenes', () => {
  const makeScenes = (n) => Array.from({ length: n }, (_, i) => ({ block: 'title', heading: `S${i}` }));
  assert.doesNotThrow(() => Spec.parse({ title: 'T60', scenes: makeScenes(60) }));
  assert.throws(() => Spec.parse({ title: 'T61', scenes: makeScenes(61) }));
});
