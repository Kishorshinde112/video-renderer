// Phase 7 Performance & Architecture Verification Suite (100% non-billable local tests):
// - Zero per-frame PNG disk operations + direct FFmpeg rawvideo stdin pipe
// - Static layer LRU caching (>80% hit rate)
// - Actual dirty-segment rendering & unchanged segment reuse (180 frames, 3 segments)
// - ModernGLCompositor v2 ping-pong FBO + GPU blur + GPU frosted glass + single RGB24 readback
// - Upgraded NVENC diagnostic probe (256x256 + 1920x1080 + libnvidia-encode + device nodes)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = '/data/spikes/studio-v5-staging/renderer_v5/render_frames.py';

test('Phase 7: zero PNG disk I/O, static layer caching, dirty-segment reuse (174/180 exact match), and profiler', () => {
  const py = `
import json, subprocess, tempfile, time
from pathlib import Path

def run(tl, od, seg_cache):
    od.mkdir(parents=True, exist_ok=True)
    bp = od / "bundle.json"
    bp.write_text(json.dumps({
        "timeline": tl,
        "output_dir": str(od),
        "segment_frames": 60,
        "segment_cache_dir": str(seg_cache),
        "use_gpu_compositor": False,
        "prefer_nvenc": False,
    }))
    t0 = time.monotonic()
    p = subprocess.run(["${PY_GL}", "${RENDER_PY}", str(bp)], capture_output=True, text=True, check=True)
    wall = time.monotonic() - t0
    out = json.loads(p.stdout.strip().splitlines()[-1])
    fh = json.loads((od / "frame_hashes.json").read_text())
    return out["qc"], fh["hashes"], wall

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
                 "transform": {"x": 30, "y": 40}, "width": 260, "text": "Phase 7 Fast",
                 "color": "#F4F8FC", "fill": "#0F2944", "stroke": "#5EF0D2", "stroke_width": 2,
                 "corner_radius": 10, "text_style": {"font_size": 24, "font_weight": 700}},
            ]
        }]
    }
    od1 = root / "run1"
    qc1, h1, w1 = run(tl1, od1, seg_cache)
    assert qc1["decode_check_passed"] is True
    assert qc1["frame_count"] == 180
    assert qc1["png_frames_written"] == 0
    assert not (od1 / "_frames").exists(), "_frames dir must NOT be created"
    assert qc1["segment_reuse"]["rendered_segments"] == 3
    assert qc1["segment_reuse"]["reused_segments"] == 0
    hits, misses = qc1["layer_cache_stats"]["hits"], qc1["layer_cache_stats"]["misses"]
    hit_rate = hits / max(1, hits + misses)
    assert hit_rate > 0.85, f"Expected static layer hit rate > 0.85, got {hit_rate:.3f} ({hits}/{misses})"
    assert "profile" in qc1 and "totals_s" in qc1["profile"] and "per_frame_ms" in qc1["profile"]

    # Edit ONLY badge.start_frame 45 -> 51 (falls inside segment 0 only!)
    tl2 = json.loads(json.dumps(tl1))
    tl2["scenes"][0]["layers"][1]["start_frame"] = 51
    od2 = root / "run2"
    qc2, h2, w2 = run(tl2, od2, seg_cache)
    assert qc2["decode_check_passed"] is True
    assert qc2["segment_reuse"]["reused_segments"] == 2, qc2["segment_reuse"]
    assert qc2["segment_reuse"]["rendered_segments"] == 1, qc2["segment_reuse"]
    assert qc2["segment_reuse"]["frames_reused"] == 120, qc2["segment_reuse"]
    assert qc2["segment_reuse"]["frames_rendered"] == 60, qc2["segment_reuse"]

    changed = [i for i in range(180) if h1[i] != h2[i]]
    assert changed == [45, 46, 47, 48, 49, 50], f"Unexpected changed frames: {changed}"
    assert w2 < w1, f"Expected reused run ({w2:.3f}s) faster than full run ({w1:.3f}s)"
    print(json.dumps({"hit_rate": round(hit_rate, 3), "w1_s": round(w1, 3), "w2_s": round(w2, 3), "changed_count": len(changed), "reused_frames": 120}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 120_000 });
  const res = JSON.parse(out.trim().splitlines?.() ? out.trim().split('\n').at(-1) : out.trim());
  assert.equal(res.changed_count, 6);
  assert.equal(res.reused_frames, 120);
  assert.ok(res.hit_rate > 0.85);
});

test('Phase 7: ModernGLCompositor v2 ping-pong FBO, GPU frosted glass, GPU blur, texture cache & NVENC 256/1080 probe', () => {
  const py = `
import json, sys
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, "/data/spikes/studio-v5-staging/renderer_v5")
from gpu_compositor import ModernGLCompositor, detect_nvenc_support, resolve_media_bin

ff = resolve_media_bin("ffmpeg", "STUDIO_FFMPEG", "/data/video-studio/bin/ffmpeg")
nv = detect_nvenc_support(ff)
assert "probe_256x256" in nv and "probe_1080p" in nv
assert "h264_nvenc_listed" in nv and "libnvidia_encode" in nv and "nvidia_devices" in nv
assert isinstance(nv["probe_256x256"]["ok"], bool)
assert isinstance(nv["probe_1080p"]["ok"], bool)

W, H = 256, 144
layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
ImageDraw.Draw(layer).rounded_rectangle((30, 20, 180, 100), radius=14, fill=(94, 240, 210, 220))

with ModernGLCompositor(W, H, require_gpu=False, preferred_backend="egl") as comp:
    # Frame 1: upload static layer + apply GPU frosted glass + single RGB24 readback
    comp.begin_frame((12, 24, 48, 255))
    comp.composite_cached_layer("static_card", layer, "normal", 1.0, blur_radius=0.0)
    up_after_f1 = comp.upload_bytes
    comp.apply_frosted_glass((60, 40, 210, 120), 16.0, (255, 255, 255, 40), (94, 240, 210, 200), 2.0, blur_radius=12.0, opacity=1.0)
    rgb1 = comp.end_frame_rgb_bytes()
    assert len(rgb1) == W * H * 3

    # Frame 2: same static layer -> 0 bytes uploaded!
    comp.begin_frame((12, 24, 48, 255))
    comp.composite_cached_layer("static_card", None, "normal", 1.0, blur_radius=4.0)
    assert comp.upload_bytes == up_after_f1, "Expected ZERO upload bytes on GPU texture cache hit"
    rgb2 = comp.end_frame_rgb_bytes()
    assert len(rgb2) == W * H * 3
    stats = comp.get_transfer_stats()
    assert stats["tex_cache_hits"] == 1 and stats["tex_cache_misses"] == 1

    # Verify visual difference between sharp+glass frame 1 and blurred frame 2
    a1 = np.frombuffer(rgb1, dtype=np.uint8).astype(np.float32)
    a2 = np.frombuffer(rgb2, dtype=np.uint8).astype(np.float32)
    assert float(np.mean(np.abs(a1 - a2))) > 2.0
    print(json.dumps({"nv_listed": nv["h264_nvenc_listed"], "nv_ok": nv["nvenc_available"], "transfer": stats}))
`;
  const out = execFileSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60_000 });
  const res = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(res.transfer.tex_cache_hits, 1);
  assert.equal(res.transfer.tex_cache_misses, 1);
});
