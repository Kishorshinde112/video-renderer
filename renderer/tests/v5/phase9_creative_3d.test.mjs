// Phase 9 Comprehensive Regression Suite (100% non-billable local verification):
// - GPU v4: 3D perspective tilt warp, specular glass sheen, dark bg preservation
// - Film post stack: ACES tonemap, analytical LUT presets, .cube 3D LUT parser, Lift/Gamma/Gain, halation, CA, deterministic grain
// - Inline rich-text spans (Latin + Hindi + Marathi Devanagari) with HarfBuzz shaping
// - Cursor choreography (click ripple, selection sweep, drag ghost) & auto-layout stack reflow
// - Vector/map route dash offset, arrowhead, vessel marker & archival paper multiply
// - Multi-band FFT audio reactivity (bass/mid/high/beat_pulse) & beat onset detection
// - Layout & WCAG 2.1 contrast validator (overflow, overlap, safe margin, clipping, low contrast)
// - Isolated engine3d_v5: explode_factor, gear_ratio, crank_slider kinematics & 3D->2D socket lock + occlusion
// - Showcase A, B, C full validation & clean layout_audit
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { validateTimelineSpec } from '../../src/v5/validator.js';
import { SCHEMA_VERSION } from '../../src/v5/schema.js';
import { buildShowcaseA, buildShowcaseB, buildShowcaseC } from '../../benchmarks/phase9_showcases.mjs';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';

