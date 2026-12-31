#!/usr/bin/env python3
"""Video Studio V5 — Actual Rendered-Pixel Visual Quality Auditor (Phase 11.1).

Inspects REAL rendered frames (MP4 via FFmpeg rawvideo pipe or PNG frame directory)
alongside the declarative TimelineV5 JSON to catch defects invisible to static schema checks:
- PIXEL_LOW_CONTRAST: actual WCAG contrast between text ROI peaks and surrounding background
- PIXEL_EDGE_CLIP: bright/high-energy foreground pixels clipped right against viewport border
- PIXEL_INVISIBLE_LAYER: active text/button layer with near-zero visual delta inside its ROI
- PIXEL_EMPTY_FRAME: near-uniform frame (e.g., blank transition frame)
- MISSING_GLYPH: printable Unicode characters absent from bundled Devanagari + Inter TTF cmaps

Usage:
  python3 visual_audit.py --video render.mp4 --timeline timeline.json --out pixel_audit.json
  python3 visual_audit.py --frames-dir ./frames --timeline timeline.json --out pixel_audit.json
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from phase11_fx import find_missing_glyphs  # noqa: E402

FFMPEG = os.environ.get("FFMPEG_PATH", "/data/video-studio/bin/ffmpeg")
FONT_DIR = Path(os.environ.get("STUDIO_FONT_DIR", "/data/video-studio/fonts"))


def _rel_lum_rgb(rgb: np.ndarray) -> np.ndarray:
    """Vectorized WCAG 2.1 relative luminance for RGB in [0, 255]."""
    c = np.clip(rgb.astype(np.float32) / 255.0, 0.0, 1.0)
    lin = np.where(c <= 0.03928, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2]


def _wcag_ratio(l1: float, l2: float) -> float:
    hi, lo = max(float(l1), float(l2)), min(float(l1), float(l2))
    return (hi + 0.05) / (lo + 0.05)


def _extract_frame_rgb(video_path: Path, frame_idx: int, fps: int, W: int, H: int) -> np.ndarray | None:
    ts = max(0.0, frame_idx / max(1.0, float(fps)))
    cmd = [
        FFMPEG, "-v", "error", "-ss", f"{ts:.4f}", "-i", str(video_path),
        "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True)
    if res.returncode != 0 or len(res.stdout) < W * H * 3:
        return None
    return np.frombuffer(res.stdout[: W * H * 3], dtype=np.uint8).reshape((H, W, 3))


def _estimate_roi(ly: dict[str, Any], W: int, H: int, local_frame: int) -> tuple[int, int, int, int]:
    tr = ly.get("transform") or {}
    x = float(tr.get("x", 0.0))
    y = float(tr.get("y", 0.0))
    sx = abs(float(tr.get("scale_x", 1.0)))
    sy = abs(float(tr.get("scale_y", 1.0)))
    # Follow simple numeric x/y keyframes if present
    for key, target in (("transform.x", "x"), ("transform.y", "y")):
        kfs = ((ly.get("keyframes") or {}).get(key) or {}).get("keyframes") or []
        if kfs:
            s_kfs = sorted(kfs, key=lambda k: k["frame"])
            val = s_kfs[0].get("value")
            for k in s_kfs:
                if k["frame"] <= local_frame and isinstance(k.get("value"), (int, float)):
                    val = float(k["value"])
                elif k["frame"] > local_frame:
                    break
            if isinstance(val, (int, float)):
                if target == "x":
                    x = float(val)
                else:
                    y = float(val)
    ts = ly.get("text_style") or {}
    fsize = float(ts.get("font_size", 42))
    lh = float(ts.get("line_height", 1.25))
    raw_txt = str(ly.get("text") or "")
    if ly.get("rich_spans"):
        raw_txt = "".join(str(sp.get("text") or "") for sp in ly["rich_spans"])
    w = float(ly.get("width") or ts.get("max_width") or 0.0)
    h = float(ly.get("height") or 0.0)
    if ly.get("type") in ("text", "rich_text", "caption"):
        if w <= 0:
            w = min(W - 40.0, max(80.0, len(raw_txt) * fsize * 0.56))
        if h <= 0:
            n_lines = 0
            for para in raw_txt.split("\n"):
                n_lines += max(1, math.ceil((len(para) * fsize * 0.56) / max(60.0, w)))
            h = max(fsize * 1.1, n_lines * fsize * lh)
    else:
        w = max(40.0, w or 120.0)
        h = max(40.0, h or 80.0)
    w *= sx
    h *= sy
    x0 = max(0, min(W - 1, int(round(x))))
    y0 = max(0, min(H - 1, int(round(y))))
    x1 = max(x0 + 1, min(W, int(round(x + w))))
    y1 = max(y0 + 1, min(H, int(round(y + h))))
    return x0, y0, x1, y1


def _sample_text_contrast(rgb: np.ndarray, roi: tuple[int, int, int, int], text_color_hint: str | None) -> tuple[float, float, float]:
    """Return (contrast_ratio, bg_lum_median, fg_lum_extreme) inside a text ROI."""
    H, W = rgb.shape[:2]
    x0, y0, x1, y1 = roi
    patch = rgb[y0:y1, x0:x1]
    if patch.size == 0:
        return 21.0, 0.0, 1.0
    lum = _rel_lum_rgb(patch).reshape(-1)
    # Use border ring around ROI as background reference if available
    pad = 10
    bx0, by0, bx1, by1 = max(0, x0 - pad), max(0, y0 - pad), min(W, x1 + pad), min(H, y1 + pad)
    ring_mask = np.ones((by1 - by0, bx1 - bx0), dtype=bool)
    ring_mask[y0 - by0 : y1 - by0, x0 - bx0 : x1 - bx0] = False
    ring_px = rgb[by0:by1, bx0:bx1][ring_mask]
    if ring_px.size >= 30:
        bg_lum = float(np.median(_rel_lum_rgb(ring_px)))
    else:
        bg_lum = float(np.median(lum))
    # Foreground pixels = extreme tail farthest from bg_lum
    p95 = float(np.percentile(lum, 97))
    p05 = float(np.percentile(lum, 3))
    fg_lum = p95 if abs(p95 - bg_lum) >= abs(p05 - bg_lum) else p05
    return _wcag_ratio(fg_lum, bg_lum), bg_lum, fg_lum


def _check_edge_clip(rgb: np.ndarray, strip_px: int = 3) -> dict[str, Any]:
    """Detect high-contrast subject/text pixels clipped directly against viewport border."""
    lum = _rel_lum_rgb(rgb)
    border_vals = {
        "top": lum[:strip_px, :],
        "bottom": lum[-strip_px:, :],
        "left": lum[:, :strip_px],
        "right": lum[:, -strip_px:],
    }
    interior_med = float(np.median(lum))
    hits: dict[str, float] = {}
    for edge, arr in border_vals.items():
        diff = np.abs(arr - interior_med)
        frac = float(np.mean(diff > 0.35))
        if frac > 0.04:
            hits[edge] = round(frac, 4)
    return hits


def run_pixel_audit(
    timeline: dict[str, Any],
    video_path: Path | None = None,
    frames_dir: Path | None = None,
    font_dir: Path = FONT_DIR,
) -> dict[str, Any]:
    W = int(timeline.get("width") or 1920)
    H = int(timeline.get("height") or 1080)
    fps = int(timeline.get("fps") or 30)
    issues: list[dict[str, Any]] = []
    sampled_frames = 0
    edge_clip_events = 0

    def _get_frame(g_idx: int) -> np.ndarray | None:
        if frames_dir is not None:
            cand = frames_dir / f"frame_{g_idx:05d}.png"
            if not cand.is_file():
                cand = frames_dir / f"f_{g_idx:04d}.png"
            if cand.is_file():
                return np.asarray(Image.open(cand).convert("RGB"), dtype=np.uint8)
        if video_path is not None and video_path.is_file():
            return _extract_frame_rgb(video_path, g_idx, fps, W, H)
        return None

    global_offset = 0
    for sc in timeline.get("scenes") or []:
        sid = sc.get("scene_id", "scene")
        dur = max(1, int(sc.get("duration_frames") or 30))
        # Check missing glyphs across all text layers & map labels
        for ly in sc.get("layers") or []:
            if ly.get("visible", True) is False:
                continue
            lid = ly.get("layer_id", "layer")
            ts = ly.get("text_style") or {}
            wt = int(ts.get("font_weight") or 400)
            txt_parts: list[str] = []
            if ly.get("text"):
                txt_parts.append(str(ly["text"]))
            for sp in ly.get("rich_spans") or []:
                if sp.get("text"):
                    txt_parts.append(str(sp["text"]))
            if ly.get("type") == "map_geo":
                mg = ly.get("map_geo") or {}
                for mk in mg.get("markers") or []:
                    if mk.get("label"):
                        txt_parts.append(str(mk["label"]))
                for rl in mg.get("region_labels") or []:
                    if rl.get("text"):
                        txt_parts.append(str(rl["text"]))
            combined = " ".join(txt_parts)
            miss = find_missing_glyphs(combined, font_dir, wt)
            if miss:
                issues.append({
                    "code": "MISSING_GLYPH",
                    "severity": "error",
                    "path": f"scenes.{sid}.layers.{lid}",
                    "chars": miss[:12],
                    "message": f"Glyph(s) missing from bundled fonts: {''.join(miss[:12])}",
                })

        # Sample frames across the scene
        sample_locals = sorted({min(dur - 1, max(0, int(round(dur * r)))) for r in (0.15, 0.50, 0.85)})
        for lf in sample_locals:
            rgb = _get_frame(global_offset + lf)
            if rgb is None:
                continue
            sampled_frames += 1
            std_lum = float(np.std(_rel_lum_rgb(rgb)))
            if std_lum < 0.008:
                issues.append({
                    "code": "PIXEL_EMPTY_FRAME",
                    "severity": "warning",
                    "frame": global_offset + lf,
                    "path": f"scenes.{sid}",
                    "message": f"Frame {global_offset + lf} is near-uniform (luminance std {std_lum:.4f})",
                })
                continue

            # Edge clip check (especially useful for 3D rings/products & tall typography)
            ec = _check_edge_clip(rgb)
            if ec:
                edge_clip_events += 1
                issues.append({
                    "code": "PIXEL_EDGE_CLIP",
                    "severity": "warning",
                    "frame": global_offset + lf,
                    "path": f"scenes.{sid}",
                    "edges": ec,
                    "message": f"High-contrast pixels touch viewport edge(s): {', '.join(ec.keys())}",
                })

            # Per-layer pixel visibility & contrast audit for text/button layers
            for ly in sc.get("layers") or []:
                if ly.get("visible", True) is False:
                    continue
                if ly.get("type") not in ("text", "rich_text", "caption", "ui_button"):
                    continue
                if ly.get("anchor_3d") or (ly.get("text_style") or {}).get("text_path"):
                    continue
                sf = int(ly.get("start_frame", 0))
                ef = int(ly.get("end_frame", dur))
                # Only check comfortably inside active window (skip fade-in/out edge)
                if lf < sf + 6 or lf >= ef - 4:
                    continue
                lid = ly.get("layer_id", "layer")
                roi = _estimate_roi(ly, W, H, lf)
                patch = rgb[roi[1] : roi[3], roi[0] : roi[2]]
                if patch.size == 0:
                    continue
                p_lum = _rel_lum_rgb(patch)
                p_std = float(np.std(p_lum))
                p_span = float(np.percentile(p_lum, 98) - np.percentile(p_lum, 2))
                if p_std < 0.015 and p_span < 0.045:
                    issues.append({
                        "code": "PIXEL_INVISIBLE_LAYER",
                        "severity": "error",
                        "frame": global_offset + lf,
                        "path": f"scenes.{sid}.layers.{lid}",
                        "message": f"Layer '{lid}' appears invisible/flat in rendered ROI (std={p_std:.4f}, span={p_span:.4f})",
                    })
                    continue
                ratio, bg_l, fg_l = _sample_text_contrast(rgb, roi, ly.get("color"))
                fsz = float((ly.get("text_style") or {}).get("font_size") or 42)
                min_req = 3.0 if fsz >= 36 else 4.2
                if ratio < min_req:
                    issues.append({
                        "code": "PIXEL_LOW_CONTRAST",
                        "severity": "warning",
                        "frame": global_offset + lf,
                        "path": f"scenes.{sid}.layers.{lid}",
                        "contrast_ratio": round(ratio, 2),
                        "bg_luminance": round(bg_l, 3),
                        "fg_luminance": round(fg_l, 3),
                        "message": f"Rendered contrast {ratio:.2f}:1 below {min_req:.1f}:1 (bgL={bg_l:.2f}, fgL={fg_l:.2f})",
                    })
        global_offset += dur

    # Deduplicate repetitive issues per (code, path) keeping worst/first
    dedup: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str]] = set()
    for it in issues:
        key = (it["code"], it.get("path", ""))
        if key in seen_keys and it["code"] != "PIXEL_EMPTY_FRAME":
            continue
        seen_keys.add(key)
        dedup.append(it)

    has_err = any(i["severity"] == "error" for i in dedup)
    return {
        "schema": "pixel_audit_v1",
        "sampled_frames": sampled_frames,
        "resolution": [W, H],
        "edge_clip_events": edge_clip_events,
        "has_errors": has_err,
        "issue_count": len(dedup),
        "issues": dedup,
        "passed": len(dedup) == 0,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeline", required=True)
    ap.add_argument("--video")
    ap.add_argument("--frames-dir")
    ap.add_argument("--out", required=True)
    ap.add_argument("--font-dir", default=str(FONT_DIR))
    args = ap.parse_args()
    tl = json.loads(Path(args.timeline).read_text(encoding="utf-8"))
    rep = run_pixel_audit(
        tl,
        video_path=Path(args.video) if args.video else None,
        frames_dir=Path(args.frames_dir) if args.frames_dir else None,
        font_dir=Path(args.font_dir),
    )
    Path(args.out).write_text(json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"out": args.out, "passed": rep["passed"], "issue_count": rep["issue_count"], "sampled_frames": rep["sampled_frames"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
