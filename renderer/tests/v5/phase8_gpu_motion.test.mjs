// Phase 8 GPU Compositing v3 & Motion Graphics Optimization Tests (100% non-billable local):
// - GlyphAtlas: Latin per-char cache + Devanagari (Hindi & Marathi) whole-word shaped cache
// - ModernGLCompositor v3: GPU gradient (0 upload), tight sprite transform (0 re-upload across 10 moves),
//   GPU directional shutter motion blur, GPU drop shadow & outer glow, GPU alpha mask
// - ParallelFrameHasher bit-for-bit match vs sequential hashlib.sha256
// - End-to-end 1080x1920/320x180 GPU compositor v3 render: low upload_mb, 0 PNGs, v4.0.0
// - Dirty-segment reuse (174/180 exact match on start_frame 45 -> 51)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';

test('Phase 8: GlyphAtlas Latin per-char + Hindi/Marathi Devanagari shaped word cache', () => {
  const py = `
import json, sys
import numpy as np
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from glyph_atlas import GlyphAtlas, has_devanagari
from render_frames import get_font

atlas = GlyphAtlas(page_size=1024, max_pages=2)
f_lat = get_font(36, 700, devanagari=False)
f_dev = get_font(36, 700, devanagari=True)

assert has_devanagari("Hello World") is False
assert has_devanagari("नमस्ते प्रौद्योगिकी") is True
assert has_devanagari("मराठी अभियांत्रिकी") is True

img1, ox1, oy1 = atlas.render_text_tight(["Hello World"], f_lat, (255, 255, 255, 255), max_w=600, lh=44, devanagari=False)
s1 = atlas.get_stats()
img2, ox2, oy2 = atlas.render_text_tight(["World Hello"], f_lat, (255, 255, 255, 255), max_w=600, lh=44, devanagari=False)
s2 = atlas.get_stats()
assert s2["hits"] > s1["hits"], f"Expected Latin char cache reuse: {s1} -> {s2}"

hi1, _, _ = atlas.render_text_tight(["नमस्ते प्रौद्योगिकी"], f_dev, (94, 240, 210, 255), max_w=700, lh=48, devanagari=True)
s3 = atlas.get_stats()
hi2, _, _ = atlas.render_text_tight(["नमस्ते प्रौद्योगिकी"], f_dev, (94, 240, 210, 255), max_w=700, lh=48, devanagari=True)
mr1, _, _ = atlas.render_text_tight(["मराठी अभियांत्रिकी"], f_dev, (255, 210, 94, 255), max_w=700, lh=48, devanagari=True)
mr2, _, _ = atlas.render_text_tight(["मराठी अभियांत्रिकी"], f_dev, (255, 210, 94, 255), max_w=700, lh=48, devanagari=True)
s4 = atlas.get_stats()

assert int(np.array(img1)[:, :, 3].max()) > 200
assert int(np.array(hi1)[:, :, 3].max()) > 200
assert int(np.array(mr1)[:, :, 3].max()) > 200
assert s4["devanagari_shaped_entries"] >= 2, f"Expected Devanagari shaped entries: {s4}"
assert s4["hits"] >= s3["hits"] + 4, f"Expected Devanagari repeat hits: {s3} -> {s4}"
assert np.array_equal(np.array(hi1), np.array(hi2)), "Hindi repeat render must be deterministic"
assert np.array_equal(np.array(mr1), np.array(mr2)), "Marathi repeat render must be deterministic"
print(json.dumps(s4))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  const stats = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(stats.hits > 0);
  assert.ok(stats.devanagari_shaped_entries >= 2);
});

test('Phase 8: ModernGLCompositor v3 GPU gradient, tight sprite cache, motion blur, shadow, glow & mask', () => {
  const py = `
import json, sys
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from gpu_compositor import ModernGLCompositor
from render_frames import hex_to_rgba

W, H = 320, 180
sprite = Image.new("RGBA", (96, 48), (0, 0, 0, 0))
ImageDraw.Draw(sprite).rounded_rectangle((4, 4, 91, 43), radius=10, fill=(94, 240, 210, 255))

mask_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
ImageDraw.Draw(mask_img).rectangle((0, 0, W // 2, H), fill=(255, 255, 255, 255))

with ModernGLCompositor(W, H, require_gpu=False, preferred_backend="egl") as comp:
    meta = comp.metadata()
    assert meta["pipeline"] == "ping_pong_fbo_sprite_atlas_v4", meta

    # 1. GPU gradient = ZERO upload bytes (angle=45 -> (0,0) low, (W-1,H-1) high)
    comp.begin_frame((8, 16, 32, 255))
    comp.draw_gradient_gpu("linear", 45.0, [(0.0, (7, 19, 36, 255)), (1.0, (28, 72, 128, 255))], 1.0)
    assert comp.upload_bytes == 0, f"GPU gradient must upload 0 bytes, got {comp.upload_bytes}"
    grad_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
    assert int(grad_rgb[H - 1, W - 1].sum()) > int(grad_rgb[0, 0].sum()), (grad_rgb[0, 0].tolist(), grad_rgb[H - 1, W - 1].tolist())

    # 2. Tight sprite uploaded ONCE, then moved across 10 positions with 0 extra uploads
    comp.begin_frame((8, 16, 32, 255))
    ok = comp.composite_sprite_gpu("pill_a", sprite, 20.0, 60.0)
    assert ok is True
    up1 = comp.upload_bytes
    assert up1 == 96 * 48 * 4, f"Expected tight sprite upload {96*48*4}, got {up1}"
    base_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)

    for i in range(10):
        comp.begin_frame((8, 16, 32, 255))
        comp.composite_sprite_gpu("pill_a", None, 20.0 + i * 18.0, 60.0, rotation_deg=i * 3.0)
        _ = comp.end_frame_rgb_bytes()
    assert comp.upload_bytes == up1, f"Expected 0 extra bytes across 10 transforms: {up1} vs {comp.upload_bytes}"

    # 3. GPU directional shutter motion blur delta
    comp.begin_frame((8, 16, 32, 255))
    comp.composite_sprite_gpu("pill_a", None, 20.0, 60.0, vel_px=(36.0, 0.0), mb_samples=8)
    mb_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
    assert float(np.mean(np.abs(mb_rgb.astype(np.float32) - base_rgb.astype(np.float32)))) > 0.5

    # 4. GPU shadow & glow deltas
    comp.begin_frame((8, 16, 32, 255))
    comp.composite_sprite_gpu(
        "pill_a", None, 20.0, 60.0,
        shadow_spec={"x": 0, "y": 14, "blur": 12, "color": "#000000", "opacity": 0.85},
        glow_spec={"radius": 14, "color": "#5EF0D2", "opacity": 0.75},
        hex_to_rgba_fn=hex_to_rgba,
    )
    sg_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
    sg_diff = np.abs(sg_rgb.astype(np.float32) - base_rgb.astype(np.float32))
    assert float(np.mean(sg_diff)) > 0.25 and float(np.max(sg_diff)) >= 10.0, f"Unexpected shadow+glow delta: mean={sg_diff.mean():.3f} max={sg_diff.max():.1f}"
    assert int(sg_rgb[5, 5].max()) < 40, f"Shadow+glow leaked into bg corner: {sg_rgb[5, 5].tolist()}"

    # 5. GPU alpha mask cuts right half
    mask_tex = comp._get_or_upload_layer_tex("half_mask", mask_img)
    comp.begin_frame((8, 16, 32, 255))
    comp.composite_sprite_gpu("pill_a", None, 130.0, 60.0, mask_tex=mask_tex)
    mk_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
    assert float(mk_rgb[80, 140].mean()) > 100.0, "Left half should be visible"
    assert float(mk_rgb[80, 200].mean()) < 40.0, "Right half should be masked out"

    # 6. Regression: dark gradient + blur=72 orb + shadow + glow MUST stay dark (no whiteout!)
    orb = Image.new("RGBA", (120, 120), (0, 0, 0, 0))
    ImageDraw.Draw(orb).ellipse((10, 10, 110, 110), fill=(94, 240, 210, 42))
    comp.begin_frame((6, 17, 32, 255))
    comp.draw_gradient_gpu("linear", 150.0, [(0.0, (6, 17, 32, 255)), (1.0, (12, 33, 61, 255))], 1.0)
    comp.composite_sprite_gpu("orb_reg", orb, 20.0, 20.0, blur_radius=72.0)
    comp.composite_sprite_gpu(
        "pill_a", None, 100.0, 60.0,
        shadow_spec={"x": 0, "y": 14, "blur": 12, "color": "rgba(0,0,0,0.6)"},
        glow_spec={"radius": 14, "color": "#5EF0D2", "intensity": 0.5},
        hex_to_rgba_fn=hex_to_rgba,
    )
    reg_rgb = np.frombuffer(comp.end_frame_rgb_bytes(), dtype=np.uint8).reshape(H, W, 3)
    assert float(reg_rgb.mean()) < 45.0, f"Background blew out! mean={reg_rgb.mean():.2f}"
    assert int(reg_rgb[5, 5].max()) < 60, f"Corner pixel blew out! {reg_rgb[5, 5].tolist()}"

    stats = comp.get_transfer_stats()
    assert stats["sprite_cache_hits"] >= 12, stats
    assert stats["gpu_gradients_drawn"] == 2, stats
    print(json.dumps({"actual_compositor": meta["actual_compositor"], "transfer": stats}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(res.actual_compositor.includes('v4'));
  assert.ok(res.transfer.sprite_cache_hits >= 12);
});

test('Phase 8: ParallelFrameHasher matches sequential SHA-256 bit-for-bit', () => {
  const py = `
import hashlib, json, sys
import numpy as np
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from render_frames import ParallelFrameHasher

frames = [(np.full((64, 64, 3), i * 4, dtype=np.uint8)).tobytes() for i in range(60)]
seq = [hashlib.sha256(b).hexdigest() for b in frames]
ph = ParallelFrameHasher(max_workers=4)
for b in frames:
    ph.submit(b)
par, empty_count = ph.finalize()
ph.close()
assert seq == par, "ParallelFrameHasher must match sequential SHA-256 identically"
assert empty_count == 60, f"Expected all uniform frames detected empty, got {empty_count}"
print(json.dumps({"count": len(par), "empty_count": empty_count, "first": par[0][:12], "last": par[-1][:12]}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 30_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(res.count, 60);
  assert.equal(res.empty_count, 60);
});

test('Phase 8: end-to-end GPU compositor v3 + v4.0.0 metadata + dirty-segment reuse (174/180 exact match)', () => {
  const py = `
import json, subprocess, tempfile
from pathlib import Path

def run(tl, od, seg_cache):
    od.mkdir(parents=True, exist_ok=True)
    bp = od / "bundle.json"
    bp.write_text(json.dumps({
        "timeline": tl,
        "output_dir": str(od),
        "segment_frames": 60,
        "segment_cache_dir": str(seg_cache),
        "use_gpu_compositor": True,
        "prefer_nvenc": False,
    }))
    p = subprocess.run(["${PY_GL}", "${RENDER_PY}", str(bp)], capture_output=True, text=True, check=True)
    out = json.loads(p.stdout.strip().splitlines()[-1])
    fh = json.loads((od / "frame_hashes.json").read_text())
    return out["qc"], fh["hashes"]

with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    seg_cache = root / "seg_cache"
    tl1 = {
        "width": 320, "height": 180, "fps": 30, "background_color": "#06121F", "segment_frames": 60,
        "scenes": [{
            "scene_id": "s1", "duration_frames": 180, "renderer": "2d", "background_color": "#06121F",
            "layers": [
                {"layer_id": "bg", "type": "gradient", "start_frame": 0, "end_frame": 180,
                 "gradient": {"kind": "linear", "angle": 135, "stops": [{"at": 0, "color": "#071324"}, {"at": 1, "color": "#143A64"}]}},
                {"layer_id": "badge", "type": "text", "start_frame": 45, "end_frame": 180,
                 "transform": {"x": 30, "y": 40}, "width": 260, "text": "Phase 8 नमस्ते",
                 "color": "#F4F8FC", "text_style": {"font_size": 24, "font_weight": 700, "animation_mode": "none"},
                 "shadow": {"x": 0, "y": 8, "blur": 10, "color": "#000000", "opacity": 0.6}},
            ]
        }]
    }
    # Verify kinetic Devanagari text renders cleanly on GPU v3 with low upload bytes
    tl_kin = json.loads(json.dumps(tl1))
    tl_kin["scenes"][0]["layers"][1]["text_style"]["animation_mode"] = "kinetic"
    qc_k, _ = run(tl_kin, root / "r_kin", seg_cache)
    assert qc_k["decode_check_passed"] is True
    assert qc_k["renderer_version"] in ("4.1.0", "4.2.0")
    assert qc_k["glyph_atlas_stats"]["devanagari_shaped_entries"] >= 1, qc_k["glyph_atlas_stats"]
    assert qc_k["gpu_transfer_stats"]["upload_mb"] < 5.0, qc_k["gpu_transfer_stats"]

    qc1, h1 = run(tl1, root / "r1", seg_cache)
    assert qc1["decode_check_passed"] is True
    assert qc1["png_frames_written"] == 0
    assert qc1["renderer_version"] in ("4.1.0", "4.2.0"), qc1["renderer_version"]
    assert qc1["gpu_compositor"] is not None
    assert qc1["glyph_atlas_stats"]["devanagari_shaped_entries"] >= 1, qc1["glyph_atlas_stats"]
    assert qc1["gpu_transfer_stats"]["upload_mb"] < 5.0, qc1["gpu_transfer_stats"]

    tl2 = json.loads(json.dumps(tl1))
    tl2["scenes"][0]["layers"][1]["start_frame"] = 51
    qc2, h2 = run(tl2, root / "r2", seg_cache)
    assert qc2["segment_reuse"]["reused_segments"] == 2
    assert qc2["segment_reuse"]["rendered_segments"] == 1
    changed = [i for i in range(180) if h1[i] != h2[i]]
    assert changed == [45, 46, 47, 48, 49, 50], changed
    print(json.dumps({
        "renderer_version": qc1["renderer_version"],
        "upload_mb": qc1["gpu_transfer_stats"]["upload_mb"],
        "atlas": qc1["glyph_atlas_stats"],
        "changed_count": len(changed),
    }))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 120_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.ok(['4.1.0', '4.2.0'].includes(res.renderer_version), res.renderer_version);
  assert.equal(res.changed_count, 6);
  assert.ok(res.upload_mb < 5.0);
});