test('Phase 9: GPU v4 3D-tilt homography, specular sheen & film post stack (ACES/LUT/halation/CA/grain)', () => {
  const py = `
import json, sys, tempfile
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from gpu_compositor import ModernGLCompositor, load_cube_lut
from render_frames import hex_to_rgba

W, H = 320, 180
card = Image.new("RGBA", (180, 110), (0, 0, 0, 0))
ImageDraw.Draw(card).rounded_rectangle((4, 4, 175, 105), radius=14, fill=(24, 58, 104, 255), outline=(94, 240, 210, 255), width=3)

# Write a minimal valid 2x2x2 .cube LUT that swaps warmth slightly
with tempfile.TemporaryDirectory() as td:
    cp = Path(td) / "warm.cube"
    lines = ["TITLE TestWarm", "LUT_3D_SIZE 2"]
    for b in (0.0, 1.0):
        for g in (0.0, 1.0):
            for r in (0.0, 1.0):
                lines.append(f"{min(1.0, r*1.0+0.15):.3f} {g:.3f} {b*0.85:.3f}")
    cp.write_text("\\n".join(lines))
    parsed = load_cube_lut(cp)
    assert parsed is not None and parsed[0] == 2

    with ModernGLCompositor(W, H, require_gpu=False, preferred_backend="egl") as comp:
        meta = comp.metadata()
        assert meta["pipeline"] == "ping_pong_fbo_sprite_atlas_v4", meta

        # Flat baseline
        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", card, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0)
        flat = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)

        # 3D perspective tilt warp
        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", None, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0, rotation_x_deg=14.0, rotation_y_deg=-22.0, perspective_px=900.0)
        tilted = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
        assert float(np.mean(np.abs(tilted.astype(np.float32) - flat.astype(np.float32)))) > 2.0
        assert int(tilted[5, 5].max()) < 45, "Background must remain dark after 3D tilt"

        # Specular glass sheen sweep
        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", None, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0, sheen_spec={"enabled": True, "position": 0.5, "width": 0.16, "intensity": 0.8, "angle_deg": 24, "color": "#FFFFFF"}, hex_to_rgba_fn=hex_to_rgba)
        sheen = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
        assert float(np.mean(sheen.astype(np.float32) - flat.astype(np.float32))) > 1.0

        # Film post stack (LUT preset + ACES + halation + CA + deterministic grain)
        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", None, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0)
        comp.apply_film_post_gpu({"enabled": True, "lut_preset": "kodak_2383", "lut_strength": 0.8, "aces_tonemap": True, "halation": 0.25, "chromatic_aberration": 2.0, "film_grain": 0.04, "vignette": 0.3}, grain_seed=19.0)
        g1 = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)

        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", None, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0)
        comp.apply_film_post_gpu({"enabled": True, "lut_preset": "kodak_2383", "lut_strength": 0.8, "aces_tonemap": True, "halation": 0.25, "chromatic_aberration": 2.0, "film_grain": 0.04, "vignette": 0.3}, grain_seed=19.0)
        g2 = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
        assert np.array_equal(g1, g2), "Film grain must be deterministic for identical seed"
        assert float(np.mean(np.abs(g1.astype(np.float32) - flat.astype(np.float32)))) > 2.0

        # Custom .cube 3D LUT pass
        comp.begin_frame((6, 17, 32, 255))
        comp.composite_sprite_gpu("c0", None, 70.0, 35.0, pivot_x=90.0, pivot_y=55.0)
        comp.apply_film_post_gpu({"enabled": True, "lut_preset": "custom_cube", "lut_strength": 1.0}, cube_lut_path=str(cp))
        l3 = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
        assert float(l3[:, :, 0].mean()) > float(flat[:, :, 0].mean()) + 5.0

        stats = comp.get_transfer_stats()
        assert stats["gpu_tilts_drawn"] >= 1 and stats["gpu_film_posts_drawn"] >= 3, stats
        print(json.dumps({"actual_compositor": meta["actual_compositor"], "tilts": stats["gpu_tilts_drawn"], "posts": stats["gpu_film_posts_drawn"]}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(res.actual_compositor.includes('v4'));
});

test('Phase 9: inline rich spans (EN/HI/MR), cursor FX, route/vessel, paper texture, auto-layout & 3D socket', () => {
  const py = `
import json, sys
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
import render_frames as rf
from phase9_fx import (
    apply_layout_stacks, apply_paper_texture_rgba, build_leader_overlay,
    draw_cursor_fx, draw_route_polyline, render_rich_spans_rgba, resolve_anchor_3d,
)

# 1. Rich spans EN + Hindi + Marathi with animated highlight pill
spans = [
    {"text": "हिंद महासागर ", "color": "#F4F8FC"},
    {"text": "व्यापारिक मार्ग", "color": "#06121F", "highlight_color": "#5EF0D2", "highlight_padding": 10, "highlight_progress": 1.0},
    {"text": " · मराठी अभियांत्रिकी", "color": "#F5B24E", "underline_color": "#5EF0D2", "underline_progress": 1.0},
]
im_sp, ox, oy = render_rich_spans_rgba(
    spans, 960, 240, 20, 20, (244, 248, 252, 255),
    {"font_size": 38, "font_weight": 700, "language": "hi", "align": "left"},
    rf.get_font, rf.has_devanagari, rf.hex_to_rgba, 1.0, 30, {}, rf.eval_track, max_w=900, tight=True,
)
assert im_sp is not None and int(np.array(im_sp)[:, :, 3].max()) > 200

# 2. Cursor FX (ripple + selection box + drag ghost)
cv = Image.new("RGBA", (400, 260), (0, 0, 0, 0))
draw_cursor_fx(
    ImageDraw.Draw(cv), 120, 100, 35, 1.0,
    {"click_frames": [30], "ripple_radius": 60, "selection_box": [40, 60, 220, 40], "selection_progress": 0.8, "drag_ghost_text": "24/7 pickups"},
    rf.get_font, rf.hex_to_rgba, rf.eval_track, {},
)
assert int(np.array(cv)[:, :, 3].sum()) > 5000

# 3. Route polyline + dashes + arrowhead + vessel marker + glow
rv = Image.new("RGBA", (400, 260), (0, 0, 0, 0))
draw_route_polyline(
    rv, [(20, 220), (140, 120), (260, 160), (370, 40)],
    (245, 178, 78, 255), 5,
    {"dash_length": 18, "dash_gap": 10, "dash_offset": 12, "arrow_head": True, "marker_progress": 0.55, "marker_kind": "vessel", "glow_width": 14},
    1.0, rf.hex_to_rgba, 20, {}, rf.eval_track,
)
assert int(np.array(rv)[:, :, 3].sum()) > 10000

# 4. Archival paper texture multiply delta
flat = Image.new("RGBA", (160, 120), (180, 190, 200, 255))
pap = apply_paper_texture_rgba(flat, 0.35, (232, 222, 200))
assert float(np.mean(np.abs(np.array(pap, dtype=np.float32) - np.array(flat, dtype=np.float32)))) > 2.0

# 5. Auto-layout stack reflow
sc = {"layers": [{"layer_id": "grp", "layout_stack": {"direction": "vertical", "gap": 20, "padding": 10, "auto_height": True, "child_ids": ["a", "b"]}}]}
st = {"grp": {"x": 50, "y": 100, "width": 400, "height": 50, "scale_x": 1, "scale_y": 1},
      "a": {"x": 0, "y": 0, "width": 300, "height": 80, "scale_x": 1, "scale_y": 1},
      "b": {"x": 0, "y": 0, "width": 300, "height": 60, "scale_x": 1, "scale_y": 1}}
apply_layout_stacks(sc, st)
assert st["a"]["y"] == 110 and st["b"]["y"] == 210 and st["grp"]["height"] == 180

# 6. 3D->2D socket lock, leader line & occlusion hiding
track = {"anchors": {"hub": [[320.0, 200.0, 1], [340.0, 210.0, 0]]}}
st_vis = {"x": 0.0, "y": 0.0, "width": 200.0, "height": 60.0}
vis0, sxy0 = resolve_anchor_3d({"anchor_3d": {"anchor_name": "hub", "offset_x": 80, "offset_y": -40, "hide_when_occluded": True}}, st_vis, track, 0)
assert vis0 is True and sxy0 == (320.0, 200.0) and st_vis["x"] == 400.0 and st_vis["y"] == 160.0
vis1, _ = resolve_anchor_3d({"anchor_3d": {"anchor_name": "hub", "hide_when_occluded": True}}, dict(st_vis), track, 1)
assert vis1 is False
lov = build_leader_overlay(640, 360, 320, 200, 400, 160, 200, 60, (94, 240, 210, 255), 2)
assert int(np.array(lov)[:, :, 3].sum()) > 500
print("OK")
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  assert.ok(out.includes('OK'));
});

