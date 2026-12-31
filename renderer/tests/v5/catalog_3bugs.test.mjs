import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { compileLegacyProjectToV5, importLegacyProjectToV5 } from '../../src/v5/legacy_to_v5.js';
import { runPreRenderQc } from '../../src/v5/output_qc.js';

const FF = '/data/video-studio/bin/ffmpeg';
const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';

test('Bug 1: video background decodes muted looping frames with real motion pixel deltas', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_vidbg_'));
  const clip = path.join(tmp, 'moving.mp4');
  // 2s animated RGB testsrc2 clip with an audio track (must be ignored/muted)
  execFileSync(FF, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', clip,
  ]);
  try {
    const out = execFileSync(PY_GL, [
      '-c',
      `
import sys, json, numpy as np
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
import render_frames as rf
layer = {'layer_id':'v0','type':'video','asset_src':'moving.mp4','width':320,'height':180,'opacity':1.0,'transform':{'x':0,'y':0,'z':0}}
st = {'x':0,'y':0,'width':320,'height':180,'opacity':1.0,'scale_x':1.0,'scale_y':1.0,'rotation_z':0.0}
qc = {'small_text_count':0,'margin_warnings':0}
f0 = np.asarray(rf.render_layer_to_rgba(layer, st, 0, 0, 320, 180, 25, qc, sys.argv[1], {}, {}), dtype=np.float32)[...,:3]
f25 = np.asarray(rf.render_layer_to_rgba(layer, st, 25, 25, 320, 180, 25, qc, sys.argv[1], {}, {}), dtype=np.float32)[...,:3]
f65 = np.asarray(rf.render_layer_to_rgba(layer, st, 65, 65, 320, 180, 25, qc, sys.argv[1], {}, {}), dtype=np.float32)[...,:3]
rf.close_video_decoders()
print(json.dumps({
  'mean0': float(f0.mean()),
  'diff_0_25': float(np.abs(f0 - f25).mean()),
  'diff_25_65': float(np.abs(f25 - f65).mean()),
  'mean65': float(f65.mean()),
}))
`,
      tmp,
    ], { encoding: 'utf8' });
    const stats = JSON.parse(out.trim().split('\n').pop());
    assert.ok(stats.mean0 > 20, `frame 0 should not be black (mean=${stats.mean0})`);
    assert.ok(stats.diff_0_25 > 10, `expected motion diff between f0 and f25 (got ${stats.diff_0_25})`);
    assert.ok(stats.mean65 > 20, `looped frame 65 (>2s clip) should not be black (mean=${stats.mean65})`);
    assert.ok(stats.diff_25_65 > 5, `looped frame 65 should continue animating (diff=${stats.diff_25_65})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Bug 2: explicit scene duration with top-level voiceover keeps exact total duration and zero gaps', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_vo_dur_'));
  const lib = path.join(tmp, 'lib');
  fs.mkdirSync(lib);
  const vo = path.join(lib, 'full_vo.mp3');
  execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=7.8', '-c:a', 'libmp3lame', vo]);
  try {
    const proj = {
      id: 'durtest00001',
      spec: {
        title: 'Explicit Duration VO',
        format: 'landscape',
        captions: false,
        voiceover: { src: 'full_vo.mp3' },
        scenes: [
          { block: 'title', heading: 'One', narration: 'First scene narration words here.', duration: 2.4 },
          { block: 'media', heading: 'Two', narration: 'Second scene has more words.', duration: 3.2 },
          { block: 'end', heading: 'Three', narration: 'Short end.', duration: 2.8 },
        ],
      },
    };
    const res = await compileLegacyProjectToV5(proj, { mode: 'final', workDir: path.join(tmp, 'w'), libraryDir: lib, synthesizeAudio: false, fps: 25 });
    const durs = res.timeline.scenes.map((s) => s.duration_frames / 25);
    assert.deepEqual(durs, [2.4, 3.2, 2.8]);
    assert.equal(res.expectedDurationSec, 8.4);
    assert.equal(res.timeline.audio_tracks[0].start_frame, 0);
    assert.equal(res.timeline.audio_tracks[1].start_frame, res.timeline.scenes[0].duration_frames);
    assert.equal(res.timeline.audio_tracks[2].start_frame, res.timeline.scenes[0].duration_frames + res.timeline.scenes[1].duration_frames);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Bug 3: callout label matches media heading scale with card padding and leader line, and passes pre-render QC on l9pxuodjslx1', async () => {
  const tl = importLegacyProjectToV5({
    id: 'co1080test01',
    spec: {
      title: 'Callout Test',
      format: 'landscape',
      captions: false,
      scenes: [
        { block: 'callout', heading: 'Check panel', label: 'Cover the electrics', sublabel: 'Keep clear of the jet', x: 0.28, y: 0.5, duration: 5 },
      ],
    },
  }, { fps: 25 });
  const layers = tl.scenes[0].layers;
  const lbl = layers.find((l) => l.layer_id.endsWith('_label'));
  const card = layers.find((l) => l.layer_id.endsWith('_label_card'));
  const leader = layers.find((l) => l.layer_id.endsWith('_leader'));
  assert.ok(lbl && card && leader, 'Expected label, label_card, and leader layers');
  assert.ok(lbl.text_style.font_size >= 48, `Expected callout font >= 48px at 1080p, got ${lbl.text_style.font_size}`);
  assert.ok(card.height >= 108, `Expected callout card height >= 10% of 1080p, got ${card.height}`);
  assert.equal(leader.type, 'ui_connector');

  // Verify real l9pxuodjslx1 project compiles to ~410.15s, deduplicates hold-drip.mp4, and passes strict pre-render QC
  const realProj = JSON.parse(fs.readFileSync('/data/spikes/studio/projects/l9pxuodjslx1/project.json', 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_l9_'));
  try {
    const comp = await compileLegacyProjectToV5(realProj, {
      mode: 'preview',
      workDir: tmp,
      libraryDir: '/data/spikes/studio/library',
      synthesizeAudio: false,
      fps: 25,
    });
    assert.ok(Math.abs(comp.expectedDurationSec - 410.15) < 1.0, `Expected ~410.15s, got ${comp.expectedDurationSec}`);
    const mp4Keys = Object.keys(comp.bundledAssetFiles).filter((k) => k.endsWith('.mp4'));
    assert.equal(mp4Keys.length, 4, `Expected 4 unique deduplicated HC_CLIP mp4s, got ${mp4Keys.length}: ${mp4Keys}`);
    assert.ok(comp.timeline.scenes[0].layers.some((ly) => ly.type === 'video'), 'title scene 0 must include video background');
    const preQc = runPreRenderQc(comp.timeline, { expectAudio: true, strictLayout: true });
    assert.equal(preQc.passed, true, `l9pxuodjslx1 pre-render QC failed: ${JSON.stringify(preQc.failures)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
