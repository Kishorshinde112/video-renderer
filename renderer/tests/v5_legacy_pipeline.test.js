import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  importLegacyProjectToV5,
  scaleTimelineResolution,
  rateForWpm,
} from '../src/v5/legacy_to_v5.js';
import { validateTimelineSpec, runLayoutAndContrastAudit } from '../src/v5/validator.js';
import { runPreRenderQc, runPostRenderOutputQc, assertPostRenderOutputQc } from '../src/v5/output_qc.js';
import { renderV5TimelineOnColab } from '../src/v5/colab_bridge.js';

const FF = '/data/video-studio/bin/ffmpeg';

test('fdpuncpgyrw0 real project compiles cleanly for both 1080x1920 final and 540x960 preview', () => {
  const projPath = '/data/spikes/studio/projects/fdpuncpgyrw0/project.json';
  assert.ok(fs.existsSync(projPath), 'fdpuncpgyrw0 project.json must exist');
  const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));

  const finalTl = importLegacyProjectToV5(proj);
  const previewTl = importLegacyProjectToV5(proj, { targetWidth: 540, targetHeight: 960, mode: 'preview' });

  for (const [label, tl, expW, expH] of [
    ['final', finalTl, 1080, 1920],
    ['preview', previewTl, 540, 960],
  ]) {
    assert.equal(tl.width, expW, `${label} width`);
    assert.equal(tl.height, expH, `${label} height`);
    assert.equal(tl.scenes.length, 8, `${label} scene count`);
    assert.equal(tl.audio_tracks.length, 8, `${label} must emit 8 voiceover tracks`);
    assert.ok(tl.audio_tracks.every((t) => t.kind === 'voiceover' && t.voice_id === 'en-US-AndrewNeural' && t.tts_text));

    // Must preserve per-scene background colors, kickers, subheadings, bullets, and CTA
    assert.equal(tl.scenes[0].background_color, '#091629');
    assert.equal(tl.scenes[1].background_color, '#103339');
    assert.ok(tl.scenes[0].layers.some((l) => l.text === 'COLD EMAIL AUTOMATION'));
    assert.ok(tl.scenes[0].layers.some((l) => l.text === '“Hi, we help businesses like yours grow.”'));
    assert.equal(tl.scenes[1].layers.filter((l) => /_bullet_\d+_text$/.test(l.layer_id)).length, 3);
    assert.ok(tl.scenes[7].layers.some((l) => l.text === 'DM “DEMO”'));

    // Narration must NEVER become a single full-scene paragraph caption
    const s0Caps = tl.scenes[0].layers.filter((l) => l.type === 'caption');
    assert.ok(s0Caps.length >= 2, `${label} scene 0 should chunk captions into multiple short pages`);
    for (const c of s0Caps) {
      assert.ok(c.text.split(/\s+/).length <= 6, `${label} caption chunk too long: "${c.text}"`);
    }

    // Scene durations must follow narration length, NOT unconditional 5s
    const durs = tl.scenes.map((s) => s.duration_frames);
    assert.ok(new Set(durs).size > 1, `${label} narrated scene durations must vary by narration`);

    const qc = runPreRenderQc(tl, { expectAudio: true, strictLayout: true });
    assert.equal(qc.passed, true, `${label} pre-render QC failed: ${JSON.stringify(qc.failures)}`);
    assert.equal(qc.layout_audit.warning_count, 0, `${label} unexpected layout warnings: ${JSON.stringify(qc.layout_audit.warnings)}`);
  }
});

