#!/usr/bin/env python3
"""Fast single-frame or 2-6 frame grid still renderer for Video Studio V5 2D scenes.

Strictly refuses true-3D scenes (renderer != '2d' or any object_3d layer) unless a
verified 3D plate is supplied — never silently substitutes 2D for 3D.
"""
from __future__ import annotations

import copy
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))
import render_frames as rf  # noqa: E402


def _fmt_ts(frame_idx: int, fps: float) -> str:
    sec = max(0.0, float(frame_idx) / max(1.0, float(fps)))
    mm = int(sec // 60)
    ss = sec - mm * 60
    return f"F{frame_idx} {mm:02d}:{ss:06.3f}"


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error_code": "INVALID_INPUT", "message": "Usage: render_still.py <config.json>"}))
        return 2
    t0 = time.monotonic()
    cfg = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    tl = cfg["timeline"]
    scene_id = str(cfg["scene_id"])
    scale = float(cfg.get("scale", 0.5))
    scale = 1.0 if scale >= 0.75 else 0.5
    library_dir = str(cfg.get("library_dir") or "/data/spikes/studio/library")
    out_png = Path(cfg["output_png"])
    out_png.parent.mkdir(parents=True, exist_ok=True)
    plate_path = cfg.get("plate_path")

    scenes = tl.get("scenes") or []
    target_sc = None
    global_offset = 0
    for sc in scenes:
        if sc.get("scene_id") == scene_id:
            target_sc = sc
            break
        global_offset += int(sc.get("duration_frames") or 0)

    if target_sc is None:
        print(json.dumps({
            "error_code": "SCENE_NOT_FOUND",
            "message": f"Scene '{scene_id}' not found in project timeline",
            "fix_hint": f"Valid scene_ids: {[s.get('scene_id') for s in scenes]}",
        }))
        return 1

    has_3d = target_sc.get("renderer", "2d") != "2d" or any(
        l.get("type") == "object_3d" for l in (target_sc.get("layers") or [])
    )
    if has_3d and not plate_path:
        print(json.dumps({
            "error_code": "3D_STILL_REQUIRES_GPU_PREVIEW",
            "message": f"Scene '{scene_id}' uses true 3D ({target_sc.get('renderer', '3d')}). Refusing silent 2D CPU fallback.",
            "fix_hint": f"Run render_project_v5 with scene_ids: ['{scene_id}'] and mode='preview' on T4 (~35-45s), then call inspect_frame.",
        }))
        return 1

    W0 = int(tl.get("width") or 1920)
    H0 = int(tl.get("height") or 1080)
    fps = int(tl.get("fps") or 30)
    W = max(64, (int(round(W0 * scale)) // 2) * 2)
    H = max(64, (int(round(H0 * scale)) // 2) * 2)
    factor = float(W) / float(max(1, W0))

    dur = max(1, int(target_sc.get("duration_frames") or 1))
    raw_frames = cfg.get("frames")
    if not isinstance(raw_frames, list) or not raw_frames:
        if dur == 1:
            frames = [0]
        elif dur == 2:
            frames = [0, 1]
        else:
            frames = [0, dur // 2, dur - 1]
    else:
        frames = [max(0, min(dur - 1, int(f))) for f in raw_frames[:6]]

    sc_render = copy.deepcopy(target_sc)
    nested_comps: dict[str, dict[str, Any]] = {}
    for nc in (tl.get("nested_compositions") or []):
        cid = nc.get("composition_id")
        if cid:
            nested_comps[cid] = nc

    default_bg = tl.get("background_color") or "#06121F"
    rendered: list[tuple[int, Image.Image]] = []
    qc_stats: dict[str, Any] = {}
    for fi in frames:
        _, im = rf._render_scene_frame_core(
            sc_render, fi, global_offset + fi, W0, H0, fps,
            default_bg, qc_stats, library_dir, nested_comps, gpu_comp=None,
        )
        rgb = im.convert("RGB")
        if W != W0 or H != H0:
            rgb = rgb.resize((W, H), Image.Resampling.LANCZOS)
        rendered.append((fi, rgb))

    if len(rendered) == 1:
        fi, im = rendered[0]
        im.save(out_png, format="PNG")
        cols, rows = 1, 1
        out_w, out_h = im.size
    else:
        n = len(rendered)
        cols = 2 if n <= 4 else 3
        rows = int(math.ceil(n / cols))
        pad = 12
        tile_w, tile_h = rendered[0][1].size
        grid = Image.new("RGB", (cols * tile_w + (cols + 1) * pad, rows * tile_h + (rows + 1) * pad), (10, 16, 28))
        dr = ImageDraw.Draw(grid)
        label_font = rf.get_font(max(16, int(tile_h * 0.042)), 700, False)
        for idx, (fi, im) in enumerate(rendered):
            c = idx % cols
            r = idx // cols
            tx = pad + c * (tile_w + pad)
            ty = pad + r * (tile_h + pad)
            grid.paste(im, (tx, ty))
            lbl = _fmt_ts(fi, float(fps))
            bb = dr.textbbox((0, 0), lbl, font=label_font)
            lw, lh = bb[2] - bb[0] + 18, bb[3] - bb[1] + 12
            dr.rounded_rectangle((tx + 10, ty + 10, tx + 10 + lw, ty + 10 + lh), radius=8, fill=(6, 12, 24))
            dr.text((tx + 19, ty + 15), lbl, font=label_font, fill=(94, 240, 210))
        grid.save(out_png, format="PNG")
        out_w, out_h = grid.size

    elapsed_ms = int(round((time.monotonic() - t0) * 1000))
    print(json.dumps({
        "output_png": str(out_png),
        "scene_id": scene_id,
        "width": out_w,
        "height": out_h,
        "tile_width": W,
        "tile_height": H,
        "scale": scale,
        "frames": [fi for fi, _ in rendered],
        "timestamps": [_fmt_ts(fi, float(fps)) for fi, _ in rendered],
        "grid_cols": cols,
        "grid_rows": rows,
        "elapsed_ms": elapsed_ms,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