test('Phase 9: multi-band FFT audio reactivity & beat onset detection', () => {
  const py = `
import json, sys, tempfile, wave
from pathlib import Path
import numpy as np
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from phase9_fx import compute_audio_multiband_envelopes

sr, fps, dur = 48000, 30, 3.0
t = np.linspace(0, dur, int(sr * dur), endpoint=False)
# Bass pulses every 0.5s + continuous high tone in second half
sig = np.zeros_like(t)
for bt in (0.2, 0.7, 1.2, 1.7, 2.2, 2.7):
    m = (t >= bt) & (t < bt + 0.12)
    sig[m] += 0.85 * np.sin(2 * np.pi * 80.0 * (t[m] - bt)) * np.exp(-(t[m] - bt) * 18.0)
sig[t >= 1.5] += 0.25 * np.sin(2 * np.pi * 6500.0 * t[t >= 1.5])
pcm = (np.clip(sig, -1, 1) * 32767).astype(np.int16)

with tempfile.TemporaryDirectory() as td:
    wp = Path(td) / "test.wav"
    with wave.open(str(wp), "wb") as wf:
        wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr); wf.writeframes(pcm.tobytes())
    env = compute_audio_multiband_envelopes(wp, fps, int(dur * fps))
    assert len(env["bass"]) == 90 and len(env["high"]) == 90
    assert max(env["high"][50:]) > max(env["high"][:40]) * 3.0, "High band must track 6.5kHz tone"
    assert len(env["beat_frames"]) >= 4, f"Expected >=4 detected beats, got {env['beat_frames']}"
    assert max(env["beat_pulse"]) > 0.8
    print(json.dumps({"beats": env["beat_frames"]}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 30_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(res.beats.length >= 4);
});

test('Phase 9: WCAG 2.1 contrast, overlap, overflow, safe-margin & clipping validator', () => {
  const badTl = {
    schema_version: SCHEMA_VERSION,
    title: 'Bad Layout QA',
    width: 1080,
    height: 1920,
    fps: 30,
    background_color: '#102030',
    scenes: [{
      scene_id: 's1',
      duration_frames: 60,
      renderer: '2d',
      layers: [
        { layer_id: 'clip_txt', type: 'text', start_frame: 0, end_frame: 60, transform: { x: -40, y: 10 }, width: 400, height: 30, text: 'Overflowing clipped text across multiple lines that certainly exceeds 30px height', color: '#1A2B3C', text_style: { font_size: 28 } },
        { layer_id: 'ov_a', type: 'text', start_frame: 0, end_frame: 60, transform: { x: 200, y: 500 }, width: 400, height: 80, text: 'First overlapping label', color: '#F4F8FC', text_style: { font_size: 32 } },
        { layer_id: 'ov_b', type: 'text', start_frame: 10, end_frame: 60, transform: { x: 210, y: 505 }, width: 400, height: 80, text: 'Second overlapping label', color: '#F4F8FC', text_style: { font_size: 32 } },
      ],
    }],
  };
  const res = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: badTl }, { requireExistingAssets: false });
  const codes = new Set((res.layout_audit?.warnings || []).map((w) => w.code));
  assert.ok(codes.has('LAYOUT_CLIPPING'), `Missing LAYOUT_CLIPPING: ${[...codes]}`);
  assert.ok(codes.has('SAFE_MARGIN'), `Missing SAFE_MARGIN: ${[...codes]}`);
  assert.ok(codes.has('TEXT_OVERFLOW'), `Missing TEXT_OVERFLOW: ${[...codes]}`);
  assert.ok(codes.has('LOW_CONTRAST'), `Missing LOW_CONTRAST: ${[...codes]}`);
  assert.ok(codes.has('TEXT_OVERLAP'), `Missing TEXT_OVERLAP: ${[...codes]}`);
});

test('Phase 9: engine3d_v5 gear_ratio, crank_slider, explode_factor & live 3D->2D track.json', () => {
  const py = `
import json, subprocess, tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    spec = {
        "width": 320, "height": 180, "fps": 12, "duration": 0.5,
        "quality": {"msaa": 1, "shadow": 512, "crf": 24, "preset": "ultrafast"},
        "objects": [
            {"id": "g1", "shape": "gear", "params": {"teeth": 20, "module": 0.08, "width": 0.16, "bore": 0.1},
             "position": [-0.85, 0.0, 0.0], "material": "brushed_steel",
             "spin": {"axis": [0, 0, 1], "rpm": 60}},
            {"id": "g2", "shape": "gear", "params": {"teeth": 10, "module": 0.08, "width": 0.16, "bore": 0.08},
             "position": [0.42, 0.0, 0.0], "material": "copper",
             "exploded_offset": [0.0, 0.8, 0.0], "explode_factor": 0.5,
             "mechanical_constraint": {"type": "gear_ratio", "driver_id": "g1", "driver_teeth": 20, "driven_teeth": 10, "axis": [0, 0, 1]}},
            {"id": "piston", "shape": "cylinder", "params": {"radius": 0.18, "height": 0.35},
             "position": [1.5, 0.0, 0.0], "material": "brushed_steel",
             "mechanical_constraint": {"type": "crank_slider", "driver_id": "g1", "crank_radius": 0.25, "rod_length": 0.8, "role": "piston", "slide_axis": [1, 0, 0]}},
        ],
        "anchors": {"gear2_hub": {"object": "g2", "point": [0, 0, 0]}, "piston_tip": {"object": "piston", "point": [0, 0, 0]}},
        "camera": [{"t": 0, "pos": [0.2, 1.0, 4.2], "target": [0.2, 0.1, 0], "fov": 42}],
    }
    sp = root / "scene.json"; sp.write_text(json.dumps(spec))
    mp4 = root / "out.mp4"; trk = root / "track.json"
    subprocess.run(["${PY_GL}", "/data/spikes/studio-v5-staging/renderer_v5/engine3d_v5/scene.py", str(sp), str(mp4), str(trk)], check=True, capture_output=True)
    assert mp4.is_file() and mp4.stat().st_size > 1000
    td_j = json.loads(trk.read_text())
    assert len(td_j["anchors"]["gear2_hub"]) == 6
    assert len(td_j["anchors"]["piston_tip"]) == 6
    px0 = td_j["anchors"]["piston_tip"][0][0]
    px3 = td_j["anchors"]["piston_tip"][3][0]
    assert abs(px3 - px0) > 2.0, f"Piston must move via crank_slider constraint: {px0} -> {px3}"
    print(json.dumps({"mp4_bytes": mp4.stat().st_size, "piston_x0": px0, "piston_x3": px3}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 120_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(res.mp4_bytes > 1000);
});

test('Phase 9: Showcases A, B, C pass full schema validation & clean layout_audit', () => {
  for (const [name, tl] of [['A', buildShowcaseA()], ['B', buildShowcaseB()], ['C', buildShowcaseC()]]) {
    const val = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: tl }, { requireExistingAssets: false });
    assert.equal(val.valid, true, `Showcase ${name} invalid: ${JSON.stringify(val.issues)}`);
    assert.equal(val.layout_audit.passed, true, `Showcase ${name} layout warnings: ${JSON.stringify(val.layout_audit.warnings)}`);
  }
});