test('synthetic legacy fixtures: landscape, square, daylight, Hindi, stat/chart/media/callout/scene3d', () => {
  const synth = {
    id: 'synth01',
    spec: {
      title: 'Multi-block Fixture',
      format: 'landscape',
      style: 'daylight',
      language: 'en',
      captions: true,
      brand: 'ACME STUDIO',
      music: { src: 'bg_music.mp3', volume: 0.14, duck: true },
      scenes: [
        { block: 'title', kicker: 'INTRO', heading: 'Modern Engineering', subheading: 'Built for clarity.', narration: 'Welcome to modern engineering explained clearly.' },
        { block: 'bullets', heading: 'Key Parts', items: ['Volute casing', 'Semi-open impeller', 'Mechanical seal'], narration: 'There are three key parts inside this pump.' },
        { block: 'stat', value: 98.5, suffix: '%', decimals: 1, label: 'Efficiency rating', narration: 'It reaches nearly ninety nine percent efficiency.' },
        { block: 'chart', heading: 'Throughput', unit: 'L/s', data: [{ label: 'Low', value: 12 }, { label: 'Mid', value: 28 }, { label: 'High', value: 45 }], narration: 'Throughput scales steadily across operating speeds.' },
        { block: 'callout', heading: 'Seal Zone', label: 'Flush Port', sublabel: 'Cooling line', x: 0.4, y: 0.5, narration: 'This flush port cools the mechanical seal.' },
        { block: 'end', heading: 'Ready to start?', subheading: 'Book a quick walkthrough.', cta: 'Get Started', narration: 'Message us today to book a quick walkthrough.' },
      ],
    },
  };

  const tl = importLegacyProjectToV5(synth);
  assert.equal(tl.width, 1920);
  assert.equal(tl.height, 1080);
  assert.equal(tl.aspect_preset, '16:9');
  assert.equal(tl.audio_tracks.length, 7); // 6 VO + 1 music
  const mus = tl.audio_tracks.find((t) => t.kind === 'music');
  assert.ok(mus && mus.loop === true && mus.duck_under.length === 6);
  const v = validateTimelineSpec(tl);
  assert.equal(v.valid, true, JSON.stringify(v.issues));
  assert.equal(runPreRenderQc(tl, { expectAudio: true, strictLayout: true }).passed, true);

  // Square + Hindi + captions:false + voice:null
  const hiProj = {
    id: 'hifix01',
    spec: {
      title: 'Hindi Square',
      format: 'square',
      style: 'midnight',
      language: 'hi',
      voice: null,
      captions: false,
      scenes: [
        { block: 'title', heading: 'समुद्री इंजीनियरिंग', subheading: 'जहाज़ कैसे चलता है?', narration: 'नमस्ते, आज हम जानेंगे कि जहाज़ कैसे चलता है।' },
      ],
    },
  };
  const hiTl = importLegacyProjectToV5(hiProj);
  assert.equal(hiTl.width, 1080);
  assert.equal(hiTl.height, 1080);
  assert.equal(hiTl.audio_tracks.length, 0);
  assert.equal(hiTl.scenes[0].layers.filter((l) => l.type === 'caption').length, 0);
  const hiQc = runPreRenderQc(hiTl, { expectAudio: false, strictLayout: true });
  assert.equal(hiQc.passed, true, JSON.stringify(hiQc.failures));
});

test('scaleTimelineResolution scales coordinates, fonts, paddings, and keyframes proportionally', () => {
  const tl = importLegacyProjectToV5({
    id: 'scale01',
    spec: {
      title: 'Scale Test',
      format: 'portrait',
      scenes: [{ block: 'title', kicker: 'TEST', heading: 'Hello World', subheading: 'Sub text here', narration: 'Short narration test.' }],
    },
  });
  const half = scaleTimelineResolution(tl, 540, 960);
  assert.equal(half.width, 540);
  assert.equal(half.height, 960);
  const hFull = tl.scenes[0].layers.find((l) => l.layer_id.endsWith('_heading'));
  const hHalf = half.scenes[0].layers.find((l) => l.layer_id.endsWith('_heading'));
  assert.equal(hHalf.transform.x, Number((hFull.transform.x * 0.5).toFixed(2)));
  assert.equal(hHalf.text_style.font_size, Number((hFull.text_style.font_size * 0.5).toFixed(2)));
  assert.equal(hHalf.keyframes['transform.y'].keyframes[0].value, Number((hFull.keyframes['transform.y'].keyframes[0].value * 0.5).toFixed(2)));
});

test('rateForWpm clamps cleanly to schema regex /^[+-]\\d{1,2}%$/', () => {
  assert.equal(rateForWpm(150), '+0%');
  assert.equal(rateForWpm(155), '+3%');
  assert.equal(rateForWpm(260), '+73%');
  assert.equal(rateForWpm(400), '+99%');
  assert.equal(rateForWpm(60), '-50%');
  for (const w of [60, 80, 130, 150, 155, 170, 260, 400]) {
    assert.match(rateForWpm(w), /^[+-]\d{1,2}%$/);
  }
});

