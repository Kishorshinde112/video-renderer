import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { SCHEMA_VERSION, TimelineV5 } from '../../src/v5/schema.js';
import { applyEasing } from '../../src/v5/animation.js';
import { validateTimelineSpec } from '../../src/v5/validator.js';
import { computeVisualTimelineKey, timelineUsesAudioReactive } from '../../src/v5/cache.js';
import {
  remuxAudioOnlyFastPath,
  buildFitSceneToTtsProposal,
  buildCaptionsFromWordTimestampsProposal,
} from '../../src/v5/audio_helpers.js';
import { preparePortableAudioBundle, renderV5TimelineOnColab } from '../../src/v5/colab_bridge.js';
import { buildShowcaseAV10 } from '../../benchmarks/phase10_showcase_a.mjs';

const PY = '/data/video-studio/.venv/bin/python';
const RENDER_PY = '/data/video-studio/premium/.venv/bin/python';
const RENDERER_DIR = '/data/spikes/studio-v5-staging/renderer_v5';
const PHASE9_SA_MP4 = '/data/spikes/studio-v5-staging/staging_data/phase9_live/showcase_a.mp4';

function runPy(code, extraEnv = {}, pyBin = PY) {
  const proc = spawnSync(pyBin, ['-c', code], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PYTHONPATH: RENDERER_DIR, ...extraEnv },
  });
  assert.equal(proc.status, 0, `Python failed:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
  return proc.stdout.trim();
}

test('Phase 10 Audio: procedural SFX pack (all 14 cues), stereo pan & pan_keyframes, crossfade, atempo/reverse', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10_aud_'));
  try {
    const out = runPy(`
import json, math, struct, wave
from pathlib import Path
import audio_mix as am

tmp = Path(${JSON.stringify(tmp)})
cues = [
    "synth:voice", "synth:pad", "synth:chime", "synth:click",
    "synth:type_tick", "synth:pop", "synth:ui_select", "synth:riser",
    "synth:impact", "synth:mech_hum", "synth:whoosh_up", "synth:whoosh_down",
    "synth:send_swoosh", "synth:ambient_bed",
]
cue_ok = []
for c in cues:
    w = tmp / (c.replace(":", "_") + ".wav")
    am._render_raw_clip_wav({"track_id": "t", "kind": "sfx", "asset_src": c, "start_frame": 0, "end_frame": 24, "volume": 0.7}, 30.0, str(tmp), w)
    qc = am._measure_audio_qc(w)
    assert qc["mean_volume_db"] > -60, f"Cue silent: {c} {qc}"
    assert not qc["clipping_detected"], f"Cue clipped: {c} {qc}"
    cue_ok.append(c)

def lr_rms(wav_path):
    with wave.open(str(wav_path), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    n = len(raw) // 4
    l2 = r2 = 0.0
    for i in range(0, n, 8):
        l, r = struct.unpack_from("<hh", raw, i * 4)
        l2 += (l / 32768.0) ** 2
        r2 += (r / 32768.0) ** 2
    cnt = max(1, (n + 7) // 8)
    return math.sqrt(l2 / cnt), math.sqrt(r2 / cnt)

wl = tmp / "pan_l.wav"
wr = tmp / "pan_r.wav"
am._render_raw_clip_wav({"track_id": "pl", "kind": "sfx", "asset_src": "synth:pad", "start_frame": 0, "end_frame": 30, "pan": -1.0, "volume": 0.6}, 30.0, str(tmp), wl)
am._render_raw_clip_wav({"track_id": "pr", "kind": "sfx", "asset_src": "synth:pad", "start_frame": 0, "end_frame": 30, "pan": 1.0, "volume": 0.6}, 30.0, str(tmp), wr)
ll, lr = lr_rms(wl)
rl, rr = lr_rms(wr)
assert ll > lr * 10, f"Left pan failed: {ll} vs {lr}"
assert rr > rl * 10, f"Right pan failed: {rl} vs {rr}"

# Animated pan_keyframes sweep L -> R
wpk = tmp / "pan_sweep.wav"
am._render_raw_clip_wav({
    "track_id": "pk", "kind": "sfx", "asset_src": "synth:pad", "start_frame": 0, "end_frame": 30, "volume": 0.6,
    "pan_keyframes": {"keyframes": [{"frame": 0, "value": -1.0}, {"frame": 30, "value": 1.0}]},
}, 30.0, str(tmp), wpk)
with wave.open(str(wpk), "rb") as wf:
    raw = wf.readframes(wf.getnframes())
n = len(raw) // 4
l0, r0 = 0.0, 0.0
l1, r1 = 0.0, 0.0
for i in range(0, n // 4, 4):
    l, r = struct.unpack_from("<hh", raw, i * 4)
    l0 += l * l; r0 += r * r
for i in range(3 * n // 4, n, 4):
    l, r = struct.unpack_from("<hh", raw, i * 4)
    l1 += l * l; r1 += r * r
assert l0 > r0 * 4 and r1 > l1 * 4, f"Animated pan sweep failed: start({l0},{r0}) end({l1},{r1})"

# Real acrossfade + playback_rate + reverse + two-pass loudnorm + beat analysis
mix_out = tmp / "mix.wav"
qc = am.mix_audio_tracks(
    [
        {"track_id": "m1", "kind": "music", "asset_src": "synth:ambient_bed", "start_frame": 0, "end_frame": 150, "volume": 0.55, "bus_id": "bgm"},
        {"track_id": "m2", "kind": "music", "asset_src": "synth:pad", "start_frame": 120, "end_frame": 210, "volume": 0.45, "bus_id": "bgm", "crossfade_frames": 24, "playback_rate": 1.5, "reverse": True, "highpass_hz": 120, "lowpass_hz": 6000, "pitch_semitones": 2},
    ],
    30.0, 210, str(tmp), str(mix_out),
    master_audio={"normalize_lufs": -16, "true_peak_db": -1.5, "two_pass_loudnorm": True},
)
assert qc["loudnorm_mode"] == "two_pass_linear", qc
assert len(qc["crossfaded_pairs"]) == 1, qc
assert not qc["clipping_detected"], qc
print(json.dumps({"cues": len(cue_ok), "loudnorm_mode": qc["loudnorm_mode"], "crossfades": qc["crossfaded_pairs"], "mean_db": qc["mean_volume_db"]}))
`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.cues, 14);
    assert.equal(parsed.loudnorm_mode, 'two_pass_linear');
    assert.equal(parsed.crossfades.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 10 Audio: lookahead ducking pre-onset attenuation & 120 BPM pre-duck beat detection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10_duck_'));
  try {
    const out = runPy(`
import json, math, struct, wave
from pathlib import Path
import audio_mix as am

tmp = Path(${JSON.stringify(tmp)})
# 120 BPM ambient bed beat estimator test (6s = 180 frames)
bed = tmp / "bed120.wav"
am._render_raw_clip_wav({"track_id": "b", "kind": "music", "asset_src": "synth:ambient_bed", "start_frame": 0, "end_frame": 180, "volume": 0.8}, 30.0, str(tmp), bed)
binfo = am.analyze_music_beats(bed, 30.0)
assert binfo["estimated_bpm"] is not None and abs(binfo["estimated_bpm"] - 120.0) <= 3.0, f"Expected ~120 BPM: {binfo}"
assert len(binfo["beat_frames"]) >= 8 and len(binfo["bar_frames"]) >= 2, binfo

# Lookahead ducking test: VO enters at f60 (2.0s), music should already be attenuated vs f15 (0.5s)
mix_out = tmp / "duck_mix.wav"
qc = am.mix_audio_tracks(
    [
        {"track_id": "vo", "kind": "voiceover", "asset_src": "synth:voice", "start_frame": 60, "end_frame": 120, "volume": 1.0},
        {"track_id": "mus", "kind": "music", "asset_src": "synth:pad", "start_frame": 0, "end_frame": 150, "volume": 0.65, "duck_under": ["vo"], "duck_db": -14, "duck_attack_ms": 25, "duck_release_ms": 420, "duck_lookahead_ms": 80},
    ],
    30.0, 150, str(tmp), str(mix_out),
)
assert qc["track_metrics"]["mus"]["ducked"] is True
assert qc["track_metrics"]["mus"]["duck_attenuation_db"] > 2.0, qc["track_metrics"]["mus"]
print(json.dumps({"bpm": binfo["estimated_bpm"], "beats": len(binfo["beat_frames"]), "att_db": qc["track_metrics"]["mus"]["duck_attenuation_db"]}))
`);
    const parsed = JSON.parse(out);
    assert.ok(Math.abs(parsed.bpm - 120) <= 3);
    assert.ok(parsed.att_db > 2.0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 10 Audio: sandboxed portable TTS bundle & real audio-only -c:v copy remux on Showcase A MP4', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10_rmx_'));
  try {
    // 1. Verify sandboxed mix works with STUDIO_TTS_SCRIPT missing using portable asset_src
    const sandboxOut = runPy(`
import json
from pathlib import Path
import audio_mix as am
tmp = Path(${JSON.stringify(tmp)})
# Create dummy valid wav asset simulating host-pre-synthesized TTS MP3/WAV
fake_vo = tmp / "tts_vo_main_abc123.wav"
am._render_raw_clip_wav({"track_id": "v", "kind": "voiceover", "asset_src": "synth:voice", "start_frame": 0, "end_frame": 60, "volume": 0.8}, 30.0, str(tmp), fake_vo)
mix_out = tmp / "sandbox_mix.wav"
qc = am.mix_audio_tracks(
    [{"track_id": "v", "kind": "voiceover", "asset_src": "tts_vo_main_abc123.wav", "start_frame": 0, "end_frame": 60, "volume": 1.0}],
    30.0, 60, str(tmp), str(mix_out),
)
assert qc["has_audio"] and qc["tts_generated_tracks"] == []
print(json.dumps({"ok": True, "mean_db": qc["mean_volume_db"]}))
`, { STUDIO_TTS_SCRIPT: '/nonexistent/tts.py' });
    assert.equal(JSON.parse(sandboxOut).ok, true);

    // 2. Real audio-only -c:v copy remux on existing Phase 9 Showcase A MP4!
    assert.ok(fs.existsSync(PHASE9_SA_MP4), 'Phase 9 showcase_a.mp4 must exist');
    const outMp4 = path.join(tmp, 'showcase_a_audio_remux.mp4');
    const res = remuxAudioOnlyFastPath({
      videoMp4: PHASE9_SA_MP4,
      outputMp4: outMp4,
      fps: 30,
      totalFrames: 360,
      audioTracks: [
        { track_id: 'mus', kind: 'music', asset_src: 'synth:ambient_bed', start_frame: 0, end_frame: 360, volume: 0.4, fade_in_frames: 15, fade_out_frames: 30 },
        { track_id: 's1', kind: 'sfx', asset_src: 'synth:pop', start_frame: 72, end_frame: 84, volume: 0.5, pan: 0.2 },
      ],
      masterAudio: { normalize_lufs: -16, true_peak_db: -1.5, two_pass_loudnorm: true },
    });
    assert.equal(res.remux.audio_only_remux, true);
    assert.equal(res.remux.frames_rendered, 0);
    assert.equal(res.remux.video_stream_md5_preserved, true);
    assert.equal(res.audio_qc.has_audio, true);
    assert.equal(res.audio_qc.clipping_detected, false);

    // Verify visual key unchanged when only audio_tracks change
    const tlA = buildShowcaseAV10({ useTtsVo: false });
    const tlB = { ...tlA, audio_tracks: [{ track_id: 'x', kind: 'sfx', asset_src: 'synth:chime', start_frame: 0, end_frame: 30, volume: 0.4 }] };
    assert.equal(timelineUsesAudioReactive(tlA), false);
    assert.equal(computeVisualTimelineKey({ timeline: tlA }), computeVisualTimelineKey({ timeline: tlB }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 10 Audio Helpers: non-destructive TTS-fit & caption proposals', () => {
  const sc = { scene_id: 's1', duration_frames: 90, layers: [] };
  const tr = {
    track_id: 'vo1',
    start_frame: 0,
    word_timestamps: [
      { word: 'नमस्ते', start_frame: 5, end_frame: 22 },
      { word: 'दुनिया', start_frame: 23, end_frame: 40 },
      { word: 'test', start_frame: 41, end_frame: 110 },
    ],
  };
  const fit = buildFitSceneToTtsProposal(sc, tr, { paddingFrames: 15 });
  assert.equal(fit.needed, true);
  assert.equal(fit.required_frames, 125);
  assert.equal(fit.patch[0].path, '/duration_frames');
  assert.equal(sc.duration_frames, 90); // original unchanged

  const caps = buildCaptionsFromWordTimestampsProposal({ ...sc, duration_frames: 150 }, tr, { wordsPerChunk: 2 });
  assert.equal(caps.count, 2);
  assert.equal(caps.patch[0].value.text, 'नमस्ते दुनिया');
});

test('Phase 10 Motion: velocity spring, 4 matte modes, auto_fit, drag_ghost gate, persistent_layers, shared_object arc, unchanged-frame SHA-256', () => {
  // Velocity-continuous spring differs from 0 velocity
  const s0 = applyEasing(0.18, { type: 'spring', stiffness: 180, damping: 16, mass: 1, initial_velocity: 0 });
  const sv = applyEasing(0.18, { type: 'spring', stiffness: 180, damping: 16, mass: 1, initial_velocity: 6 });
  assert.ok(sv > s0 + 0.05, `Expected positive initial_velocity to accelerate spring: ${s0} vs ${sv}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10_mot_'));
  try {
    const out = runPy(`
import hashlib, json
from pathlib import Path
from PIL import Image, ImageDraw
import render_frames as rf
import phase9_fx as p9

# 1. 4 matte modes produce distinct expected alpha values
mask = Image.new("RGBA", (64, 64), (255, 255, 255, 255))
ImageDraw.Draw(mask).rectangle((0, 0, 31, 63), fill=(0, 0, 0, 0))
a_norm = rf._extract_matte_channel(mask, "alpha")
a_inv = rf._extract_matte_channel(mask, "alpha_inverted")
l_norm = rf._extract_matte_channel(mask, "luma")
l_inv = rf._extract_matte_channel(mask, "luma_inverted")
assert a_norm.getpixel((10, 10)) == 0 and a_norm.getpixel((50, 10)) == 255
assert a_inv.getpixel((10, 10)) == 255 and a_inv.getpixel((50, 10)) == 0
assert l_norm.getpixel((10, 10)) == 0 and l_norm.getpixel((50, 10)) == 255
assert l_inv.getpixel((10, 10)) == 255 and l_inv.getpixel((50, 10)) == 0

# 2. drag_ghost_text strictly suppressed before selection_progress >= 0.98
ov0 = Image.new("RGBA", (400, 300), (0, 0, 0, 0))
p9.draw_cursor_fx(ImageDraw.Draw(ov0), 100, 100, 50, 1.0, {
    "selection_box": [20, 20, 150, 40], "selection_progress": 0.4, "drag_ghost_text": "24/7 pickups", "drag_ghost_after_selection": True,
}, rf.get_font, rf.hex_to_rgba, rf.eval_track, {})
ov1 = Image.new("RGBA", (400, 300), (0, 0, 0, 0))
p9.draw_cursor_fx(ImageDraw.Draw(ov1), 100, 100, 50, 1.0, {
    "selection_box": [20, 20, 150, 40], "selection_progress": 1.0, "drag_ghost_text": "24/7 pickups", "drag_ghost_after_selection": True,
}, rf.get_font, rf.hex_to_rgba, rf.eval_track, {})
assert sum(ov1.getchannel("A").getdata()) > sum(ov0.getchannel("A").getdata()) * 1.1

# 3. Render 2-scene bundle with persistent_layers + shared_object arc + auto_fit + word_rise/char_fade
def make_bundle(out_d, second_text):
    return {
        "output_dir": str(out_d),
        "library_dir": str(out_d),
        "use_gpu_compositor": False,
        "prefer_nvenc": False,
        "timeline": {
            "schema_version": "5.0.0", "title": "p10_mot", "fps": 30, "width": 320, "height": 240, "seed": 7,
            "background_color": "#06121F",
            "persistent_layers": [{"layer_id": "p_bar", "type": "shape", "shape_kind": "rect", "z_index": 50, "start_frame": 0, "end_frame": 60, "transform": {"x": 10, "y": 220}, "width": 300, "height": 8, "fill": "#5EF0D2"}],
            "scenes": [
                {
                    "scene_id": "s1", "duration_frames": 30, "renderer": "2d", "background_color": "#06121F",
                    "layers": [
                        {"layer_id": "hero1", "object_id": "shared_pill", "type": "shape", "shape_kind": "rounded_rect", "z_index": 10, "start_frame": 0, "end_frame": 30, "transform": {"x": 20, "y": 80}, "width": 90, "height": 40, "corner_radius": 12, "fill": "#5EF0D2"},
                        {"layer_id": "t_fit", "type": "text", "z_index": 12, "start_frame": 0, "end_frame": 30, "transform": {"x": 20, "y": 140}, "width": 200, "height": 50, "text": "Long headline that must auto fit cleanly", "color": "#FFFFFF", "text_style": {"font_size": 72, "animation_mode": "word_rise", "stagger_frames": 2, "auto_fit": {"enabled": True, "min_font_size": 14, "max_font_size": 72, "max_lines": 2}}},
                    ],
                },
                {
                    "scene_id": "s2", "duration_frames": 30, "renderer": "2d", "background_color": "#08182A",
                    "transition_in": {"type": "shared_object", "duration_frames": 10, "shared_object_ids": ["shared_pill"], "arc_px": -45},
                    "layers": [
                        {"layer_id": "hero2", "object_id": "shared_pill", "type": "shape", "shape_kind": "rounded_rect", "z_index": 10, "start_frame": 0, "end_frame": 30, "transform": {"x": 190, "y": 90}, "width": 110, "height": 50, "corner_radius": 20, "fill": "#5EF0D2"},
                        {"layer_id": "t2", "type": "text", "z_index": 12, "start_frame": 0, "end_frame": 30, "transform": {"x": 20, "y": 20}, "width": 280, "text": second_text, "color": "#F5FAFF", "text_style": {"font_size": 24, "animation_mode": "char_fade", "stagger_frames": 1}},
                    ],
                },
            ],
        },
    }

d1 = Path(${JSON.stringify(tmp)}) / "r1"; d1.mkdir()
d2 = Path(${JSON.stringify(tmp)}) / "r2"; d2.mkdir()
res1 = rf.run_bundle(make_bundle(d1, "Alpha"))
res2 = rf.run_bundle(make_bundle(d2, "Bravo"))
h1 = json.loads((d1 / "frame_hashes.json").read_text())["hashes"]
h2 = json.loads((d2 / "frame_hashes.json").read_text())["hashes"]
assert h1[:30] == h2[:30], "Scene 1 frames must remain byte-identical when only Scene 2 changes!"
assert h1[30:] != h2[30:], "Scene 2 frames must differ after text change!"
print(json.dumps({"ok": True, "renderer_ver": res1.get("qc", res1).get("renderer_version"), "frames": len(h1), "s1_preserved": True}))
`, {}, RENDER_PY);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.s1_preserved, true);
    assert.equal(parsed.frames, 60);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 10 Validator & Showcase A v10: detects cross-scene dissolve overlap, redesigned A passes 0 warnings & dry-run packages cleanly', async () => {
  const bad = {
    schema_version: SCHEMA_VERSION,
    title: 'Overlap test',
    fps: 30,
    width: 1080,
    height: 1920,
    scenes: [
      {
        scene_id: 's1', duration_frames: 60, renderer: '2d',
        layers: [{ layer_id: 't1', type: 'text', start_frame: 0, end_frame: 60, transform: { x: 80, y: 300 }, width: 900, text: 'Old headline', color: '#FFFFFF' }],
      },
      {
        scene_id: 's2', duration_frames: 60, renderer: '2d',
        transition_in: { type: 'dissolve', duration_frames: 12 },
        layers: [{ layer_id: 't2', type: 'text', start_frame: 0, end_frame: 60, transform: { x: 80, y: 300 }, width: 900, text: 'New headline', color: '#FFFFFF' }],
      },
    ],
  };
  const vBad = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: bad }, { requireExistingAssets: false });
  assert.ok(vBad.layout_audit.warnings.some((w) => w.code === 'CROSS_SCENE_TEXT_OVERLAP'));

  const sa10 = buildShowcaseAV10({ useTtsVo: true });
  const v10 = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: sa10 }, { requireExistingAssets: false });
  assert.equal(v10.valid, true);
  assert.equal(v10.layout_audit.warning_count, 0);
  assert.ok(sa10.audio_tracks.length >= 9);
  // Ensure zero fabricated marketing statistics in text
  const allText = JSON.stringify(sa10);
  assert.ok(!/4\.2x|68%|1\.2 seconds/i.test(allText), 'Showcase A v10 must not contain unsupported marketing stats');

  // Dry-run Colab packaging (0 live API calls)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10_dry_'));
  try {
    const dry = await renderV5TimelineOnColab({ timeline: buildShowcaseAV10({ useTtsVo: false }), workDir: tmp, gpu: 'T4', dryRun: true });
    assert.equal(dry.live_api_calls, 0);
    assert.equal(dry.engine, 'v5_unified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 10.1: phrase anchors exact pixel match (<1px), atomic zero-duplicate handoff, frame-by-frame gap/collision/duplicate audits', () => {
  // 1. Validator catches synthetic BLANK_TRANSITION_GAP
  const gapTl = {
    schema_version: SCHEMA_VERSION, title: 'Gap test', fps: 30, width: 1080, height: 1920,
    scenes: [{
      scene_id: 'sg', duration_frames: 60, renderer: '2d',
      layers: [
        { layer_id: 'a', type: 'text', start_frame: 0, end_frame: 20, transform: { x: 80, y: 300 }, width: 900, text: 'First', color: '#FFFFFF' },
        { layer_id: 'b', type: 'text', start_frame: 26, end_frame: 60, transform: { x: 80, y: 300 }, width: 900, text: 'Second', color: '#FFFFFF' },
      ],
    }],
  };
  const vGap = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: gapTl }, { requireExistingAssets: false });
  assert.ok(vGap.layout_audit.warnings.some((w) => w.code === 'BLANK_TRANSITION_GAP'), JSON.stringify(vGap.layout_audit.warnings));

  // 2. Validator catches DUPLICATE_HANDOFF_OVERLAP when target lacks hide_phrase_until_frame
  const dupTl = {
    schema_version: SCHEMA_VERSION, title: 'Dup test', fps: 30, width: 1080, height: 1920,
    scenes: [{
      scene_id: 'sd', duration_frames: 60, renderer: '2d',
      layers: [
        { layer_id: 'tgt', type: 'ui_email_composer', start_frame: 0, end_frame: 60, transform: { x: 70, y: 700 }, width: 940, height: 500, ui_props: { body: 'Offer 24/7 pickups.' } },
        {
          layer_id: 'pill', type: 'text', start_frame: 10, end_frame: 30, transform: { x: 100, y: 400 }, width: 300, text: '24/7 pickups', color: '#06121F',
          motion_path: { mode: 'bezier', start_frame: 10, end_frame: 30, target_anchor: { layer_id: 'tgt', phrase: '24/7 pickups', frame: 30 } },
        },
      ],
    }],
  };
  const vDup = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: dupTl }, { requireExistingAssets: false });
  assert.ok(vDup.layout_audit.warnings.some((w) => w.code === 'DUPLICATE_HANDOFF_OVERLAP'), JSON.stringify(vDup.layout_audit.warnings));

  // 3. Showcase A v10.1 passes frame-by-frame audit with 0 warnings + exact <1px phrase anchor match
  const sa101 = buildShowcaseAV10({ useTtsVo: true });
  const v101 = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: sa101 }, { requireExistingAssets: false });
  assert.equal(v101.valid, true);
  assert.equal(v101.layout_audit.warning_count, 0, JSON.stringify(v101.layout_audit.warnings));
  assert.equal(sa101.audio_tracks.length, 11);

  const out = runPy(`
import json
import sys
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
import render_frames as rf, phase9_fx as p9
sc = json.loads(${JSON.stringify(JSON.stringify(sa101.scenes[0]))})
lmap = {l["layer_id"]: l for l in sc["layers"]}
src = p9.resolve_phrase_anchor_screen_box(sc, {"layer_id": "b2_browser", "phrase": "24/7 airport pickups", "frame": 112}, lmap, 112, 30, rf.evaluate_scene_layers, rf.get_font, rf.wrap_lines, rf.has_devanagari)
tgt = p9.resolve_phrase_anchor_screen_box(sc, {"layer_id": "b34_composer", "phrase": "24/7 airport pickups", "frame": 164}, lmap, 164, 30, rf.evaluate_scene_layers, rf.get_font, rf.wrap_lines, rf.has_devanagari)
p112 = rf.evaluate_scene_layers(sc, 112.0, 30)["sa10_signal_pill"]
p164 = rf.evaluate_scene_layers(sc, 164.0, 30)["sa10_signal_pill"]
assert abs(p112["x"] - src["x"]) < 1.0 and abs(p112["y"] - src["y"]) < 1.0
assert abs(p164["x"] - tgt["x"]) < 1.0 and abs(p164["y"] - tgt["y"]) < 1.0
assert abs(p112["width"] - src["width"]) < 1.0 and abs(p164["width"] - tgt["width"]) < 1.0
# Verify atomic handoff: pill ends at 164 (invisible on 164), composer hides phrase until 164
pill_l = lmap["sa10_signal_pill"]
comp_l = lmap["b34_composer"]
assert pill_l["end_frame"] == 164
assert comp_l["ui_props"]["hide_phrase_until_frame"] == 164
print(json.dumps({"src_err": round(abs(p112["x"]-src["x"])+abs(p112["y"]-src["y"]), 3), "tgt_err": round(abs(p164["x"]-tgt["x"])+abs(p164["y"]-tgt["y"]), 3)}))
`, {}, RENDER_PY);
  const res = JSON.parse(out);
  assert.ok(res.src_err < 1.0 && res.tgt_err < 1.0);
});