test('Phase 9: perspective-aware 3D projection matches gpu_compositor tilted sprite within <1.5px', () => {
  const py = `
import json, sys
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from gpu_compositor import ModernGLCompositor
from phase9_fx import project_point_through_layer_3d

W, H = 640, 480
sw, sh = 300, 200
dx, dy = 170.0, 140.0
rx, ry, rz, persp = 12.0, -18.0, 4.0, 1100.0
sprite = Image.new("RGBA", (sw, sh), (10, 20, 35, 255))
# Paint a bright magenta marker at local (90, 75)
ImageDraw.Draw(sprite).ellipse((84, 69, 96, 81), fill=(255, 0, 255, 255))

with ModernGLCompositor(W, H, require_gpu=False, preferred_backend="egl") as comp:
    comp.begin_frame((0, 0, 0, 255))
    comp.composite_sprite_gpu("m", sprite, dx, dy, 1.0, 1.0, sw * 0.5, sh * 0.5, rz, 1.0, "normal", rotation_x_deg=rx, rotation_y_deg=ry, perspective_px=persp)
    rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)

mask = (rgb[:, :, 0] > 180) & (rgb[:, :, 2] > 180) & (rgb[:, :, 1] < 80)
ys, xs = np.where(mask)
assert len(xs) > 10, "Magenta marker not found in rendered tilted sprite"
act_x, act_y = float(xs.mean()), float(ys.mean())
px, py_ = project_point_through_layer_3d(90.0, 75.0, dx, dy, sw, sh, 1.0, 1.0, rx, ry, rz, persp)
err = float(np.hypot(px - act_x, py_ - act_y))
print(json.dumps({"actual": [round(act_x, 2), round(act_y, 2)], "projected": [round(px, 2), round(py_, 2)], "err_px": round(err, 3)}))
assert err < 1.5, f"Projection error too large: {err:.3f}px"
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(res.err_px < 1.5);
});