test('output_qc rejects missing audio, silent audio, wrong duration, and layout collisions; accepts valid narrated MP4', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_oqc_test_'));
  try {
    const noAudioMp4 = path.join(tmp, 'no_audio.mp4');
    const silentMp4 = path.join(tmp, 'silent.mp4');
    const goodMp4 = path.join(tmp, 'good.mp4');
    execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x06121F:s=540x960:d=4:r=25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', noAudioMp4]);
    execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x06121F:s=540x960:d=4:r=25', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', silentMp4]);
    execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x06121F:s=540x960:d=4:r=25', '-f', 'lavfi', '-i', 'sine=f=440:d=4:r=48000', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', '-af', 'volume=0.25', '-pix_fmt', 'yuv420p', goodMp4]);

    const fakeTl = { width: 540, height: 960, fps: 25, audio_tracks: [{ track_id: 'vo1' }], scenes: [{ scene_id: 's0', duration_frames: 100 }] };

    // 1. Missing audio rejected
    const rNoAudio = runPostRenderOutputQc({ mp4Path: noAudioMp4, timeline: fakeTl, expectedHasAudio: true, expectedDurationSec: 4.0 });
    assert.equal(rNoAudio.passed, false);
    assert.ok(rNoAudio.failures.some((f) => f.code === 'AUDIO_STREAM_MISSING'));

    // 2. Silent audio rejected
    const rSilent = runPostRenderOutputQc({ mp4Path: silentMp4, timeline: fakeTl, expectedHasAudio: true, expectedDurationSec: 4.0 });
    assert.equal(rSilent.passed, false);
    assert.ok(rSilent.failures.some((f) => f.code === 'AUDIO_SILENT'));

    // 3. Duration mismatch rejected
    const rDur = runPostRenderOutputQc({ mp4Path: goodMp4, timeline: fakeTl, expectedHasAudio: true, expectedDurationSec: 8.5 });
    assert.equal(rDur.passed, false);
    assert.ok(rDur.failures.some((f) => f.code === 'DURATION_MISMATCH'));

    // 4. Layout collision rejected
    const rCol = runPostRenderOutputQc({
      mp4Path: goodMp4,
      timeline: fakeTl,
      expectedHasAudio: true,
      expectedDurationSec: 4.0,
      layoutAudit: { warning_count: 1, warnings: [{ code: 'TEXT_OVERLAP', path: 's0', message: 'overlap' }] },
      strictLayout: true,
    });
    assert.equal(rCol.passed, false);
    assert.ok(rCol.failures.some((f) => f.code === 'LAYOUT_TEXT_OVERLAP'));

    // 5. Valid narrated MP4 passes
    const rGood = assertPostRenderOutputQc({ mp4Path: goodMp4, timeline: fakeTl, expectedHasAudio: true, expectedDurationSec: 4.0, layoutAudit: { warning_count: 0, warnings: [] } });
    assert.equal(rGood.passed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('colab_bridge dryRun preserves bundledAudioFiles in generated board.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_bridge_audio_'));
  try {
    const fakeMp3 = path.join(tmp, 'sample_vo.mp3');
    execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=330:d=1.2:r=48000', '-c:a', 'libmp3lame', fakeMp3]);
    const tl = importLegacyProjectToV5({
      id: 'br01',
      spec: {
        title: 'Bridge Audio Test',
        format: 'portrait',
        scenes: [{ block: 'title', heading: 'Hi', narration: 'Hello world' }],
      },
    }, {
      measuredAudio: [{ asset_src: 'sample_vo.mp3', dur: 1.2, words: [{ t: 0, d: 0.5, w: 'Hello' }, { t: 0.5, d: 0.6, w: 'world' }], voice_id: 'en-US-AndrewNeural' }],
      targetWidth: 540,
      targetHeight: 960,
    });
    await renderV5TimelineOnColab({
      timeline: tl,
      workDir: path.join(tmp, 'work'),
      gpu: 'T4',
      qualityMode: 'preview',
      allowRealGpu: false,
      dryRun: true,
      bundledAudioFiles: { 'sample_vo.mp3': fakeMp3 },
    });
    const board = JSON.parse(fs.readFileSync(path.join(tmp, 'work', 'board.json'), 'utf8'));
    assert.equal(board.bundled_audio_files['sample_vo.mp3'], fakeMp3);
    assert.equal(board.timeline.audio_tracks.length, 1);
    assert.equal(board.timeline.audio_tracks[0].asset_src, 'sample_vo.mp3');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audio_mix two-pass loudnorm matches exact master video duration on real fdpuncpgyrw0 MP3s', () => {
  const boardPath = '/data/spikes/studio/projects/fdpuncpgyrw0/colab_preview_1797776517109/board.json';
  const libDir = '/data/spikes/studio/projects/fdpuncpgyrw0/colab_preview_1797776517109/bundled_audio';
  assert.ok(fs.existsSync(boardPath), 'fdpuncpgyrw0 board.json must exist');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_aud_dur_'));
  try {
    const out = execFileSync('/data/spikes/studio/.venv-gl/bin/python', ['-c', `
import json, subprocess, sys
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
import audio_mix
board = json.load(open(${JSON.stringify(boardPath)}))
tl = board['timeline']
mix_wav = ${JSON.stringify(path.join(tmp, 'mix.wav'))}
qc = audio_mix.mix_audio_tracks(tl['audio_tracks'], 25, 1317, ${JSON.stringify(libDir)}, mix_wav, ${JSON.stringify(path.join(tmp, 'aqc.json'))}, master_audio=tl.get('master_audio'))
dur = float(subprocess.check_output(['/data/video-studio/bin/ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mix_wav], text=True).strip())
print(json.dumps({'dur': dur, 'expected': 1317/25.0, 'mode': qc.get('loudnorm_mode'), 'has_audio': qc.get('has_audio')}))
`], { encoding: 'utf8' }).trim();
    const res = JSON.parse(out);
    assert.equal(res.has_audio, true);
    assert.ok(Math.abs(res.dur - res.expected) <= 0.005, `Expected mix.wav ${res.expected}s ±0.005s, got ${res.dur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render_frames 3-stage frame-count audit keeps B-frames and exact frames across concat + short-audio mux', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5_3stage_'));
  try {
    const shortMp3 = path.join(tmp, 'short_vo.mp3');
    // 127 frames @ 25 fps = 5.08s video; audio is intentionally 0.28s shorter (4.80s)
    execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=4.8:r=48000', '-c:a', 'libmp3lame', shortMp3]);
    const outJson = execFileSync('/data/spikes/studio/.venv-gl/bin/python', ['-c', `
import json, sys, subprocess
sys.path.insert(0, '/data/spikes/studio-v5-staging/renderer_v5')
import render_frames
tl = {
    'schema_version': '5.0.0', 'title': '3-stage frame audit',
    'fps': 25, 'width': 320, 'height': 180, 'aspect_preset': '16:9',
    'background_color': '#091629',
    'audio_tracks': [{'track_id': 'vo1', 'kind': 'voiceover', 'asset_src': 'short_vo.mp3', 'start_frame': 0, 'end_frame': 120, 'volume': 1.0}],
    'scenes': [{'scene_id': 's0', 'duration_frames': 127, 'renderer': '2d', 'background_color': '#091629',
                'layers': [{'layer_id': 't0', 'type': 'text', 'text': 'Exact 127 frames', 'start_frame': 0, 'end_frame': 127, 'color': '#F8FAFC', 'transform': {'x': 20, 'y': 60}, 'text_style': {'font_size': 28}}]}],
}
res = render_frames.run_bundle({
    'timeline': tl, 'output_dir': ${JSON.stringify(path.join(tmp, 'out'))},
    'library_dir': ${JSON.stringify(tmp)},
    'use_gpu_compositor': False, 'require_gpu': False, 'prefer_nvenc': False,
    'segment_frames': 60,
})
pr = json.loads(subprocess.check_output(['/data/video-studio/bin/ffprobe', '-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', res['mp4']], text=True))
vs = next(s for s in pr['streams'] if s['codec_type'] == 'video')
as_ = next(s for s in pr['streams'] if s['codec_type'] == 'audio')
print(json.dumps({'audit': res['qc']['frame_count_audit'], 'v_frames': int(vs['nb_read_frames']), 'v_dur': float(vs['duration']), 'a_dur': float(as_['duration'])}))
`], { encoding: 'utf8' }).trim();
    const res = JSON.parse(outJson);
    assert.equal(res.audit.expected_frames, 127);
    assert.equal(res.audit.per_segment_sum, 127);
    assert.equal(res.audit.post_concat_frames, 127);
    assert.equal(res.audit.post_mux_frames, 127);
    assert.equal(res.audit.segment_count, 3);
    assert.equal(res.v_frames, 127);
    assert.ok(Math.abs(res.v_dur - 5.08) <= 0.01, `v_dur=${res.v_dur}`);
    assert.ok(Math.abs(res.a_dur - 5.08) <= 0.05, `a_dur=${res.a_dur}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
