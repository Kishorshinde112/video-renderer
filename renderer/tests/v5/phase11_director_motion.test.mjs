import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  StoryboardV5,
  validateStoryboard,
  compileStoryboardToTimeline,
} from '../../src/v5/creative_director.js';
import { createV5Store } from '../../src/v5/store.js';
import { TimelineV5 } from '../../src/v5/schema.js';
import { validateTimelineSpec } from '../../src/v5/validator.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_DIR = '/data/spikes/studio-v5-staging/renderer_v5';

test('11A: Storyboard validates, supports multiple creative directions for same script, and compiles to editable TimelineV5', () => {
  const baseBeats = [
    { beat_id: 'b1', label: 'Hook', summary: 'Stop guessing outbound angles', narration_text: 'Generic emails get ignored.' },
    { beat_id: 'b2', label: 'Reveal', summary: 'Show live signal discovery', narration_text: 'Use verified signals instead.' },
  ];
  const makeSb = (dirId, motionLang, paletteBg, grade) => ({
    schema_version: '5.0.0',
    creative_direction_id: dirId,
    brief: {
      title: 'Signal Outreach',
      target_audience: 'B2B founders on mobile',
      goal: 'Show why signal-led openers outperform generic pitches',
      duration_seconds: 6,
      aspect_ratio: '9:16',
      fps: 30,
      tone: 'sharp, modern',
      language: 'en',
      key_messages: ['Generic fails', 'Signals win'],
      script_beats: baseBeats,
    },
    visual_identity: {
      palette: { bg_primary: paletteBg, bg_secondary: '#102840', accent: '#5EF0D2' },
      typography: { heading_font: 'Inter', body_font: 'Inter', script_hint: 'latin', min_mobile_px: 32 },
      motion_language: motionLang,
      grade_preset: grade,
    },
    recurring_objects: [{ object_id: 'signal_chip', name: 'Signal Chip', kind: 'ui_component' }],
    shots: [
      {
        shot_id: 's1', scene_id: 'sc_hook', beat_ref: 'b1', start_frame: 0, duration_frames: 90,
        renderer: '2d', headline_text: 'Generic emails fail.', recurring_object_ids: ['signal_chip'],
        camera_direction: { move: 'zoom', focal_length_mm: 35 },
      },
      {
        shot_id: 's2', scene_id: 'sc_reveal', beat_ref: 'b2', start_frame: 90, duration_frames: 90,
        renderer: '2d', headline_text: 'Signals get replies.', recurring_object_ids: ['signal_chip'],
        transition_in: { type: 'shared_object', duration_frames: 15, shared_object_ids: ['signal_chip'] },
      },
    ],
  });

  const sbA = makeSb('dir_saas_dark', 'crisp_saas', '#071422', 'teal_orange');
  const sbB = makeSb('dir_kinetic_bold', 'kinetic_bold', '#1B0E24', 'neon_vivid');
  const va = validateStoryboard(sbA);
  const vb = validateStoryboard(sbB);
  assert.equal(va.valid, true);
  assert.equal(vb.valid, true);
  assert.equal(va.summary.total_frames, 180);

  const tlA = compileStoryboardToTimeline(sbA);
  const tlB = compileStoryboardToTimeline(sbB);
  assert.notEqual(tlA.seed, tlB.seed);
  assert.notEqual(tlA.background_color, tlB.background_color);
  assert.equal(tlA.creative_direction.creative_direction_id, 'dir_saas_dark');
  assert.equal(tlB.creative_direction.motion_language, 'kinetic_bold');
  assert.equal(validateTimelineSpec({ schema_version: '5.0.0', timeline: tlA }).valid, true);
  assert.equal(validateTimelineSpec({ schema_version: '5.0.0', timeline: tlB }).valid, true);

  // Store persistence + owner isolation
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-sb-'));
  const store = createV5Store({ dataDir: tmp });
  try {
    const saved = store.saveStoryboard({ owner_id: 'owner_a', creative_direction_id: 'dir_saas_dark', title: 'Signal A', spec: StoryboardV5.parse(sbA) });
    assert.ok(saved.storyboard_id.startsWith('sb_'));
    assert.equal(store.getStoryboard(saved.storyboard_id, 'owner_a').title, 'Signal A');
    assert.throws(() => store.getStoryboard(saved.storyboard_id, 'owner_b'), /not found/i);
    assert.equal(store.listStoryboards('owner_a').length, 1);
    assert.equal(store.listStoryboards('owner_b').length, 0);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11B: Schema accepts bounded motion graphics params and rejects unbounded/unsafe inputs', () => {
  const validTl = {
    schema_version: '5.0.0',
    title: 'Phase 11B Motion Test',
    fps: 30,
    width: 640,
    height: 360,
    scenes: [{
      scene_id: 's1',
      duration_frames: 30,
      renderer: '2d',
      layers: [
        {
          layer_id: 'bg', type: 'gradient', start_frame: 0, end_frame: 30, width: 640, height: 360,
          gradient: { kind: 'linear', angle: 90, stops: [{ at: 0, color: '#08121E' }, { at: 1, color: '#1F3B5C' }] },
          keyframes: { gradient_angle: { keyframes: [{ frame: 0, value: 45 }, { frame: 29, value: 210 }] } },
        },
        {
          layer_id: 'ring1', type: 'shape', start_frame: 0, end_frame: 30, width: 180, height: 180,
          transform: { x: 80, y: 80 }, stroke: '#5EF0D2', stroke_width: 8,
          procedural_shape: { kind: 'arc', start_angle_deg: 0, end_angle_deg: 240, thickness: 14 },
          trim_path: { start: 0.0, end: 0.75, offset: 0.1, dash_array: [18, 8] },
          motion_trail: { samples: 4, step_frames: 1, decay: 0.6 },
          distortion: { type: 'ripple', amplitude: 8, frequency: 4, speed: 1.5, center: [0.5, 0.5] },
          keyframes: { arc_end: { keyframes: [{ frame: 0, value: 60 }, { frame: 29, value: 330 }] } },
        },
        {
          layer_id: 'pts', type: 'particles', start_frame: 0, end_frame: 30,
          particles: {
            count: 90, emitter_shape: 'ring', emitter_pos: [320, 180], emitter_size: [140, 140],
            velocity_range: [1.5, 4.5], angle_range_deg: [0, 360], gravity: [0, 0.6], drag: 0.15,
            turbulence: 0.4, attractor: { x: 480, y: 180, strength: 160, radius: 420 },
            lifetime_frames: 45, size_over_life: [1.3, 0.2], color: '#5EF0D2', color_end: '#FF6B57', seed: 11,
          },
        },
      ],
    }],
  };
  assert.ok(TimelineV5.parse(validTl));

  // Unbounded distortion amplitude MUST fail validation
  const badTl = structuredClone(validTl);
  badTl.scenes[0].layers[1].distortion.amplitude = 999;
  assert.equal(TimelineV5.safeParse(badTl).success, false);
});

test('11B: Python renderer executes trim paths, procedural shapes, particle emitter/attractor, motion trails, animated gradients & distortion with deterministic pixel diffs', () => {
  const py = `
import sys, numpy as np
sys.path.insert(0, ${JSON.stringify(RENDER_DIR)})
from PIL import Image, ImageDraw
import phase11_fx as p11
import render_frames as rf

# 1. Trim path slices polyline deterministically
pts = [(0.0, 0.0), (100.0, 0.0), (100.0, 100.0)]
s1 = p11.slice_polyline_trim(pts, 0.0, 0.5, 0.0)
s2 = p11.slice_polyline_trim(pts, 0.25, 0.75, 0.5)
assert len(s1) == 1 and abs(s1[0][-1][0] - 100.0) < 1e-4
assert len(s2) == 2  # wrap-around split

# 2. All 6 procedural shapes draw non-empty pixels
for kind in ("polygon", "star", "ring", "arc", "wave", "grid"):
    im = Image.new("RGBA", (200, 200), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    p11.render_procedural_shape_rgba(d, {"kind": kind, "sides": 5, "thickness": 8}, 20, 20, 160, 160, (94, 240, 210, 180), (255, 255, 255, 255), 4)
    assert np.asarray(im)[:, :, 3].sum() > 0, f"shape {kind} drew empty"

# 3. Particle emitter + attractor is deterministic for same seed and moves across frames
p0 = Image.new("RGBA", (320, 240), (0, 0, 0, 0))
p1 = Image.new("RGBA", (320, 240), (0, 0, 0, 0))
p0b = Image.new("RGBA", (320, 240), (0, 0, 0, 0))
pc = {"count": 120, "emitter_shape": "point", "emitter_pos": [160, 120], "velocity_range": [2, 5], "attractor": {"x": 260, "y": 120, "strength": 120, "radius": 300}, "color": "#5EF0D2", "color_end": "#FF6B57", "seed": 42, "lifetime_frames": 60}
p11.simulate_particles_at_frame(p0, pc, 5, 320, 240, 1.0, rf.hex_to_rgba)
p11.simulate_particles_at_frame(p0b, pc, 5, 320, 240, 1.0, rf.hex_to_rgba)
p11.simulate_particles_at_frame(p1, pc, 20, 320, 240, 1.0, rf.hex_to_rgba)
a0, a0b, a1 = np.asarray(p0), np.asarray(p0b), np.asarray(p1)
assert np.array_equal(a0, a0b), "particle sim must be deterministic"
assert not np.array_equal(a0, a1) and a1[:, :, 3].sum() > 0

# 4. Distortion effects alter pixels visibly
base = Image.new("RGBA", (200, 120), (10, 20, 40, 255))
ImageDraw.Draw(base).rectangle((60, 30, 140, 90), fill=(94, 240, 210, 255))
for dt in ("wave", "ripple", "turbulence", "chromatic"):
    out = p11.apply_distortion_rgba(base, {"type": dt, "amplitude": 10, "frequency": 4, "chroma_px": 5}, 12)
    assert not np.array_equal(np.asarray(base), np.asarray(out)), f"distortion {dt} had no effect"

# 5. Full scene render with animated gradient + motion_trail + follow_path_orient
scene = {
    "scene_id": "sc_11b", "renderer": "2d", "duration_frames": 30,
    "layers": [
        {"layer_id": "g", "type": "gradient", "start_frame": 0, "end_frame": 30, "width": 320, "height": 180,
         "gradient": {"kind": "linear", "angle": 0, "stops": [{"at": 0, "color": "#06121F"}, {"at": 1, "color": "#5EF0D2"}]},
         "keyframes": {"gradient_angle": {"keyframes": [{"frame": 0, "value": 0}, {"frame": 29, "value": 180}]}}},
        {"layer_id": "s", "type": "shape", "shape_kind": "arrow", "start_frame": 0, "end_frame": 30, "width": 40, "height": 20,
         "stroke": "#FF6B57", "stroke_width": 5, "follow_path_orient": True,
         "motion_path": {"points": [[30, 120, 0], [160, 40, 0], [280, 130, 0]], "mode": "catmull_rom", "start_frame": 0, "end_frame": 29},
         "motion_trail": {"samples": 4, "step_frames": 1, "decay": 0.6}},
    ]
}
st_mid = rf.evaluate_scene_layers(scene, 14, 30)["s"]
assert abs(st_mid["rotation_z"]) > 0.01 or st_mid["x"] > 100
_, im0 = rf._render_scene_frame_core(scene, 0, 0, 320, 180, 30, "#06121F", {"small_text_count": 0, "margin_warnings": 0}, "", {})
_, im20 = rf._render_scene_frame_core(scene, 20, 20, 320, 180, 30, "#06121F", {"small_text_count": 0, "margin_warnings": 0}, "", {})
assert not np.array_equal(np.asarray(im0), np.asarray(im20))
print("PHASE11_AB_PY_OK")
`;
  const proc = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 30000 });
  assert.equal(proc.status, 0, `PY_GL failed: ${proc.stderr || proc.stdout}`);
  assert.match(proc.stdout, /PHASE11_AB_PY_OK/);
});
