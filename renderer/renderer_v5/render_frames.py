#!/usr/bin/env python3
"""Deterministic frame-based Video Studio V5 2D / SaaS Motion Graphics & Plate Compositor.

Implements ALL 16 schema `ui_*` primitives + core layer types:
- Core: text, rich_text, caption, image, video, plate_3d, shape (7 kinds), vector_path,
  svg_graphic, mask, background, gradient (linear angled + radial), particles, group, composition_ref
- UI: ui_email_composer, ui_browser_window, ui_research_panel, ui_search_results, ui_data_table,
  ui_contact_card, ui_dashboard, ui_workflow_diagram, ui_notification, ui_chart (bar/line/area),
  ui_progress, ui_input, ui_button, ui_cursor (ripple clicks), ui_connector (bezier/line + arrow)

Implements real visual effects for every advertised property:
- Full transform (x, y, scale_x, scale_y, rotation_z with anchor/pivot), opacity, visible, z_index
- Parenting (`parent_id`) transform inheritance
- Motion paths (`linear`, `catmull_rom`, `bezier`, `follow_tangent`)
- Procedural animations (`noise`, `wave`, `orbit`, `spin`, `pulse`, `drift`)
- Keyframe tracks with all 10 easings, `hold`, `loop` (`none`/`cycle`/`pingpong`), `repeat_count`, `delay_frames`
- Declarative constraints (`attach_label`, `connect_arrow`, `follow_object`, `maintain_spacing`, `fit_container`, `align_group`)
- Gaussian drop shadow, glow, blur, 7 blend modes (`normal`, `multiply`, `screen`, `overlay`, `add`, `darken`, `lighten`)
- Typography: letter_spacing, line_height, align, wrap, max_width, highlights (underline, selection_box),
  animation_mode (`none`, `word`, `character`, `typing` + cursor, `kinetic`, `counter`), Inter + Noto Devanagari
- 2D camera zoom/pan/rotation + keyframes
- Cross-scene transitions (`dissolve`, `wipe`, `mask`, `blade`, `shared_object`)
- Multi-track FFmpeg audio mixing/ducking/normalization via `audio_mix.py`
- Strict renderer rule: refuses `3d_*` scenes unless a verified 3D plate MP4 is provided in `plate_paths[scene_id]`.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import wave
from concurrent.futures import ThreadPoolExecutor
from audio_mix import mix_audio_tracks  # noqa: E402
from glyph_atlas import GlyphAtlas
from phase11_fx import (
    apply_distortion_rgba,
    apply_reveal_mask_rgba,
    draw_dashed_polyline,
    draw_text_mixed_script,
    measure_text_mixed_script,
    render_map_geo_rgba,
    render_procedural_shape_rgba,
    render_text_on_path_rgba,
    simulate_particles_at_frame,
    slice_polyline_trim,
    split_grapheme_clusters,
)
from phase9_fx import (
    apply_layout_stacks,
    clear_anchor_cache,
    get_anchor_cache_stats,
    apply_paper_texture_rgba,
    build_leader_overlay,
    compute_audio_multiband_envelopes,
    draw_cursor_fx,
    resolve_phrase_anchor_screen_box,
    draw_route_polyline,
    render_rich_spans_rgba,
    resolve_anchor_3d,
)  # noqa: E402
from gpu_compositor import (  # noqa: E402
    ModernGLCompositor,
    detect_nvenc_support,
    resolve_font_dir,
    resolve_media_bin,
)

FFMPEG = resolve_media_bin("ffmpeg", "STUDIO_FFMPEG", "/data/video-studio/bin/ffmpeg")
FFPROBE = resolve_media_bin("ffprobe", "STUDIO_FFPROBE", "/data/video-studio/bin/ffprobe")
FONT_DIR = resolve_font_dir("STUDIO_FONT_DIR", "/data/video-studio/fonts")


# ---------------------------------------------------------------------------
# Phase 3 Helpers: Audio RMS Envelope, Polygon Morph Resampling, Frosted Glass
# ---------------------------------------------------------------------------

def compute_audio_rms_envelope(wav_path: str | Path, fps: int, total_frames: int, smoothing: float = 0.0) -> list[float]:
    """Extract normalized per-frame RMS amplitude [0..1] from a PCM16 WAV file."""
    wp = Path(wav_path)
    if not wp.is_file() or total_frames <= 0:
        return [0.0] * max(0, total_frames)
    try:
        with wave.open(str(wp), "rb") as wf:
            n_ch = wf.getnchannels()
            sw = wf.getsampwidth()
            sr = wf.getframerate()
            raw = wf.readframes(wf.getnframes())
        if sw != 2 or not raw:
            return [0.0] * total_frames
        samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if n_ch > 1:
            samples = samples.reshape(-1, n_ch).mean(axis=1)
        spf = max(1, int(round(sr / max(1, fps))))
        env: list[float] = []
        for f in range(total_frames):
            seg = samples[f * spf : (f + 1) * spf]
            rms = float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0
            env.append(rms)
        peak = max(env) if env else 0.0
        if peak > 1e-6:
            env = [v / peak for v in env]
        if smoothing > 0.0:
            sm = max(0.0, min(0.95, smoothing))
            out = []
            prev = 0.0
            for v in env:
                prev = prev * sm + v * (1.0 - sm)
                out.append(prev)
            env = out
        return env
    except Exception:
        return [0.0] * total_frames


def resample_polyline(pts: list[tuple[float, float]], count: int) -> list[tuple[float, float]]:
    """Resample a closed/open polyline to exactly `count` evenly spaced points."""
    if not pts:
        return [(0.0, 0.0)] * count
    if len(pts) == 1:
        return [pts[0]] * count
    dists = [0.0]
    for i in range(1, len(pts)):
        dists.append(dists[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    total = dists[-1]
    if total <= 1e-6:
        return [pts[0]] * count
    out: list[tuple[float, float]] = []
    for k in range(count):
        target = (k / float(max(1, count - 1))) * total
        idx = 0
        while idx < len(dists) - 2 and dists[idx + 1] < target:
            idx += 1
        d0, d1 = dists[idx], dists[idx + 1]
        t = (target - d0) / max(1e-6, d1 - d0)
        x = pts[idx][0] + (pts[idx + 1][0] - pts[idx][0]) * t
        y = pts[idx][1] + (pts[idx + 1][1] - pts[idx][1]) * t
        out.append((x, y))
    return out


def apply_frosted_glass(dst: Image.Image, box: tuple[int, int, int, int], radius: int, glass_spec: dict[str, Any], opacity: float) -> Image.Image:
    """Create a frosted glass backdrop layer from `dst` behind `box`."""
    W, H = dst.size
    x0, y0, x1, y1 = max(0, int(box[0])), max(0, int(box[1])), min(W, int(box[2])), min(H, int(box[3]))
    out = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if x1 <= x0 + 2 or y1 <= y0 + 2:
        return out
    blur_r = max(1, min(60, int(glass_spec.get("blur_radius", 16))))
    region = dst.crop((x0, y0, x1, y1)).convert("RGBA").filter(ImageFilter.GaussianBlur(radius=blur_r))
    tint_col = hex_to_rgba(glass_spec.get("tint", "rgba(255,255,255,0.10)"), opacity)
    tint = Image.new("RGBA", region.size, tint_col)
    frosted = Image.alpha_composite(region, tint)
    mask = Image.new("L", region.size, 0)
    rad = max(0, min(radius, min(region.size) // 2))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, region.size[0] - 1, region.size[1] - 1), radius=rad, fill=int(round(255 * opacity)))
    out.paste(frosted, (x0, y0), mask=mask)
    bw = max(0, int(round(float(glass_spec.get("border_width", 1.5)))))
    if bw > 0:
        bcol = hex_to_rgba(glass_spec.get("border_color", "rgba(255,255,255,0.28)"), opacity)
        ImageDraw.Draw(out).rounded_rectangle((x0, y0, x1 - 1, y1 - 1), radius=rad, outline=bcol, width=bw)
    return out


# ---------------------------------------------------------------------------
# Color, Easing, PRNG, Noise, Motion Paths & Keyframe Evaluation
# ---------------------------------------------------------------------------

def hex_to_rgba(color: str | None, alpha_override: float | None = None) -> tuple[int, int, int, int]:
    if not color:
        return (255, 255, 255, 255 if alpha_override is None else int(round(255 * alpha_override)))
    c = str(color).strip()
    cl = c.lower()
    if cl == "transparent":
        return (0, 0, 0, 0)
    if cl.startswith("rgba(") and c.endswith(")"):
        parts = [p.strip() for p in c[5:-1].split(",")]
        if len(parts) >= 4:
            r = max(0, min(255, int(round(float(parts[0])))))
            g = max(0, min(255, int(round(float(parts[1])))))
            b = max(0, min(255, int(round(float(parts[2])))))
            a = int(round(max(0.0, min(1.0, float(parts[3]))) * 255))
            if alpha_override is not None:
                a = int(round(a * max(0.0, min(1.0, alpha_override))))
            return (r, g, b, a)
    if cl.startswith("rgb(") and c.endswith(")"):
        parts = [p.strip() for p in c[4:-1].split(",")]
        if len(parts) >= 3:
            r = max(0, min(255, int(round(float(parts[0])))))
            g = max(0, min(255, int(round(float(parts[1])))))
            b = max(0, min(255, int(round(float(parts[2])))))
            a = 255 if alpha_override is None else int(round(255 * max(0.0, min(1.0, alpha_override))))
            return (r, g, b, a)
    if c.startswith("#"):
        h = c[1:]
        if len(h) == 3:
            h = "".join(ch * 2 for ch in h)
        elif len(h) == 4:
            h = "".join(ch * 2 for ch in h)
        if len(h) == 6:
            r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
            a = 255 if alpha_override is None else int(round(255 * max(0.0, min(1.0, alpha_override))))
            return (r, g, b, a)
        if len(h) == 8:
            r, g, b, a = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16)
            if alpha_override is not None:
                a = int(round(a * max(0.0, min(1.0, alpha_override))))
            return (r, g, b, a)
    return (255, 255, 255, 255 if alpha_override is None else int(round(255 * alpha_override)))


def _kf_get(kfs: dict[str, Any] | None, *names: str) -> Any:
    if not kfs:
        return None
    for n in names:
        if n in kfs and kfs[n]:
            return kfs[n]
    return None


def deterministic_noise_1d(t: float, seed: int = 0) -> float:
    def _h(i: int) -> float:
        x = (i * 374761393 + seed * 668265263) & 0xFFFFFFFF
        x = ((x ^ (x >> 13)) * 1274126177) & 0xFFFFFFFF
        return ((x ^ (x >> 16)) / 0xFFFFFFFF) * 2.0 - 1.0
    i0 = math.floor(t)
    f = t - i0
    u = f * f * (3.0 - 2.0 * f)
    return _h(i0) * (1.0 - u) + _h(i0 + 1) * u


def solve_bezier(u: float, x1: float, y1: float, x2: float, y2: float) -> float:
    cx = 3.0 * x1
    bx = 3.0 * (x2 - x1) - cx
    ax = 1.0 - cx - bx
    cy = 3.0 * y1
    by = 3.0 * (y2 - y1) - cy
    ay = 1.0 - cy - by
    t = u
    for _ in range(8):
        x = ((ax * t + bx) * t + cx) * t - u
        if abs(x) < 1e-6:
            break
        dx = (3.0 * ax * t + 2.0 * bx) * t + cx
        if abs(dx) < 1e-6:
            break
        t -= x / dx
    t = max(0.0, min(1.0, t))
    return ((ay * t + by) * t + cy) * t


def apply_easing(u_raw: float, easing: dict[str, Any] | None = None) -> float:
    u = max(0.0, min(1.0, u_raw))
    etype = (easing or {}).get("type", "ease_in_out")
    if etype == "linear":
        return u
    if etype == "step":
        return 0.0 if u < 1.0 else 1.0
    if etype == "ease_in":
        return u ** 3
    if etype == "ease_out":
        return 1.0 - (1.0 - u) ** 3
    if etype == "ease_in_out":
        return 4.0 * u ** 3 if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 3) / 2.0
    if etype == "cubic_bezier":
        pts = (easing or {}).get("bezier") or [0.22, 1.0, 0.36, 1.0]
        return solve_bezier(u, float(pts[0]), float(pts[1]), float(pts[2]), float(pts[3]))
    if etype == "spring":
        k = float((easing or {}).get("stiffness", 180.0))
        d = float((easing or {}).get("damping", 18.0))
        m = float((easing or {}).get("mass", 1.0))
        v0 = float((easing or {}).get("initial_velocity", 0.0))
        w0 = math.sqrt(k / m)
        zeta = d / (2.0 * math.sqrt(k * m))
        if zeta < 1.0:
            wd = w0 * math.sqrt(1.0 - zeta * zeta)
            b = (zeta * w0 - v0) / wd
            return 1.0 - math.exp(-zeta * w0 * u) * (math.cos(wd * u) + b * math.sin(wd * u))
        if abs(zeta - 1.0) < 1e-4:
            return 1.0 - math.exp(-w0 * u) * (1.0 + (w0 - v0) * u)
        r = w0 * math.sqrt(zeta * zeta - 1.0)
        c1 = 0.5 * (1.0 + (zeta * w0 - v0) / r)
        c2 = 1.0 - c1
        return 1.0 - math.exp(-w0 * u) * (c1 * math.exp(r * u) + c2 * math.exp(-r * u))
    if etype == "overshoot":
        s = float((easing or {}).get("overshoot", 1.70158))
        return 1.0 + (s + 1.0) * (u - 1.0) ** 3 + s * (u - 1.0) ** 2
    if etype == "bounce":
        if u < 1.0 / 2.75:
            return 7.5625 * u * u
        if u < 2.0 / 2.75:
            t = u - 1.5 / 2.75
            return 7.5625 * t * t + 0.75
        if u < 2.5 / 2.75:
            t = u - 2.25 / 2.75
            return 7.5625 * t * t + 0.9375
        t = u - 2.625 / 2.75
        return 7.5625 * t * t + 0.984375
    if etype == "elastic":
        if u in (0.0, 1.0):
            return u
        return 2.0 ** (-10.0 * u) * math.sin((u * 10.0 - 0.75) * ((2.0 * math.pi) / 3.0)) + 1.0
    return u


def eval_track(track: dict[str, Any] | None, frame: float, default: Any) -> Any:
    if not track or not track.get("keyframes"):
        return default
    kfs = sorted(track["keyframes"], key=lambda x: x["frame"])
    f = frame - float(track.get("delay_frames", 0))
    f0, f1 = float(kfs[0]["frame"]), float(kfs[-1]["frame"])
    span = f1 - f0
    loop = str(track.get("loop", "none") or "none").lower()
    if loop == "ping_pong":
        loop = "pingpong"
    if span > 0 and f > f0 and loop in ("cycle", "pingpong"):
        rel = f - f0
        rep = track.get("repeat_count")
        cycle_idx = int(rel // span)
        if rep is not None and cycle_idx >= int(rep):
            f = f1 if (loop == "cycle" or int(rep) % 2 == 1) else f0
        else:
            mod = rel % span
            f = (f1 - mod) if (loop == "pingpong" and cycle_idx % 2 == 1) else (f0 + mod)
    if f <= f0:
        return kfs[0]["value"]
    if f >= f1:
        return kfs[-1]["value"]
    for i in range(len(kfs) - 1):
        a, b = kfs[i], kfs[i + 1]
        if a["frame"] <= f <= b["frame"]:
            if a.get("hold") or b["frame"] == a["frame"]:
                return a["value"]
            u = (f - a["frame"]) / float(b["frame"] - a["frame"])
            e = apply_easing(u, b.get("easing") or a.get("easing"))
            va, vb = a["value"], b["value"]
            if isinstance(va, (int, float)) and isinstance(vb, (int, float)):
                return float(va) + (float(vb) - float(va)) * e
            if isinstance(va, list) and isinstance(vb, list) and len(va) == len(vb):
                return [float(va[k]) + (float(vb[k]) - float(va[k])) * e for k in range(len(va))]
            return va if e < 1.0 else vb
    return kfs[-1]["value"]


def eval_motion_path(mp: dict[str, Any], frame: float) -> tuple[float, float, float, float | None]:
    pts = [tuple(float(v) for v in p) for p in mp.get("points") or []]
    if len(pts) < 2:
        return (0.0, 0.0, 0.0, None)
    sf = float(mp.get("start_frame", 0))
    ef = float(mp.get("end_frame", sf + 1))
    u = max(0.0, min(1.0, (frame - sf) / max(1e-6, ef - sf)))
    t = apply_easing(u, mp.get("easing"))
    mode = mp.get("mode", "catmull_rom")

    def _sample(tv: float) -> tuple[float, float, float]:
        tv = max(0.0, min(1.0, tv))
        if mode == "bezier" and len(pts) >= 3:
            # de Casteljau for arbitrary N-point bezier
            work = list(pts)
            while len(work) > 1:
                work = [
                    (
                        work[i][0] + (work[i + 1][0] - work[i][0]) * tv,
                        work[i][1] + (work[i + 1][1] - work[i][1]) * tv,
                        work[i][2] + (work[i + 1][2] - work[i][2]) * tv,
                    )
                    for i in range(len(work) - 1)
                ]
            return work[0]
        segs = len(pts) - 1
        scaled = tv * segs
        i = min(segs - 1, int(math.floor(scaled)))
        lt = scaled - i
        if mode == "linear" or len(pts) == 2:
            a, b = pts[i], pts[i + 1]
            return (a[0] + (b[0] - a[0]) * lt, a[1] + (b[1] - a[1]) * lt, a[2] + (b[2] - a[2]) * lt)
        p0 = pts[max(0, i - 1)]
        p1 = pts[i]
        p2 = pts[min(segs, i + 1)]
        p3 = pts[min(segs, i + 2)]
        t2, t3 = lt * lt, lt * lt * lt
        out = []
        for c in range(3):
            out.append(0.5 * (
                (2 * p1[c])
                + (-p0[c] + p2[c]) * lt
                + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2
                + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3
            ))
        return (out[0], out[1], out[2])

    pos = _sample(t)
    ang = None
    if mp.get("follow_tangent"):
        p_a = _sample(max(0.0, t - 0.01))
        p_b = _sample(min(1.0, t + 0.01))
        ang = math.degrees(math.atan2(p_b[1] - p_a[1], p_b[0] - p_a[0]))
    return (pos[0], pos[1], pos[2], ang)


def apply_procedural(state: dict[str, float], procs: list[dict[str, Any]], frame: float, fps: float) -> None:
    t = frame / max(1.0, fps)
    for pr in procs or []:
        kind = pr.get("kind")
        amp = float(pr.get("amplitude", 1.0))
        freq = float(pr.get("frequency", 1.0))
        phase = float(pr.get("phase", 0.0))
        seed = int(pr.get("seed", 0))
        axis = pr.get("axis", "y")
        if kind == "wave":
            val = math.sin(2.0 * math.pi * freq * t + phase) * amp
        elif kind == "noise":
            val = deterministic_noise_1d(t * freq * 3.0 + phase, seed) * amp
        elif kind == "orbit":
            state["x"] += math.cos(2.0 * math.pi * freq * t + phase) * amp
            state["y"] += math.sin(2.0 * math.pi * freq * t + phase) * amp
            continue
        elif kind == "spin":
            state["rotation_z"] += (t * freq * 360.0 + phase) * amp
            continue
        elif kind == "pulse":
            p = 1.0 + math.sin(2.0 * math.pi * freq * t + phase) * 0.08 * amp
            state["scale_x"] *= p
            state["scale_y"] *= p
            continue
        elif kind == "drift":
            val = t * freq * amp
        else:
            continue
        if axis == "x":
            state["x"] += val
        elif axis == "y":
            state["y"] += val
        elif axis == "z":
            state["z"] += val
        elif axis == "rotation":
            state["rotation_z"] += val
        elif axis == "scale":
            state["scale_x"] *= max(0.01, 1.0 + val * 0.1)
            state["scale_y"] *= max(0.01, 1.0 + val * 0.1)
        elif axis == "opacity":
            state["opacity"] = max(0.0, min(1.0, state["opacity"] + val * 0.25))


# ---------------------------------------------------------------------------
# Fonts, Text Measurement, SVG Path Parser & Blend Modes
# ---------------------------------------------------------------------------

_FONT_CACHE: dict[tuple[str, int, int], ImageFont.FreeTypeFont] = {}


def _want_serif(font_family: str | None, font_fallback: list[str] | None = None) -> bool:
    cands = [str(font_family or "").lower()] + [str(x).lower() for x in (font_fallback or [])]
    # Primary family wins; fall back to checking fallback list only if primary is empty or explicitly serif
    if cands[0]:
        return any(k in cands[0] for k in ("gelasio", "serif", "georgia", "times", "garamond", "merriweather", "playfair", "lora"))
    return any(any(k in c for k in ("gelasio", "serif", "georgia", "times")) for c in cands[1:])


def get_font(
    size: int,
    weight: int = 400,
    devanagari: bool = False,
    font_family: str | None = None,
    font_fallback: list[str] | None = None,
) -> ImageFont.FreeTypeFont:
    sz = max(8, int(round(size)))
    bold = weight >= 600
    want_serif = (not devanagari) and _want_serif(font_family, font_fallback)
    fam = "deva" if devanagari else ("serif" if want_serif else "inter")
    key = (fam, sz, 700 if bold else 400)
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    candidates: list[Path] = []
    if devanagari:
        candidates.append(FONT_DIR / f"noto-sans-devanagari-devanagari-{'700' if bold else '400'}-normal.ttf")
    elif want_serif:
        wt_tok = "700" if bold else "400"
        candidates.extend([
            FONT_DIR / f"gelasio-latin-{wt_tok}-normal.ttf",
            FONT_DIR / f"noto-serif-latin-{wt_tok}-normal.ttf",
            FONT_DIR / ("DejaVuSerif-Bold.ttf" if bold else "DejaVuSerif.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"),
            FONT_DIR / f"inter-latin-{wt_tok}-normal.ttf",
        ])
    else:
        candidates.append(FONT_DIR / f"inter-latin-{'700' if bold else '400'}-normal.ttf")
    font = None
    for cand in candidates:
        if cand.is_file():
            try:
                font = ImageFont.truetype(str(cand), sz)
                break
            except Exception:
                continue
    if font is None:
        font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def has_devanagari(text: str) -> bool:
    return any("\u0900" <= ch <= "\u097F" for ch in text)


def _is_deva_font(font: ImageFont.FreeTypeFont) -> bool:
    return "devanagari" in str(getattr(font, "path", "")).lower()


def _fallback_font_for(font: ImageFont.FreeTypeFont) -> ImageFont.FreeTypeFont | None:
    if not _is_deva_font(font):
        return None
    fp = str(getattr(font, "path", ""))
    wt = 700 if "700" in fp else 400
    sz = int(getattr(font, "size", 32))
    return get_font(sz, wt, False)


def measure_text_spaced(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, spacing: float = 0.0) -> int:
    if not text:
        return 0
    fb = _fallback_font_for(font)
    if fb is not None:
        return measure_text_mixed_script(draw, text, font, fb, spacing)
    if abs(spacing) < 0.05:
        return int(draw.textbbox((0, 0), text, font=font)[2])
    total = 0.0
    for i, ch in enumerate(text):
        total += float(draw.textbbox((0, 0), ch, font=font)[2])
        if i < len(text) - 1:
            total += spacing
    return int(round(total))


def draw_text_spaced(draw: ImageDraw.ImageDraw, xy: tuple[int, int], text: str, font: ImageFont.FreeTypeFont, fill: tuple[int, int, int, int], spacing: float = 0.0) -> None:
    fb = _fallback_font_for(font)
    if fb is not None:
        draw_text_mixed_script(draw, xy, text, font, fb, fill, spacing)
        return
    if abs(spacing) < 0.05:
        draw.text(xy, text, font=font, fill=fill)
        return
    cx = float(xy[0])
    for ch in text:
        draw.text((int(round(cx)), xy[1]), ch, font=font, fill=fill)
        cx += float(draw.textbbox((0, 0), ch, font=font)[2]) + spacing


def wrap_lines(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_w: int, spacing: float = 0.0) -> list[str]:
    out: list[str] = []
    for para in text.split("\n"):
        words = para.split(" ")
        cur = ""
        for w in words:
            cand = w if not cur else f"{cur} {w}"
            if measure_text_spaced(draw, cand, font, spacing) <= max_w or not cur:
                cur = cand
            else:
                out.append(cur)
                cur = w
        out.append(cur)
    return out


def parse_svg_path_points(d_str: str, samples_per_curve: int = 16) -> list[list[tuple[float, float]]]:
    """Parse SVG path data (`M/L/H/V/C/Q/Z`, absolute & relative) into polyline subpaths."""
    tokens = re.findall(r"[MmLlHhVvCcSsQqTtZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", d_str or "")
    subpaths: list[list[tuple[float, float]]] = []
    cur: list[tuple[float, float]] = []
    cx = cy = sx = sy = 0.0
    cmd = ""
    i = 0

    def _num() -> float:
        nonlocal i
        v = float(tokens[i])
        i += 1
        return v

    while i < len(tokens):
        if re.match(r"^[MmLlHhVvCcSsQqTtZz]$", tokens[i]):
            cmd = tokens[i]
            i += 1
        if cmd in ("Z", "z"):
            if cur:
                cur.append((sx, sy))
                subpaths.append(cur)
                cur = []
            cx, cy = sx, sy
            continue
        if cmd in ("M", "m"):
            x, y = _num(), _num()
            if cmd == "m":
                x += cx
                y += cy
            if cur:
                subpaths.append(cur)
            cur = [(x, y)]
            cx = sx = x
            cy = sy = y
            cmd = "L" if cmd == "M" else "l"
        elif cmd in ("L", "l"):
            x, y = _num(), _num()
            if cmd == "l":
                x += cx
                y += cy
            cur.append((x, y))
            cx, cy = x, y
        elif cmd in ("H", "h"):
            x = _num() + (cx if cmd == "h" else 0.0)
            cur.append((x, cy))
            cx = x
        elif cmd in ("V", "v"):
            y = _num() + (cy if cmd == "v" else 0.0)
            cur.append((cx, y))
            cy = y
        elif cmd in ("Q", "q"):
            x1, y1, x2, y2 = _num(), _num(), _num(), _num()
            if cmd == "q":
                x1 += cx; y1 += cy; x2 += cx; y2 += cy
            for s in range(1, samples_per_curve + 1):
                t = s / samples_per_curve
                px = (1 - t) ** 2 * cx + 2 * (1 - t) * t * x1 + t ** 2 * x2
                py = (1 - t) ** 2 * cy + 2 * (1 - t) * t * y1 + t ** 2 * y2
                cur.append((px, py))
            cx, cy = x2, y2
        elif cmd in ("C", "c"):
            x1, y1, x2, y2, x3, y3 = _num(), _num(), _num(), _num(), _num(), _num()
            if cmd == "c":
                x1 += cx; y1 += cy; x2 += cx; y2 += cy; x3 += cx; y3 += cy
            for s in range(1, samples_per_curve + 1):
                t = s / samples_per_curve
                mt = 1 - t
                px = mt ** 3 * cx + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x3
                py = mt ** 3 * cy + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y3
                cur.append((px, py))
            cx, cy = x3, y3
        elif cmd in ("T", "t"):
            if i + 1 >= len(tokens):
                break
            x2, y2 = _num(), _num()
            if cmd == "t":
                x2 += cx; y2 += cy
            cur.append((x2, y2))
            cx, cy = x2, y2
        elif cmd in ("S", "s"):
            if i + 3 >= len(tokens):
                break
            x2, y2, x3, y3 = _num(), _num(), _num(), _num()
            if cmd == "s":
                x2 += cx; y2 += cy; x3 += cx; y3 += cy
            cur.append((x2, y2))
            cur.append((x3, y3))
            cx, cy = x3, y3
        else:
            break
    if cur:
        subpaths.append(cur)
    return subpaths


def truncate_polyline(pts: list[tuple[float, float]], progress: float) -> list[tuple[float, float]]:
    if progress >= 0.999 or len(pts) < 2:
        return pts
    if progress <= 0.0:
        return []
    lens = [math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) for k in range(len(pts) - 1)]
    total = sum(lens)
    target = total * progress
    out = [pts[0]]
    acc = 0.0
    for k, seg_l in enumerate(lens):
        if acc + seg_l <= target:
            out.append(pts[k + 1])
            acc += seg_l
        else:
            u = (target - acc) / max(1e-6, seg_l)
            out.append((
                pts[k][0] + (pts[k + 1][0] - pts[k][0]) * u,
                pts[k][1] + (pts[k + 1][1] - pts[k][1]) * u,
            ))
            break
    return out


def composite_blend(dst: Image.Image, src: Image.Image, mode: str = "normal") -> None:
    if mode == "normal":
        dst.alpha_composite(src)
        return
    da = np.asarray(dst, dtype=np.float32) / 255.0
    sa = np.asarray(src, dtype=np.float32) / 255.0
    alpha = sa[:, :, 3:4]
    if float(alpha.max()) <= 0.0:
        return
    dr, sr = da[:, :, :3], sa[:, :, :3]
    if mode == "multiply":
        br = dr * sr
    elif mode == "screen":
        br = 1.0 - (1.0 - dr) * (1.0 - sr)
    elif mode == "add":
        br = np.clip(dr + sr, 0.0, 1.0)
    elif mode == "darken":
        br = np.minimum(dr, sr)
    elif mode == "lighten":
        br = np.maximum(dr, sr)
    elif mode == "overlay":
        br = np.where(dr < 0.5, 2.0 * dr * sr, 1.0 - 2.0 * (1.0 - dr) * (1.0 - sr))
    else:
        br = sr
    out_rgb = dr * (1.0 - alpha) + br * alpha
    out_a = np.clip(da[:, :, 3:4] + alpha * (1.0 - da[:, :, 3:4]), 0.0, 1.0)
    merged = np.concatenate([out_rgb, out_a], axis=2)
    dst.paste(Image.fromarray(np.clip(merged * 255.0, 0, 255).astype(np.uint8), mode="RGBA"))


def make_gradient_img(W: int, H: int, grad: dict[str, Any], opacity: float = 1.0) -> Image.Image:
    stops = sorted(grad.get("stops") or [{"at": 0, "color": "#06121F"}, {"at": 1, "color": "#0D2438"}], key=lambda s: float(s["at"]))
    kind = grad.get("kind", "linear")
    if kind == "radial":
        xx = (np.arange(W, dtype=np.float32)[None, :] - W * 0.5) / max(W * 0.55, 1.0)
        yy = (np.arange(H, dtype=np.float32)[:, None] - H * 0.42) / max(H * 0.55, 1.0)
        t = np.clip(np.sqrt(xx * xx + yy * yy), 0.0, 1.0)
    else:
        ang = math.radians(float(grad.get("angle", 135.0)))
        dx, dy = math.cos(ang), math.sin(ang)
        xx = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
        yy = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
        raw = xx * dx + yy * dy
        lo, hi = float(raw.min()), float(raw.max())
        t = (raw - lo) / max(1e-6, hi - lo)
    gshift = float(grad.get("shift", 0.0))
    if abs(gshift) > 1e-4:
        t = (t + gshift) % 1.0
    arr = np.zeros((H, W, 4), dtype=np.float32)
    pos_list = [float(s["at"]) for s in stops]
    col_list = [np.array(hex_to_rgba(s["color"]), dtype=np.float32) for s in stops]
    for c in range(4):
        arr[:, :, c] = np.interp(t, pos_list, [col[c] for col in col_list])
    arr[:, :, 3] *= opacity
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGBA")


def draw_clean_card(img: Image.Image, box: tuple[int, int, int, int], radius: int, fill: tuple[int, int, int, int], border: tuple[int, int, int, int] | None, stroke_w: int = 3, hdr_h: int = 0, hdr_fill: tuple[int, int, int, int] | None = None, shadow_spec: dict[str, Any] | None = None, opacity: float = 1.0) -> None:
    """Draw a rounded card with Gaussian drop shadow, clipped header bar, and outer border stroked LAST."""
    x0, y0, x1, y1 = int(box[0]), int(box[1]), int(box[2]), int(box[3])
    cw, ch = max(2, x1 - x0), max(2, y1 - y0)

    # Real Gaussian-blurred shadow
    sx, sy, sblur, scol = 6, 16, 22, (0, 0, 0, int(125 * opacity))
    if shadow_spec:
        sx = int(shadow_spec.get("x", 0))
        sy = int(shadow_spec.get("y", 14))
        sblur = max(0, int(shadow_spec.get("blur", 24)))
        scol = hex_to_rgba(shadow_spec.get("color", "rgba(0,0,0,0.48)"), opacity)
    if sblur > 0:
        pad = sblur * 2 + 8
        sh = Image.new("RGBA", (cw + pad * 2, ch + pad * 2), (0, 0, 0, 0))
        ImageDraw.Draw(sh).rounded_rectangle((pad, pad, pad + cw, pad + ch), radius=radius, fill=scol)
        sh = sh.filter(ImageFilter.GaussianBlur(radius=sblur))
        img.alpha_composite(sh, dest=(x0 + sx - pad, y0 + sy - pad))

    # Card surface with header cleanly clipped inside the rounded mask
    card = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    cd = ImageDraw.Draw(card)
    cd.rounded_rectangle((0, 0, cw - 1, ch - 1), radius=radius, fill=fill)
    if hdr_h > 0 and hdr_fill is not None:
        hdr_layer = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        hd = ImageDraw.Draw(hdr_layer)
        hd.rectangle((0, 0, cw, hdr_h), fill=hdr_fill)
        hd.line((0, hdr_h, cw, hdr_h), fill=border or (40, 65, 95, int(180 * opacity)), width=1)
        mask = Image.new("L", (cw, ch), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, cw - 1, ch - 1), radius=radius, fill=255)
        card.paste(Image.composite(hdr_layer, card, mask), (0, 0))
    # Outer border stroked LAST so all 4 corners wrap seamlessly!
    if border and stroke_w > 0:
        cd.rounded_rectangle((0, 0, cw - 1, ch - 1), radius=radius, outline=border, width=stroke_w)
    img.alpha_composite(card, dest=(x0, y0))


def _resolve_safe_image(asset_src: str, library_dir: str) -> Path | None:
    if not asset_src or ".." in asset_src or asset_src.startswith("/"):
        return None
    base = Path(library_dir).resolve()
    cand = (base / os.path.basename(asset_src)).resolve()
    if cand.parent == base and cand.is_file():
        return cand
    return None


def _resolve_safe_video(asset_src: str, library_dir: str) -> Path | None:
    if not asset_src or ".." in asset_src or asset_src.startswith("/"):
        return None
    base = Path(library_dir).resolve()
    cand = (base / os.path.basename(asset_src)).resolve()
    if cand.parent == base and cand.is_file():
        return cand
    return None


_VIDEO_DUR_CACHE: dict[str, float] = {}


def _probe_video_duration(video_path: Path) -> float:
    key = str(video_path)
    if key in _VIDEO_DUR_CACHE:
        return _VIDEO_DUR_CACHE[key]
    dur = 6.0
    try:
        out = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", key],
            capture_output=True, text=True, timeout=15,
        )
        val = float((out.stdout or "").strip())
        if val > 0.05:
            dur = val
    except Exception:
        pass
    _VIDEO_DUR_CACHE[key] = dur
    return dur


class _VideoClipReader:
    """Muted streaming FFmpeg rawvideo decoder with seamless looping & last-frame hold."""

    def __init__(self, path: Path, width: int, height: int, fps: int) -> None:
        self.path = path
        self.width = max(2, int(width) + (int(width) % 2))
        self.height = max(2, int(height) + (int(height) % 2))
        self.fps = max(1, int(fps))
        self.duration_s = _probe_video_duration(path)
        self.frame_bytes = self.width * self.height * 3
        self.proc: subprocess.Popen[bytes] | None = None
        self.next_frame = 0
        self.last_img: Image.Image | None = None

    def _open_at(self, frame_idx: int) -> None:
        self.close()
        seek_s = (max(0, int(frame_idx)) / float(self.fps)) % max(0.05, self.duration_s)
        cmd = [FFMPEG, "-v", "error", "-stream_loop", "-1"]
        if seek_s > 0.01:
            cmd += ["-ss", f"{seek_s:.4f}"]
        cmd += [
            "-i", str(self.path),
            "-an",
            "-vf", f"fps={self.fps},scale={self.width}:{self.height}:force_original_aspect_ratio=increase,crop={self.width}:{self.height}",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ]
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=self.frame_bytes * 2)
        self.next_frame = max(0, int(frame_idx))

    def _read_exact(self) -> bytes | None:
        if self.proc is None or self.proc.stdout is None:
            return None
        need = self.frame_bytes
        buf = bytearray()
        while len(buf) < need:
            chunk = self.proc.stdout.read(need - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    def get_frame(self, frame_idx: int) -> Image.Image | None:
        target = max(0, int(frame_idx))
        if target == self.next_frame - 1 and self.last_img is not None:
            return self.last_img.copy()
        if self.proc is None or target < self.next_frame or (target - self.next_frame) > 12:
            self._open_at(target)
        raw = None
        while self.next_frame <= target:
            raw = self._read_exact()
            if raw is None:
                break
            self.next_frame += 1
        if raw is not None:
            self.last_img = Image.frombytes("RGB", (self.width, self.height), raw).convert("RGBA")
        return self.last_img.copy() if self.last_img is not None else None

    def close(self) -> None:
        if self.proc is not None:
            try:
                if self.proc.stdout:
                    self.proc.stdout.close()
            except Exception:
                pass
            try:
                self.proc.terminate()
                self.proc.wait(timeout=2)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None


_VIDEO_READERS: dict[tuple[str, int, int, int], _VideoClipReader] = {}


def _get_video_frame(video_path: Path, frame_idx: int, width: int, height: int, fps: int) -> Image.Image | None:
    tw = max(2, int(width) + (int(width) % 2))
    th = max(2, int(height) + (int(height) % 2))
    key = (str(video_path), tw, th, max(1, int(fps)))
    reader = _VIDEO_READERS.get(key)
    if reader is None:
        while len(_VIDEO_READERS) >= 2:
            old_k = next(iter(_VIDEO_READERS))
            _VIDEO_READERS.pop(old_k).close()
        reader = _VideoClipReader(video_path, tw, th, fps)
        _VIDEO_READERS[key] = reader
    return reader.get_frame(frame_idx)


def close_video_decoders() -> None:
    for k in list(_VIDEO_READERS.keys()):
        try:
            _VIDEO_READERS.pop(k).close()
        except Exception:
            pass


def _extract_video_frames(mp4_path: str, W: int, H: int, fps: int, out_dir: Path) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        FFMPEG, "-v", "error", "-y",
        "-i", str(mp4_path),
        "-vf", f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,fps={fps}",
        str(out_dir / "p_%06d.png"),
    ], check=True)
    return sorted(out_dir.glob("p_*.png"))


# ---------------------------------------------------------------------------
# Layer State Evaluation (Keyframes + Parenting + Motion Path + Procedural + Constraints)
# ---------------------------------------------------------------------------

def evaluate_scene_layers(scene: dict[str, Any], local_frame: float, fps: float, audio_env: list[float] | None = None, global_frame: int | None = None, _skip_anchors: bool = False) -> dict[str, dict[str, float]]:
    states: dict[str, dict[str, float]] = {}
    layer_map = {ly["layer_id"]: ly for ly in scene.get("layers", [])}

    for ly in scene.get("layers", []):
        tr = dict(ly.get("transform") or {})
        kfs = ly.get("keyframes") or {}
        st = {
            "x": float(eval_track(kfs.get("transform.x") or kfs.get("x"), local_frame, tr.get("x", 0.0))),
            "y": float(eval_track(kfs.get("transform.y") or kfs.get("y"), local_frame, tr.get("y", 0.0))),
            "z": float(eval_track(kfs.get("transform.z") or kfs.get("z"), local_frame, tr.get("z", 0.0))),
            "scale_x": float(eval_track(kfs.get("transform.scale_x") or kfs.get("scale_x"), local_frame, tr.get("scale_x", 1.0))),
            "scale_y": float(eval_track(kfs.get("transform.scale_y") or kfs.get("scale_y"), local_frame, tr.get("scale_y", 1.0))),
            "rotation_z": float(eval_track(kfs.get("transform.rotation_z") or kfs.get("rotation_z"), local_frame, tr.get("rotation_z", 0.0))),
            "rotation_x": float(eval_track(kfs.get("transform.rotation_x") or kfs.get("rotation_x"), local_frame, tr.get("rotation_x", 0.0))),
            "rotation_y": float(eval_track(kfs.get("transform.rotation_y") or kfs.get("rotation_y"), local_frame, tr.get("rotation_y", 0.0))),
            "perspective_px": float(eval_track(kfs.get("transform.perspective_px") or kfs.get("perspective_px"), local_frame, tr.get("perspective_px", 1200.0))),
            "sheen_pos": float(eval_track(kfs.get("sheen.position"), local_frame, (ly.get("sheen") or {}).get("position", 0.5))),
            "opacity": max(0.0, min(1.0, float(eval_track(kfs.get("opacity"), local_frame, ly.get("opacity", 1.0))))),
            "width": float(eval_track(kfs.get("width"), local_frame, ly.get("width") or 0.0)),
            "height": float(eval_track(kfs.get("height"), local_frame, ly.get("height") or 0.0)),
        }
        if ly.get("motion_path"):
            mp_spec = dict(ly["motion_path"])
            src_box = None
            tgt_box = None
            if not _skip_anchors and (mp_spec.get("source_anchor") or mp_spec.get("target_anchor")):
                if mp_spec.get("source_anchor"):
                    src_box = resolve_phrase_anchor_screen_box(
                        scene, mp_spec["source_anchor"], layer_map, local_frame, fps,
                        evaluate_scene_layers, get_font, wrap_lines, has_devanagari,
                    )
                if mp_spec.get("target_anchor"):
                    tgt_box = resolve_phrase_anchor_screen_box(
                        scene, mp_spec["target_anchor"], layer_map, local_frame, fps,
                        evaluate_scene_layers, get_font, wrap_lines, has_devanagari,
                    )
                raw_pts = list(mp_spec.get("points") or [])
                p0 = [src_box["x"], src_box["y"], 0.0] if src_box else (list(raw_pts[0]) if raw_pts else [st["x"], st["y"], st["z"]])
                p1 = [tgt_box["x"], tgt_box["y"], 0.0] if tgt_box else (list(raw_pts[-1]) if raw_pts else [st["x"], st["y"], st["z"]])
                if len(raw_pts) >= 4:
                    mp_spec["points"] = [p0, list(raw_pts[1]), list(raw_pts[2]), p1]
                elif len(raw_pts) == 3:
                    mp_spec["points"] = [p0, list(raw_pts[1]), p1]
                else:
                    arc_off = mp_spec.get("arc_offset") or [0.0, -140.0]
                    ax, ay = float(arc_off[0]), float(arc_off[1])
                    c1 = [p0[0] + (p1[0] - p0[0]) * 0.25 + ax, p0[1] + (p1[1] - p0[1]) * 0.25 + ay, 0.0]
                    c2 = [p0[0] + (p1[0] - p0[0]) * 0.75 + ax, p0[1] + (p1[1] - p0[1]) * 0.75 + ay, 0.0]
                    mp_spec["points"] = [p0, c1, c2, p1]
                mp_spec["mode"] = "bezier"
            mx, my, mz, tang = eval_motion_path(mp_spec, local_frame)
            st["x"], st["y"], st["z"] = mx, my, mz
            if tang is not None:
                st["rotation_z"] = tang + float(mp_spec.get("orient_offset_deg") or ly.get("orient_offset_deg") or 0.0)
            elif ly.get("follow_path_orient") and mp_spec.get("points"):
                mp_o = dict(mp_spec)
                mp_o["follow_tangent"] = True
                _, _, _, tang_o = eval_motion_path(mp_o, local_frame)
                if tang_o is not None:
                    st["rotation_z"] = tang_o + float(mp_spec.get("orient_offset_deg") or ly.get("orient_offset_deg") or 0.0)
            if mp_spec.get("match_typography", True) and (src_box or tgt_box):
                sf_m = float(mp_spec.get("start_frame", 0))
                ef_m = float(mp_spec.get("end_frame", sf_m + 1))
                u_m = max(0.0, min(1.0, (local_frame - sf_m) / max(1e-6, ef_m - sf_m)))
                t_m = apply_easing(u_m, mp_spec.get("easing"))
                b0 = src_box or tgt_box
                b1 = tgt_box or src_box
                st["width"] = b0["width"] + (b1["width"] - b0["width"]) * t_m
                st["height"] = b0["height"] + (b1["height"] - b0["height"]) * t_m
                st["resolved_font_size"] = b0["font_size"] + (b1["font_size"] - b0["font_size"]) * t_m
                st["exact_box"] = 1.0
        if ly.get("procedural"):
            apply_procedural(st, ly["procedural"], local_frame, fps)
        st["glow_boost"] = 1.0
        st["sheen_boost"] = 0.0
        ar = ly.get("audio_reactive")
        if ar and ar.get("enabled") and audio_env:
            band_name = str(ar.get("band", "rms"))
            if isinstance(audio_env, dict):
                env_series = audio_env.get(band_name) or audio_env.get("rms") or []
            else:
                env_series = audio_env
            if env_series:
                gf_idx = int(round(global_frame if global_frame is not None else local_frame))
                gf_idx = max(0, min(len(env_series) - 1, gf_idx))
                raw_amp = float(env_series[gf_idx])
                sm = float(ar.get("smoothing", 0.35))
                if sm > 0.01 and gf_idx > 0:
                    prev_amp = float(env_series[gf_idx - 1])
                    raw_amp = prev_amp * sm + raw_amp * (1.0 - sm)
            else:
                raw_amp = 0.0
            gain = float(ar.get("gain", 1.0))
            lo = float(ar.get("min_val", 0.0))
            hi = float(ar.get("max_val", 1.0))
            val = lo + (hi - lo) * max(0.0, min(1.0, raw_amp * gain))
            prop = ar.get("property", "scale")
            if prop == "scale":
                sc_f = max(0.1, 1.0 + val * 0.25)
                st["scale_x"] *= sc_f
                st["scale_y"] *= sc_f
            elif prop == "opacity":
                st["opacity"] = max(0.0, min(1.0, st["opacity"] * max(0.05, min(1.0, val))))
            elif prop == "y":
                st["y"] -= val * 28.0
            elif prop == "rotation_z":
                st["rotation_z"] += val * 18.0
            elif prop == "glow":
                st["glow_boost"] = 1.0 + val * 1.8
            elif prop == "sheen":
                st["sheen_boost"] = val * 0.85
            elif prop == "wave_amp":
                ps0 = ly.get("procedural_shape") or {}
                base_a = float(ps0.get("wave_amp") if ps0.get("wave_amp") is not None else (float(st.get("height", 120.0)) * 0.3))
                st["audio_wave_amp"] = base_a * (0.35 + val * 1.65)
            elif prop == "arc_end":
                ps0 = ly.get("procedural_shape") or {}
                a0 = float(ps0.get("start_angle_deg") or 0.0)
                base_span = max(30.0, float(ps0.get("end_angle_deg") or 270.0) - a0)
                st["audio_arc_end"] = a0 + max(18.0, base_span * (0.28 + val * 0.95))
            if isinstance(audio_env, dict) and audio_env.get("bands"):
                b_series = audio_env["bands"]
                gf_bi = max(0, min(len(b_series) - 1, int(round(global_frame if global_frame is not None else local_frame))))
                st["_audio_bands"] = list(b_series[gf_bi])
            thr = float((ly.get("particles") or {}).get("audio_burst_threshold") or 0.0)
            st["audio_burst"] = max(0.0, val - thr) if raw_amp >= thr else 0.0
        states[ly["layer_id"]] = st

    # Parenting inheritance (iterative topological resolution, cycle-safe)
    resolved: dict[str, dict[str, float]] = {}

    def _resolve(lid: str, seen: set[str]) -> dict[str, float]:
        if lid in resolved:
            return resolved[lid]
        st = dict(states[lid])
        pid = (layer_map.get(lid) or {}).get("parent_id")
        if pid and pid in states and pid not in seen:
            seen.add(lid)
            pst = _resolve(pid, seen)
            ang = math.radians(pst["rotation_z"])
            ca, sa = math.cos(ang), math.sin(ang)
            rx = st["x"] * pst["scale_x"]
            ry = st["y"] * pst["scale_y"]
            st["x"] = pst["x"] + rx * ca - ry * sa
            st["y"] = pst["y"] + rx * sa + ry * ca
            st["z"] += pst["z"]
            st["scale_x"] *= pst["scale_x"]
            st["scale_y"] *= pst["scale_y"]
            st["rotation_z"] += pst["rotation_z"]
            st["opacity"] *= pst["opacity"]
        resolved[lid] = st
        return st

    for lid in list(states.keys()):
        _resolve(lid, set())

    # Declarative constraints
    for c in scene.get("constraints") or []:
        ctype = c.get("type")
        src, tgt = c.get("source_id"), c.get("target_id")
        if src not in resolved or tgt not in resolved:
            continue
        off = c.get("offset") or [0.0, 0.0, 0.0]
        if ctype in ("attach_label", "follow_object", "shared_continuity"):
            resolved[src]["x"] = resolved[tgt]["x"] + float(off[0])
            resolved[src]["y"] = resolved[tgt]["y"] + float(off[1])
        elif ctype == "maintain_spacing":
            sp = float(c.get("spacing", 24.0))
            resolved[src]["x"] = resolved[tgt]["x"] + resolved[tgt]["width"] + sp + float(off[0])
        elif ctype == "align_group":
            al = c.get("alignment", "center")
            if al == "left":
                resolved[src]["x"] = resolved[tgt]["x"]
            elif al == "top":
                resolved[src]["y"] = resolved[tgt]["y"]
            elif al == "center":
                resolved[src]["x"] = resolved[tgt]["x"] + (resolved[tgt]["width"] - resolved[src]["width"]) * 0.5
            elif al == "middle":
                resolved[src]["y"] = resolved[tgt]["y"] + (resolved[tgt]["height"] - resolved[src]["height"]) * 0.5

    # Auto-layout stack reflow (optional)
    apply_layout_stacks(scene, resolved)

    # 2.5D parallax & deterministic handheld camera shake (2D/hybrid scenes)
    cam = scene.get("camera") or {}
    if scene.get("renderer", "2d") == "2d":
        pstr = float(cam.get("parallax_strength", 0.0))
        if pstr > 0.001:
            ckfs = cam.get("keyframes") or {}
            cpos = eval_track(ckfs.get("pos"), local_frame, cam.get("pos") or [0, 0, 5])
            cx_off = float(cpos[0]) if isinstance(cpos, (list, tuple)) and len(cpos) >= 2 else 0.0
            cy_off = float(cpos[1]) if isinstance(cpos, (list, tuple)) and len(cpos) >= 2 else 0.0
            for lid, st in resolved.items():
                lobj = layer_map.get(lid) or {}
                if lobj.get("type") in ("background", "gradient"):
                    continue
                depth = float(lobj.get("z_depth", 0.0) or 0.0)
                if abs(depth) <= 0.001:
                    depth = float(st.get("z", 0.0))
                if abs(depth) > 0.001:
                    st["x"] -= cx_off * depth * pstr * 40.0
                    st["y"] -= cy_off * depth * pstr * 40.0
        hh = cam.get("handheld_shake") or {}
        if hh.get("enabled"):
            amp = float(hh.get("amplitude_px", 6.0))
            freq = float(hh.get("frequency_hz", 1.8))
            seed = int(hh.get("seed", 7))
            tt = (float(local_frame) / max(1.0, float(fps))) * freq
            sx = deterministic_noise_1d(tt, seed) * amp
            sy = deterministic_noise_1d(tt + 11.7, seed + 31) * amp
            for lid, st in resolved.items():
                if (layer_map.get(lid) or {}).get("type") not in ("background", "gradient"):
                    st["x"] += sx
                    st["y"] += sy

    return resolved


# ---------------------------------------------------------------------------
# Layer Rendering (ALL 16 UI Primitives + Core Types)
# ---------------------------------------------------------------------------

def _apply_comp_params(obj: Any, params: dict[str, Any]) -> Any:
    if isinstance(obj, str):
        m_exact = re.fullmatch(r"\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}", obj.strip())
        if m_exact and m_exact.group(1) in params:
            return params[m_exact.group(1)]
        if "{{" in obj:
            def _rep(match: re.Match[str]) -> str:
                key = match.group(1)
                return str(params[key]) if key in params else match.group(0)
            return re.sub(r"\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}", _rep, obj)
        return obj
    if isinstance(obj, list):
        return [_apply_comp_params(item, params) for item in obj]
    if isinstance(obj, dict):
        return {k: _apply_comp_params(v, params) for k, v in obj.items()}
    return obj


def _deep_merge_override(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge_override(out[k], v)
        else:
            out[k] = v
    return out


def _instantiate_composition(comp: dict[str, Any], cref: dict[str, Any]) -> dict[str, Any]:
    merged_params: dict[str, Any] = {}
    pschema = comp.get("params_schema") or {}
    if isinstance(pschema, dict):
        for k, meta in pschema.items():
            if isinstance(meta, dict) and "default" in meta:
                merged_params[k] = meta["default"]
            elif not isinstance(meta, dict):
                merged_params[k] = meta
    if isinstance(cref.get("params"), dict):
        merged_params.update(cref["params"])
    inst = json.loads(json.dumps(comp))
    if merged_params:
        inst = _apply_comp_params(inst, merged_params)
    overrides = cref.get("layer_overrides") or {}
    if isinstance(overrides, dict) and overrides:
        new_layers = []
        for ly in inst.get("layers") or []:
            lid = ly.get("layer_id")
            if lid in overrides and isinstance(overrides[lid], dict):
                new_layers.append(_deep_merge_override(ly, overrides[lid]))
            else:
                new_layers.append(ly)
        inst["layers"] = new_layers
    return inst


def render_layer_to_rgba(
    layer: dict[str, Any],
    st: dict[str, float],
    local_frame: int,
    global_frame: int,
    W: int,
    H: int,
    fps: int,
    qc_stats: dict[str, Any],
    library_dir: str,
    nested_comps: dict[str, dict[str, Any]],
    all_states: dict[str, dict[str, float]],
    plate_frames: list[Path] | None = None,
    all_layers: dict[str, dict[str, Any]] | None = None,
) -> Image.Image | None:
    if not layer.get("visible", True):
        return None
    if local_frame < int(layer.get("start_frame", 0)) or local_frame >= int(layer.get("end_frame", 10**9)):
        return None
    opacity = max(0.0, min(1.0, st["opacity"]))
    if opacity <= 0.005:
        return None

    x, y = st["x"], st["y"]
    sx, sy = st["scale_x"], st["scale_y"]
    w, h = st["width"] * sx, st["height"] * sy
    rot_z = st["rotation_z"]
    kfs = layer.get("keyframes") or {}
    ltype = layer.get("type")
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(canvas)
    shadow_spec = layer.get("shadow")

    if ltype == "gradient":
        g_spec = dict(layer.get("gradient") or {})
        if "gradient_angle" in kfs:
            g_spec["angle"] = float(eval_track(kfs.get("gradient_angle"), local_frame, g_spec.get("angle", 135.0)))
        if "gradient_shift" in kfs:
            g_spec["shift"] = float(eval_track(kfs.get("gradient_shift"), local_frame, 0.0))
        gw_f = float(w or 0) * float(st.get("scale_x", 1.0))
        gh_f = float(h or 0) * float(st.get("scale_y", 1.0))
        is_bounded = gw_f > 1 and gh_f > 1 and (abs(float(x)) > 0.5 or abs(float(y)) > 0.5 or gw_f < W - 0.5 or gh_f < H - 0.5)
        if is_bounded:
            g = make_gradient_img(max(2, int(round(gw_f))), max(2, int(round(gh_f))), g_spec, opacity)
            canvas.alpha_composite(g, dest=(int(round(x)), int(round(y))))
        else:
            g = make_gradient_img(W, H, g_spec, opacity)
            canvas.alpha_composite(g)

    elif ltype == "background":
        col = hex_to_rgba(layer.get("fill") or layer.get("color") or "#06121F", opacity)
        canvas.paste(Image.new("RGBA", (W, H), col))

    elif ltype == "plate_3d" or (ltype == "video" and plate_frames):
        if plate_frames:
            offset = int((layer.get("plate_ref") or {}).get("frame_offset", 0))
            pidx = min(len(plate_frames) - 1, max(0, local_frame + offset))
            pimg = Image.open(plate_frames[pidx]).convert("RGBA")
            if pimg.size != (W, H):
                pimg = pimg.resize((W, H), Image.Resampling.LANCZOS)
            if opacity < 0.999:
                a = pimg.getchannel("A").point(lambda v: int(v * opacity))
                pimg.putalpha(a)
            canvas.alpha_composite(pimg)

    elif ltype == "video":
        vpath = _resolve_safe_video(str(layer.get("asset_src") or ""), library_dir)
        if vpath is not None:
            tw, th = max(2, int(w or W)), max(2, int(h or H))
            vim = _get_video_frame(vpath, local_frame, tw, th, fps)
            if vim is not None:
                if vim.size != (tw, th):
                    vim = vim.resize((tw, th), Image.Resampling.LANCZOS)
                rad = int(layer.get("corner_radius") or 0)
                if rad > 0:
                    m = Image.new("L", (tw, th), 0)
                    ImageDraw.Draw(m).rounded_rectangle((0, 0, tw - 1, th - 1), radius=rad, fill=255)
                    vim.putalpha(ImageChops.multiply(vim.getchannel("A"), m))
                if opacity < 0.999:
                    vim.putalpha(vim.getchannel("A").point(lambda v: int(v * opacity)))
                canvas.alpha_composite(vim, dest=(int(x), int(y)))

    elif ltype == "image":
        ipath = _resolve_safe_image(str(layer.get("asset_src") or ""), library_dir)
        if ipath:
            im = Image.open(ipath).convert("RGBA")
            tw, th = max(1, int(w or im.width)), max(1, int(h or im.height))
            im = im.resize((tw, th), Image.Resampling.LANCZOS)
            rad = int(layer.get("corner_radius") or 0)
            if rad > 0:
                m = Image.new("L", (tw, th), 0)
                ImageDraw.Draw(m).rounded_rectangle((0, 0, tw - 1, th - 1), radius=rad, fill=255)
                im.putalpha(ImageChops.multiply(im.getchannel("A"), m))
            if opacity < 0.999:
                im.putalpha(im.getchannel("A").point(lambda v: int(v * opacity)))
            canvas.alpha_composite(im, dest=(int(x), int(y)))

    elif ltype == "shape":
        sk = layer.get("shape_kind") or "rounded_rect"
        rad = int(layer.get("corner_radius") or 0)
        fill = hex_to_rgba(layer.get("fill") or "#10283F", opacity) if layer.get("fill", "#10283F") else None
        stroke = hex_to_rgba(layer.get("stroke"), opacity) if layer.get("stroke") else None
        sw = int(layer.get("stroke_width") or 2)
        pspec = layer.get("procedural_shape")
        if pspec:
            tspec = layer.get("trim_path") or {}
            tvals = None
            _ks_ts = _kf_get(kfs, "trim_start", "trim_path.start")
            _ks_te = _kf_get(kfs, "trim_end", "trim_path.end")
            _ks_to = _kf_get(kfs, "trim_offset", "trim_path.offset")
            if tspec or _ks_ts or _ks_te or _ks_to:
                tvals = (
                    float(eval_track(_ks_ts, local_frame, tspec.get("start", 0.0))),
                    float(eval_track(_ks_te, local_frame, tspec.get("end", 1.0))),
                    float(eval_track(_ks_to, local_frame, tspec.get("offset", 0.0))),
                )
            arc_ov = float(eval_track(kfs.get("arc_end"), local_frame, pspec.get("end_angle_deg", 270.0))) if "arc_end" in kfs else st.get("audio_arc_end")
            wph_ov = float(eval_track(kfs.get("wave_phase"), local_frame, pspec.get("wave_phase", 0.0))) if "wave_phase" in kfs else None
            wamp_ov = st.get("audio_wave_amp")
            if wph_ov is None and (layer.get("audio_reactive") or {}).get("enabled") and pspec.get("kind") == "wave":
                wph_ov = float(local_frame) * 0.14
            abands = st.get("_audio_bands")
            render_procedural_shape_rgba(
                od, pspec, x, y, w, h, fill, stroke, sw,
                arc_end_override=arc_ov, wave_phase_override=wph_ov,
                trim_spec=tspec, trim_vals=tvals,
                audio_bands=abands, wave_amp_override=wamp_ov,
            )
        elif sk == "ellipse":
            od.ellipse((x, y, x + w, y + h), fill=fill, outline=stroke, width=sw)
        elif sk == "line":
            od.line((x, y, x + w, y + h), fill=stroke or fill or (94, 240, 210, 255), width=max(1, sw))
        elif sk == "polygon":
            cx, cy = x + w * 0.5, y + h * 0.5
            pts = [(cx + math.cos(2 * math.pi * k / 6 - math.pi / 2) * w * 0.5, cy + math.sin(2 * math.pi * k / 6 - math.pi / 2) * h * 0.5) for k in range(6)]
            mp_tgt = layer.get("morph_points")
            if mp_tgt and len(mp_tgt) >= 3:
                mp_prog = max(0.0, min(1.0, float(eval_track(kfs.get("morph_progress"), local_frame, 0.0))))
                tgt_pts = [(x + float(pt[0]) * w, y + float(pt[1]) * h) if (abs(float(pt[0])) <= 1.5 and abs(float(pt[1])) <= 1.5) else (x + float(pt[0]) * sx, y + float(pt[1]) * sy) for pt in mp_tgt]
                n_res = max(len(pts), len(tgt_pts), 24)
                a_r = resample_polyline(pts + [pts[0]], n_res)
                b_r = resample_polyline(tgt_pts + [tgt_pts[0]], n_res)
                pts = [(a_r[i][0] + (b_r[i][0] - a_r[i][0]) * mp_prog, a_r[i][1] + (b_r[i][1] - a_r[i][1]) * mp_prog) for i in range(n_res)]
            od.polygon(pts, fill=fill, outline=stroke)
        elif sk == "arrow":
            x2, y2 = x + w, y + h
            col = stroke or fill or (94, 240, 210, 255)
            od.line((x, y, x2, y2), fill=col, width=max(2, sw))
            ang = math.atan2(y2 - y, x2 - x)
            ah = 20.0
            od.polygon([
                (x2, y2),
                (x2 - ah * math.cos(ang - 0.45), y2 - ah * math.sin(ang - 0.45)),
                (x2 - ah * math.cos(ang + 0.45), y2 - ah * math.sin(ang + 0.45)),
            ], fill=col)
        elif sk == "path" and layer.get("svg_path"):
            for sp in parse_svg_path_points(layer["svg_path"]):
                shifted = [(px + x, py + y) for px, py in sp]
                if len(shifted) >= 2:
                    od.line(shifted, fill=stroke or fill or (94, 240, 210, 255), width=max(2, sw), joint="curve")
        elif sk == "rect":
            od.rectangle((x, y, x + w, y + h), fill=fill, outline=stroke, width=sw)
        else:
            od.rounded_rectangle((x, y, x + w, y + h), radius=rad, fill=fill, outline=stroke, width=sw)

    elif ltype in ("svg_graphic", "vector_path"):
        prog = max(0.0, min(1.0, float(eval_track(kfs.get("stroke_progress"), local_frame, (layer.get("ui_props") or {}).get("stroke_progress", 1.0)))))
        stroke = hex_to_rgba(layer.get("stroke") or layer.get("color") or "#5EF0D2", opacity)
        fill = hex_to_rgba(layer.get("fill"), opacity) if layer.get("fill") else None
        sw = max(2, int(layer.get("stroke_width") or 4))
        d_str = layer.get("svg_path") or (layer.get("ui_props") or {}).get("d") or ""
        mp_tgt = layer.get("morph_points")
        mp_prog = max(0.0, min(1.0, float(eval_track(kfs.get("morph_progress"), local_frame, 0.0)))) if mp_tgt else 0.0
        for sp in parse_svg_path_points(d_str):
            pts = [(px * sx + x, py * sy + y) for px, py in sp]
            if mp_tgt and len(mp_tgt) >= 3 and len(pts) >= 2 and mp_prog > 0.0:
                tgt_pts = [(x + float(pt[0]) * sx, y + float(pt[1]) * sy) for pt in mp_tgt]
                n_res = max(len(pts), len(tgt_pts), 24)
                a_r = resample_polyline(pts, n_res)
                b_r = resample_polyline(tgt_pts, n_res)
                pts = [(a_r[i][0] + (b_r[i][0] - a_r[i][0]) * mp_prog, a_r[i][1] + (b_r[i][1] - a_r[i][1]) * mp_prog) for i in range(n_res)]
            if fill and len(pts) >= 3 and prog >= 0.99:
                od.polygon(pts, fill=fill)
            tspec = layer.get("trim_path") or {}
            _ks_ts = _kf_get(kfs, "trim_start", "trim_path.start")
            _ks_te = _kf_get(kfs, "trim_end", "trim_path.end")
            _ks_to = _kf_get(kfs, "trim_offset", "trim_path.offset")
            _ks_do = _kf_get(kfs, "dash_offset", "trim_path.dash_offset")
            has_trim = bool(tspec) or bool(_ks_ts) or bool(_ks_te) or bool(_ks_to)
            if has_trim and not layer.get("route_style"):
                t_s = float(eval_track(_ks_ts, local_frame, tspec.get("start", 0.0)))
                t_e = float(eval_track(_ks_te, local_frame, tspec.get("end", prog)))
                t_o = float(eval_track(_ks_to, local_frame, tspec.get("offset", 0.0)))
                d_off = float(eval_track(_ks_do, local_frame, tspec.get("dash_offset") or 0.0))
                for seg in slice_polyline_trim(pts, t_s, t_e, t_o):
                    draw_dashed_polyline(od, seg, stroke, sw, tspec.get("dash_array"), d_off)
            else:
                vis = truncate_polyline(pts, prog)
                if len(vis) >= 2:
                    if layer.get("route_style"):
                        draw_route_polyline(canvas, vis, stroke, sw, layer["route_style"], opacity, hex_to_rgba, local_frame, kfs, eval_track)
                    else:
                        draw_dashed_polyline(od, vis, stroke, sw, tspec.get("dash_array"), float(tspec.get("dash_offset") or 0.0))

    elif ltype == "map_geo":
        mspec = layer.get("map_geo") or {}
        rt_prog = float(eval_track(kfs.get("route_progress"), local_frame, mspec.get("route_progress", 1.0)))
        d_off = float(eval_track(kfs.get("dash_offset"), local_frame, local_frame * 2.4))
        map_im = render_map_geo_rgba(
            W, H, mspec, opacity, rt_prog, d_off,
            hex_to_rgba, get_font, has_devanagari, draw_text_mixed_script,
        )
        canvas.alpha_composite(map_im)
    elif ltype == "particles":
        pc = layer.get("particles") or {}
        a_burst = float(st.get("audio_burst", 0.0))
        simulate_particles_at_frame(canvas, pc, global_frame, W, H, opacity, hex_to_rgba, audio_burst=a_burst)

    elif ltype == "composition_ref":
        cref = layer.get("composition_ref") or {}
        comp = nested_comps.get(cref.get("composition_id", ""))
        if comp:
            inst = _instantiate_composition(comp, cref)
            toff = int(cref.get("time_offset_frames", 0))
            cw = max(2, int(round(float(inst.get("width") or w or W))))
            ch = max(2, int(round(float(inst.get("height") or h or H))))
            comp_surf = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
            nl_states = evaluate_scene_layers(inst, local_frame + toff, fps, global_frame=global_frame)
            for nly in sorted(inst.get("layers", []), key=lambda l: int(l.get("z_index", 0))):
                if not nly.get("visible", True):
                    continue
                cf_loc = local_frame + toff
                if cf_loc < int(nly.get("start_frame", 0)) or cf_loc >= int(nly.get("end_frame", 10**9)):
                    continue
                sub = render_layer_to_rgba(nly, nl_states[nly["layer_id"]], cf_loc, global_frame, cw, ch, fps, qc_stats, library_dir, nested_comps, nl_states)
                if sub is not None:
                    comp_surf.alpha_composite(sub)
            tw_f = float(w or 0) * float(st.get("scale_x", 1.0))
            th_f = float(h or 0) * float(st.get("scale_y", 1.0))
            if tw_f > 2 and th_f > 2 and (abs(tw_f - cw) > 1.5 or abs(th_f - ch) > 1.5):
                comp_surf = comp_surf.resize((max(2, int(round(tw_f))), max(2, int(round(th_f)))), Image.Resampling.LANCZOS)
            elif abs(float(st.get("scale_x", 1.0)) - 1.0) > 1e-3 or abs(float(st.get("scale_y", 1.0)) - 1.0) > 1e-3:
                nw = max(2, int(round(cw * float(st.get("scale_x", 1.0)))))
                nh = max(2, int(round(ch * float(st.get("scale_y", 1.0)))))
                comp_surf = comp_surf.resize((nw, nh), Image.Resampling.LANCZOS)
            if opacity < 0.999:
                a_ch = comp_surf.getchannel("A").point(lambda v: int(v * opacity))
                comp_surf.putalpha(a_ch)
            canvas.alpha_composite(comp_surf, dest=(int(round(x)), int(round(y))))

    # -------------------- ALL 16 SaaS UI PRIMITIVES --------------------
    elif ltype in ("ui_email_composer", "ui_research_panel", "ui_browser_window", "ui_dashboard", "ui_notification", "ui_contact_card"):
        ui = layer.get("ui_props") or {}
        rad = int(layer.get("corner_radius") or 32)
        panel_fill = hex_to_rgba(layer.get("fill") or "#0E1A2B", opacity * 0.97)
        border = hex_to_rgba(layer.get("stroke") or "#243A57", opacity)
        hdr_h = int(min(92, max(62, h * 0.13)))
        draw_clean_card(canvas, (int(x), int(y), int(x + w), int(y + h)), rad, panel_fill, border, 3, hdr_h, hex_to_rgba("#16263D", opacity), shadow_spec, opacity)
        od = ImageDraw.Draw(canvas)
        for k, dcol in enumerate(("#FF5F56", "#FFBD2E", "#27C93F")):
            cx, cy_d = int(x + 36 + k * 28), int(y + hdr_h // 2)
            od.ellipse((cx - 8, cy_d - 8, cx + 8, cy_d + 8), fill=hex_to_rgba(dcol, opacity))
        title_txt = str(ui.get("header_title") or layer.get("name") or "")
        hdr_font = get_font(26, 700, has_devanagari(title_txt))
        od.text((int(x + 130), int(y + hdr_h // 2 - 15)), title_txt, font=hdr_font, fill=hex_to_rgba("#DCE8F5", opacity))
        if ui.get("badge"):
            btxt = str(ui["badge"])
            bf = get_font(21, 700)
            bw = od.textbbox((0, 0), btxt, font=bf)[2] + 30
            bx0, by0 = int(x + w - bw - 28), int(y + hdr_h // 2 - 18)
            bc = ui.get("badge_color", "#5EF0D2")
            od.rounded_rectangle((bx0, by0, bx0 + bw, by0 + 36), radius=18, fill=hex_to_rgba(bc, opacity * 0.2), outline=hex_to_rgba(bc, opacity * 0.85), width=2)
            od.text((bx0 + 15, by0 + 6), btxt, font=bf, fill=hex_to_rgba(bc, opacity))
        cy = int(y + hdr_h + 26)
        meta_font = get_font(26, 400)
        if ltype == "ui_email_composer":
            for lbl, val in [("To:", ui.get("to")), ("Subject:", ui.get("subject"))]:
                if val:
                    od.text((int(x + 36), cy), lbl, font=get_font(25, 700), fill=hex_to_rgba("#7EA1C4", opacity))
                    od.text((int(x + 155), cy), str(val), font=meta_font, fill=hex_to_rgba("#EAF2FA", opacity))
                    cy += 48
            od.line((int(x + 32), cy + 4, int(x + w - 32), cy + 4), fill=hex_to_rgba("#243A57", opacity), width=2)
            cy += 28
        if ltype == "ui_browser_window" and ui.get("url"):
            od.rounded_rectangle((int(x + 32), cy, int(x + w - 32), cy + 48), radius=14, fill=hex_to_rgba("#091321", opacity), outline=hex_to_rgba("#2C4766", opacity), width=2)
            od.text((int(x + 54), cy + 10), str(ui["url"]), font=get_font(23, 400), fill=hex_to_rgba("#8EB4D6", opacity))
            cy += 70
        if ltype == "ui_contact_card":
            av = ui.get("avatar_initials", "AC")
            od.ellipse((int(x + 38), cy, int(x + 118), cy + 80), fill=hex_to_rgba("#5EF0D2", opacity * 0.25), outline=hex_to_rgba("#5EF0D2", opacity), width=2)
            od.text((int(x + 58), cy + 22), str(av)[:2], font=get_font(30, 700), fill=hex_to_rgba("#5EF0D2", opacity))
            od.text((int(x + 140), cy + 6), str(ui.get("name", "Contact")), font=get_font(32, 700), fill=hex_to_rgba("#F4F8FC", opacity))
            od.text((int(x + 140), cy + 48), str(ui.get("role", "")), font=get_font(24, 400), fill=hex_to_rgba("#8EB4D6", opacity))
            cy += 102
        if ltype == "ui_dashboard" and ui.get("kpis"):
            kpis = ui["kpis"][:4]
            cw_k = int((w - 76 - (len(kpis) - 1) * 16) / max(1, len(kpis)))
            for ki, kp in enumerate(kpis):
                kx = int(x + 38 + ki * (cw_k + 16))
                od.rounded_rectangle((kx, cy, kx + cw_k, cy + 110), radius=16, fill=hex_to_rgba("#12243B", opacity), outline=hex_to_rgba("#294769", opacity), width=2)
                od.text((kx + 18, cy + 16), str(kp.get("label", "")), font=get_font(20, 400), fill=hex_to_rgba("#8EB4D6", opacity))
                od.text((kx + 18, cy + 48), str(kp.get("value", "")), font=get_font(34, 700), fill=hex_to_rgba(kp.get("color", "#5EF0D2"), opacity))
            cy += 132
        for row in ui.get("rows") or []:
            od.ellipse((int(x + 38), cy + 12, int(x + 50), cy + 24), fill=hex_to_rgba("#5EF0D2", opacity))
            od.text((int(x + 68), cy), str(row), font=get_font(26, 400), fill=hex_to_rgba("#9EC0DD", opacity))
            cy += 46
        body_txt = str(ui.get("body") or ("\n".join(str(x) for x in ui.get("lines")) if ui.get("lines") else "") or layer.get("text") or "")
        if body_txt:
            bsize = int(ui.get("body_font_size") or 36)
            bf = get_font(bsize, int(ui.get("body_weight") or 400), has_devanagari(body_txt))
            lines = wrap_lines(od, body_txt, bf, int(w - 76))
            lh = int(bsize * 1.42)
            hl_phrase = ui.get("highlight_phrase")
            hl_start = ui.get("highlight_start_frame")
            hl_sweep = max(1, int(ui.get("highlight_sweep_frames") or 16))
            hide_until = ui.get("hide_phrase_until_frame")
            slot_outline = bool(ui.get("slot_outline", False))
            line_reveals = {int(lr["line_index"]): lr for lr in (ui.get("line_reveals") or []) if isinstance(lr, dict) and "line_index" in lr}
            for li_idx, ln in enumerate(lines):
                line_op = opacity
                line_dy = 0
                if li_idx in line_reveals:
                    lr_spec = line_reveals[li_idx]
                    lr_sf = int(lr_spec.get("start_frame", 0))
                    lr_ff = max(1, int(lr_spec.get("fade_frames", 10)))
                    if local_frame < lr_sf:
                        cy += lh
                        continue
                    lu = min(1.0, (local_frame - lr_sf) / float(lr_ff))
                    le = apply_easing(lu, {"type": "ease_out"})
                    line_op = opacity * le
                    line_dy = int(round((1.0 - le) * float(lr_spec.get("slide_y_px", 14.0))))
                cy_eff = cy + line_dy
                if hide_until is not None and hl_phrase and hl_phrase in ln and local_frame < int(hide_until):
                    idx_h = ln.index(hl_phrase)
                    pre_txt = ln[:idx_h]
                    post_txt = ln[idx_h + len(hl_phrase):]
                    pre_wh = od.textbbox((0, 0), pre_txt, font=bf)[2] if pre_txt else 0
                    ph_wh = od.textbbox((0, 0), hl_phrase, font=bf)[2]
                    if pre_txt:
                        od.text((int(x + 38), cy_eff), pre_txt, font=bf, fill=hex_to_rgba(ui.get("body_color", "#F4F8FC"), line_op))
                    if slot_outline:
                        od.rounded_rectangle(
                            (int(x + 38 + pre_wh - 6), cy_eff - 4, int(x + 38 + pre_wh + ph_wh + 6), cy_eff + bsize + 10),
                            radius=10,
                            fill=hex_to_rgba(ui.get("highlight_color", "#5EF0D2"), line_op * 0.08),
                            outline=hex_to_rgba(ui.get("highlight_color", "#5EF0D2"), line_op * 0.42),
                            width=2,
                        )
                    if post_txt:
                        od.text((int(x + 38 + pre_wh + ph_wh), cy_eff), post_txt, font=bf, fill=hex_to_rgba(ui.get("body_color", "#F4F8FC"), line_op))
                    cy += lh
                    continue
                if hl_phrase and hl_phrase in ln and hl_start is not None and local_frame >= int(hl_start):
                    idx = ln.index(hl_phrase)
                    pre_w = od.textbbox((0, 0), ln[:idx], font=bf)[2] if idx > 0 else 0
                    ph_w = od.textbbox((0, 0), hl_phrase, font=bf)[2]
                    prog = 1.0 if hl_sweep <= 1 else apply_easing((local_frame - int(hl_start)) / float(hl_sweep), {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})
                    sw_w = int(ph_w * prog)
                    hl_solid = bool(ui.get("highlight_solid", False))
                    od.rounded_rectangle(
                        (int(x + 38 + pre_w - 6), cy_eff - 4, int(x + 38 + pre_w + sw_w + 6), cy_eff + bsize + 10),
                        radius=10,
                        fill=hex_to_rgba(ui.get("highlight_color", "#5EF0D2"), line_op * (0.95 if hl_solid else 0.28)),
                        outline=hex_to_rgba(ui.get("highlight_color", "#5EF0D2"), line_op * 0.92),
                        width=2,
                    )
                od.text((int(x + 38), cy_eff), ln, font=bf, fill=hex_to_rgba(ui.get("body_color", "#F4F8FC"), line_op))
                if ui.get("highlight_solid") and hl_phrase and hl_phrase in ln and hl_start is not None and local_frame >= int(hl_start):
                    idx_s = ln.index(hl_phrase)
                    pre_ws = od.textbbox((0, 0), ln[:idx_s], font=bf)[2] if idx_s > 0 else 0
                    ph_ws = od.textbbox((0, 0), hl_phrase, font=bf)[2]
                    prog_s = 1.0 if hl_sweep <= 1 else apply_easing((local_frame - int(hl_start)) / float(hl_sweep), {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})
                    clip_w_s = max(0, int(round(ph_ws * prog_s)) + 6)
                    if clip_w_s > 0:
                        tmp_hl = Image.new("RGBA", (clip_w_s, bsize + 24), (0, 0, 0, 0))
                        ImageDraw.Draw(tmp_hl).text((0, 6), hl_phrase, font=bf, fill=hex_to_rgba(ui.get("highlight_text_color", "#06121F"), line_op))
                        canvas.alpha_composite(tmp_hl, dest=(int(x + 38 + pre_ws), cy_eff - 6))
                        od = ImageDraw.Draw(canvas)
                st_txt = ui.get("strikethrough_text")
                st_start = ui.get("strikethrough_start_frame")
                st_prog = None
                if st_txt and st_txt in ln:
                    if "strikethrough_progress" in kfs:
                        st_prog = max(0.0, min(1.0, float(eval_track(kfs.get("strikethrough_progress"), local_frame, 0.0))))
                    elif st_start is not None and local_frame >= int(st_start):
                        sw_sf = max(1, int(ui.get("strikethrough_frames") or 12))
                        st_prog = apply_easing((local_frame - int(st_start)) / float(sw_sf), {"type": "ease_out"})
                    if st_prog and st_prog > 0.01:
                        sidx = ln.index(st_txt)
                        spw = od.textbbox((0, 0), ln[:sidx], font=bf)[2] if sidx > 0 else 0
                        stw = od.textbbox((0, 0), st_txt, font=bf)[2]
                        sy_mid = cy_eff + int(bsize * 0.56)
                        od.line((int(x + 38 + spw - 4), sy_mid, int(x + 38 + spw + stw * st_prog + 4), sy_mid), fill=hex_to_rgba(ui.get("strikethrough_color", "#FF6B7A"), opacity), width=max(4, bsize // 9))
                cy += lh
        cta = ui.get("cta_button")
        if isinstance(cta, dict) and cta.get("label"):
            clbl = str(cta["label"])
            cb_h = int(cta.get("height") or 66)
            cb_w = int(cta.get("width") or min(w - 76, max(280, len(clbl) * 19 + 72)))
            cb_x = int(x + (w - cb_w) * 0.5) if cta.get("align", "center") == "center" else int(x + 38)
            cb_y = int(y + h - cb_h - 32)
            if bool(cta.get("pressed", False)):
                cb_y += 3
            od.rounded_rectangle((cb_x, cb_y, cb_x + cb_w, cb_y + cb_h), radius=cb_h // 2, fill=hex_to_rgba(cta.get("fill", "#5EF0D2"), opacity))
            cfnt = get_font(int(cta.get("font_size") or 26), 700)
            cbb = od.textbbox((0, 0), clbl, font=cfnt)
            od.text((int(cb_x + (cb_w - (cbb[2] - cbb[0])) * 0.5), int(cb_y + (cb_h - (cbb[3] - cbb[1])) * 0.5 - 3)), clbl, font=cfnt, fill=hex_to_rgba(cta.get("color", "#06121F"), opacity))

    elif ltype == "ui_search_results":
        ui = layer.get("ui_props") or {}
        draw_clean_card(canvas, (int(x), int(y), int(x + w), int(y + h)), 28, hex_to_rgba(layer.get("fill") or "#0E1C2F", opacity), hex_to_rgba(layer.get("stroke") or "#294466", opacity), 2, 0, None, shadow_spec, opacity)
        od = ImageDraw.Draw(canvas)
        q = str(ui.get("query") or "search query")
        od.rounded_rectangle((int(x + 28), int(y + 26), int(x + w - 28), int(y + 82)), radius=28, fill=hex_to_rgba("#091321", opacity), outline=hex_to_rgba("#5EF0D2", opacity * 0.7), width=2)
        od.text((int(x + 56), int(y + 39)), q, font=get_font(26, 600), fill=hex_to_rgba("#F4F8FC", opacity))
        ry = int(y + 108)
        for item in (ui.get("results") or [])[:5]:
            od.text((int(x + 34), ry), str(item.get("title", "")), font=get_font(26, 700), fill=hex_to_rgba("#5EF0D2", opacity))
            od.text((int(x + 34), ry + 32), str(item.get("url", "")), font=get_font(19, 400), fill=hex_to_rgba("#6E94B8", opacity))
            od.text((int(x + 34), ry + 58), str(item.get("snippet", ""))[:76], font=get_font(21, 400), fill=hex_to_rgba("#C8DCEF", opacity))
            ry += 98

    elif ltype == "ui_data_table":
        ui = layer.get("ui_props") or {}
        draw_clean_card(canvas, (int(x), int(y), int(x + w), int(y + h)), 24, hex_to_rgba(layer.get("fill") or "#0E1C2F", opacity), hex_to_rgba(layer.get("stroke") or "#294466", opacity), 2, 0, None, shadow_spec, opacity)
        od = ImageDraw.Draw(canvas)
        cols = ui.get("columns") or ["Metric", "Value"]
        rows = ui.get("rows") or []
        cw_t = (w - 48) / max(1, len(cols))
        ty = int(y + 24)
        od.rounded_rectangle((int(x + 20), ty, int(x + w - 20), ty + 48), radius=10, fill=hex_to_rgba("#162B45", opacity))
        for ci, cn in enumerate(cols):
            od.text((int(x + 34 + ci * cw_t), ty + 11), str(cn), font=get_font(22, 700), fill=hex_to_rgba("#5EF0D2", opacity))
        ty += 60
        for ri, rv in enumerate(rows[:7]):
            if ri % 2 == 1:
                od.rectangle((int(x + 20), ty - 4, int(x + w - 20), ty + 40), fill=hex_to_rgba("#122339", opacity * 0.6))
            for ci, cell in enumerate(rv[:len(cols)]):
                od.text((int(x + 34 + ci * cw_t), ty + 4), str(cell), font=get_font(22, 400), fill=hex_to_rgba("#E4EFFA", opacity))
            ty += 48

    elif ltype == "ui_workflow_diagram":
        ui = layer.get("ui_props") or {}
        nodes = ui.get("nodes") or []
        edges = ui.get("edges") or []
        npos: dict[str, tuple[float, float]] = {}
        for nd in nodes:
            nx = x + float(nd.get("x", 0))
            ny = y + float(nd.get("y", 0))
            nw, nh = float(nd.get("w", 200)), float(nd.get("h", 80))
            npos[nd["id"]] = (nx + nw * 0.5, ny + nh * 0.5)
        for ed in edges:
            if ed.get("from") in npos and ed.get("to") in npos:
                p0, p1 = npos[ed["from"]], npos[ed["to"]]
                od.line((p0[0], p0[1], p1[0], p1[1]), fill=hex_to_rgba(ed.get("color", "#5EF0D2"), opacity), width=4)
        for nd in nodes:
            nx, ny = x + float(nd.get("x", 0)), y + float(nd.get("y", 0))
            nw, nh = float(nd.get("w", 200)), float(nd.get("h", 80))
            od.rounded_rectangle((nx, ny, nx + nw, ny + nh), radius=18, fill=hex_to_rgba(nd.get("fill", "#12263F"), opacity), outline=hex_to_rgba(nd.get("stroke", "#5EF0D2"), opacity), width=3)
            od.text((int(nx + 20), int(ny + nh * 0.5 - 14)), str(nd.get("label", "")), font=get_font(23, 700), fill=hex_to_rgba("#F4F8FC", opacity))

    elif ltype == "ui_chart":
        ui = layer.get("ui_props") or {}
        draw_clean_card(canvas, (int(x), int(y), int(x + w), int(y + h)), 24, hex_to_rgba(layer.get("fill") or "#0E1C2F", opacity), hex_to_rgba(layer.get("stroke") or "#294466", opacity), 2, 0, None, shadow_spec, opacity)
        od = ImageDraw.Draw(canvas)
        data = [float(v) for v in (ui.get("values") or [24, 48, 36, 72, 95])]
        labels = ui.get("labels") or []
        kind = ui.get("chart_type", "bar")
        prog = max(0.0, min(1.0, float(eval_track(kfs.get("progress"), local_frame, ui.get("progress", 1.0)))))
        max_v = max(max(data, default=1.0), 1e-6)
        pad_l, pad_b, pad_t, pad_r = 46, 54, 52, 36
        if ui.get("title"):
            od.text((int(x + 30), int(y + 18)), str(ui["title"]), font=get_font(24, 700), fill=hex_to_rgba("#EAF2FA", opacity))
        cw_p, ch_p = w - pad_l - pad_r, h - pad_t - pad_b
        bx0, by0 = x + pad_l, y + pad_t + ch_p
        accent = hex_to_rgba(ui.get("color", "#5EF0D2"), opacity)
        od.line((bx0, by0, bx0 + cw_p, by0), fill=hex_to_rgba("#2B486B", opacity), width=2)
        if kind == "bar":
            gap = 18
            bw_c = (cw_p - gap * (len(data) - 1)) / max(1, len(data))
            for i, val in enumerate(data):
                bh = (val / max_v) * ch_p * prog
                rx0 = bx0 + i * (bw_c + gap)
                od.rounded_rectangle((rx0, by0 - bh, rx0 + bw_c, by0), radius=8, fill=accent)
                if i < len(labels):
                    od.text((int(rx0 + 4), int(by0 + 10)), str(labels[i]), font=get_font(19, 400), fill=hex_to_rgba("#9EC0DD", opacity))
        else:
            pts = [(bx0 + (i / max(1, len(data) - 1)) * cw_p, by0 - (val / max_v) * ch_p * prog) for i, val in enumerate(data)]
            if kind == "area" and len(pts) >= 2:
                od.polygon([pts[0][0], by0, *sum(([p[0], p[1]] for p in pts), []), pts[-1][0], by0], fill=hex_to_rgba(ui.get("color", "#5EF0D2"), opacity * 0.22))
            if len(pts) >= 2:
                od.line(pts, fill=accent, width=5, joint="curve")
            for p in pts:
                od.ellipse((p[0] - 6, p[1] - 6, p[0] + 6, p[1] + 6), fill=accent)

    elif ltype == "ui_input":
        ui = layer.get("ui_props") or {}
        focused = bool(ui.get("focused", True))
        bcol = hex_to_rgba(layer.get("stroke") or ("#5EF0D2" if focused else "#294466"), opacity)
        od.rounded_rectangle((x, y, x + w, y + h), radius=int(layer.get("corner_radius") or 16), fill=hex_to_rgba(layer.get("fill") or "#0A1525", opacity), outline=bcol, width=3 if focused else 2)
        txt = str(layer.get("text") or ui.get("value") or "")
        ph = str(ui.get("placeholder") or "")
        fnt = get_font(int(ui.get("font_size") or 28), 500)
        shown = txt if txt else ph
        col = hex_to_rgba("#F4F8FC" if txt else "#6888A8", opacity)
        od.text((int(x + 24), int(y + (h - 32) / 2)), shown, font=fnt, fill=col)
        if focused and (local_frame // 10) % 2 == 0:
            tw = od.textbbox((0, 0), txt, font=fnt)[2] if txt else 0
            od.line((int(x + 28 + tw), int(y + 16), int(x + 28 + tw), int(y + h - 16)), fill=hex_to_rgba("#5EF0D2", opacity), width=3)

    elif ltype == "ui_button":
        od.rounded_rectangle((x, y, x + w, y + h), radius=int(layer.get("corner_radius") or h / 2), fill=hex_to_rgba(layer.get("fill") or "#5EF0D2", opacity), outline=hex_to_rgba(layer.get("stroke"), opacity) if layer.get("stroke") else None, width=int(layer.get("stroke_width") or 2))
        bt = str(layer.get("text") or (layer.get("ui_props") or {}).get("label") or "Continue")
        bf = get_font(int((layer.get("ui_props") or {}).get("font_size") or 30), 700)
        bb = od.textbbox((0, 0), bt, font=bf)
        od.text((int(x + (w - (bb[2] - bb[0])) / 2), int(y + (h - (bb[3] - bb[1])) / 2 - 4)), bt, font=bf, fill=hex_to_rgba(layer.get("color") or "#06121F", opacity))

    elif ltype == "ui_progress":
        ui = layer.get("ui_props") or {}
        pct = max(0.0, min(1.0, float(eval_track(kfs.get("progress"), local_frame, ui.get("progress", 0.5)))))
        od.rounded_rectangle((x, y, x + w, y + h), radius=int(h / 2), fill=hex_to_rgba("#1E3148", opacity))
        if pct > 0:
            od.rounded_rectangle((x, y, x + w * pct, y + h), radius=int(h / 2), fill=hex_to_rgba(layer.get("fill") or "#5EF0D2", opacity))

    elif ltype == "ui_cursor":
        ui = layer.get("ui_props") or {}
        cx_cur, cy_cur = x, y
        if layer.get("cursor_fx"):
            edge = draw_cursor_fx(
                od, x, y, local_frame, opacity, layer["cursor_fx"],
                get_font, hex_to_rgba, eval_track, kfs,
                all_layers=all_layers, all_states=all_states,
                wrap_lines_fn=wrap_lines, has_deva_fn=has_devanagari,
            )
            if edge is not None:
                cx_cur, cy_cur = edge
        for cf in ui.get("click_frames") or []:
            dt = local_frame - int(cf)
            if 0 <= dt <= 16:
                rp = dt / 16.0
                rr = 14 + rp * 48
                od.ellipse((cx_cur - rr, cy_cur - rr, cx_cur + rr, cy_cur + rr), outline=hex_to_rgba("#5EF0D2", opacity * (1.0 - rp)), width=4)
        sc = float(ui.get("cursor_scale", 1.15))
        pts = [(cx_cur, cy_cur), (cx_cur, cy_cur + 36 * sc), (cx_cur + 10 * sc, cy_cur + 28 * sc), (cx_cur + 18 * sc, cy_cur + 42 * sc), (cx_cur + 24 * sc, cy_cur + 39 * sc), (cx_cur + 16 * sc, cy_cur + 25 * sc), (cx_cur + 28 * sc, cy_cur + 24 * sc)]
        od.polygon(pts, fill=hex_to_rgba(layer.get("fill") or "#FFFFFF", opacity), outline=hex_to_rgba("#06121F", opacity))

    elif ltype == "ui_connector":
        ui = layer.get("ui_props") or {}
        fid, tid = ui.get("from_layer"), ui.get("to_layer")
        if fid in all_states and tid in all_states:
            p0 = (all_states[fid]["x"] + all_states[fid]["width"] * 0.5, all_states[fid]["y"] + all_states[fid]["height"] * 0.5)
            p1 = (all_states[tid]["x"] + all_states[tid]["width"] * 0.5, all_states[tid]["y"] + all_states[tid]["height"] * 0.5)
        else:
            p0 = (x, y)
            p1 = (x + w, y + h)
        if ui.get("curved") is False:
            pts = [p0, p1]
        else:
            mx = (p0[0] + p1[0]) * 0.5
            ctrl = (mx, p0[1] - float(ui.get("curve", 60)))
            pts = [((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * ctrl[0] + t ** 2 * p1[0], (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * ctrl[1] + t ** 2 * p1[1]) for t in [k / 24.0 for k in range(25)]]
        prog = max(0.0, min(1.0, float(eval_track(kfs.get("progress"), local_frame, ui.get("progress", 1.0)))))
        vis = truncate_polyline(pts, prog)
        if len(vis) >= 2:
            col = hex_to_rgba(layer.get("stroke") or "#5EF0D2", opacity)
            lw = max(2, int(ui.get("stroke_width") or layer.get("stroke_width") or 4))
            if ui.get("backing_stroke", True):
                od.line(vis, fill=(4, 10, 18, int(round(190 * opacity))), width=lw + 4, joint="curve")
            od.line(vis, fill=col, width=lw, joint="curve")
            if ui.get("arrow", True) and prog > 0.9:
                a, b = vis[-2], vis[-1]
                ang = math.atan2(b[1] - a[1], b[0] - a[0])
                od.polygon([(b[0], b[1]), (b[0] - 18 * math.cos(ang - 0.45), b[1] - 18 * math.sin(ang - 0.45)), (b[0] - 18 * math.cos(ang + 0.45), b[1] - 18 * math.sin(ang + 0.45))], fill=col)

    elif ltype in ("text", "rich_text", "caption") and layer.get("rich_spans"):
        ts = layer.get("text_style") or {}
        max_w = int(ts.get("max_width") or layer.get("width") or (W - 120))
        sp_img, _, _ = render_rich_spans_rgba(
            layer["rich_spans"], W, H, x, y,
            hex_to_rgba(layer.get("color") or "#F2F8FA", opacity),
            ts, get_font, has_devanagari, hex_to_rgba, opacity, local_frame, kfs, eval_track, max_w=max_w, tight=False,
        )
        return sp_img

    elif ltype in ("text", "rich_text", "caption"):
        raw_txt = str(layer.get("text") or "")
        ts = layer.get("text_style") or {}
        amode = ts.get("animation_mode", "none")
        stagger = max(1, int(ts.get("stagger_frames", 2)))
        lf_rel = max(0, local_frame - int(layer.get("start_frame", 0)))
        if amode == "counter" and ts.get("counter_to") is not None:
            c0 = float(ts.get("counter_from", 0.0))
            c1 = float(ts.get("counter_to", 100.0))
            dur = max(1.0, float(layer.get("end_frame", 60) - layer.get("start_frame", 0)) * 0.7)
            u = apply_easing(min(1.0, lf_rel / dur), {"type": "ease_out"})
            val = c0 + (c1 - c0) * u
            dec = int(ts.get("counter_decimals", 0))
            txt = f"{ts.get('counter_prefix', '')}{val:.{dec}f}{ts.get('counter_suffix', '')}"
        elif amode == "typing":
            count = min(len(raw_txt), max(0, lf_rel // stagger))
            txt = raw_txt[:count]
            if ts.get("typing_cursor") and (local_frame // 8) % 2 == 0:
                txt += "|"
        elif amode == "character":
            gcl = split_grapheme_clusters(raw_txt)
            count = min(len(gcl), max(0, lf_rel // stagger))
            txt = "".join(gcl[:count])
        elif amode == "typewriter":
            gcl = split_grapheme_clusters(raw_txt)
            count = min(len(gcl), max(0, lf_rel // stagger))
            txt = "".join(gcl[:count])
            if ts.get("typing_cursor", True) and (local_frame // 8) % 2 == 0:
                txt += "|"
        elif amode == "word":
            words = raw_txt.split(" ")
            wc = min(len(words), max(1, lf_rel // stagger + 1))
            txt = " ".join(words[:wc])
        else:
            txt = raw_txt
        if not txt:
            return None

        fsize = int(round(st["resolved_font_size"])) if st.get("resolved_font_size") else int(float(eval_track(kfs.get("font_size"), local_frame, ts.get("font_size", 42))))
        fweight = int(ts.get("font_weight", 600))
        lspace = float(eval_track(kfs.get("letter_spacing"), local_frame, ts.get("letter_spacing", 0.0)))
        if amode == "tracking_expand":
            u_tr = apply_easing(min(1.0, lf_rel / max(1.0, float(ts.get("stagger_frames", 2) * 10))), {"type": "ease_out"})
            lspace = lspace + (1.0 - u_tr) * 14.0
        is_deva = has_devanagari(txt) or ts.get("language") in ("hi", "mr")
        max_w = int(ts.get("max_width") or layer.get("width") or (W - 120))
        af = ts.get("auto_fit") or {}
        if af.get("enabled"):
            pad_x_af = int(af.get("padding_x", 16))
            pad_y_af = int(af.get("padding_y", 12))
            box_w_af = max(24, int((layer.get("width") or max_w) - 2 * pad_x_af))
            box_h_af = max(24, int((layer.get("height") or H) - 2 * pad_y_af)) if layer.get("height") else None
            max_lines_af = max(1, int(af.get("max_lines", 4)))
            lo_f = int(af.get("min_font_size", 18))
            hi_f = int(af.get("max_font_size", 96))
            best_f = lo_f
            while lo_f <= hi_f:
                mid_f = (lo_f + hi_f) // 2
                mfnt = get_font(mid_f, fweight, is_deva, ts.get('font_family'), ts.get('font_fallback'))
                mlines = wrap_lines(od, txt, mfnt, box_w_af, lspace) if ts.get("wrap", True) else txt.split("\n")
                mlh = int(mid_f * float(ts.get("line_height", 1.25)))
                if len(mlines) <= max_lines_af and ((len(mlines) * mlh <= box_h_af) if box_h_af is not None else True) and all(measure_text_spaced(od, ln_m, mfnt, lspace) <= box_w_af + 4 for ln_m in mlines):
                    best_f = mid_f
                    lo_f = mid_f + 1
                else:
                    hi_f = mid_f - 1
            fsize = best_f
            max_w = box_w_af
        font = get_font(fsize, fweight, is_deva, ts.get('font_family'), ts.get('font_fallback'))
        if fsize < 14:
            qc_stats["small_text_count"] += 1
        lines = wrap_lines(od, txt, font, max_w, lspace) if ts.get("wrap", True) else txt.split("\n")
        lh_mult = float(eval_track(kfs.get("line_height"), local_frame, ts.get("line_height", 1.25)))
        lh = int(fsize * max(0.8, min(3.0, lh_mult)))
        fill_col = hex_to_rgba(layer.get("color") or "#F2F8FA", opacity)

        tb = ts.get("text_backdrop") or {}
        if tb.get("enabled") and lines:
            tb_pad_x = int(tb.get("padding_x", 22))
            tb_pad_y = int(tb.get("padding_y", 14))
            tb_rad = int(tb.get("radius", 14))
            tb_tw = max((measure_text_spaced(od, ln_b, font, lspace) for ln_b in lines), default=0)
            tb_th = len(lines) * lh
            al_tb = ts.get("align", "left")
            if al_tb == "center":
                tb_x0 = int(x + (max_w - tb_tw) * 0.5) - tb_pad_x
            elif al_tb == "right":
                tb_x0 = int(x + max_w - tb_tw) - tb_pad_x
            else:
                tb_x0 = int(x) - tb_pad_x
            tb_x1 = tb_x0 + tb_tw + tb_pad_x * 2
            tb_y0 = int(y) - tb_pad_y
            tb_y1 = int(y + tb_th) + tb_pad_y
            tb_col = hex_to_rgba(tb.get("color", "rgba(6, 10, 18, 0.72)"), opacity)
            if tb.get("gradient_scrim"):
                # Soft feathered radial/vertical scrim behind text for cinematic legibility
                sc_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
                sd_b = ImageDraw.Draw(sc_img)
                sd_b.rounded_rectangle((max(0, tb_x0 - 28), max(0, tb_y0 - 20), min(W, tb_x1 + 28), min(H, tb_y1 + 20)), radius=tb_rad + 18, fill=tb_col)
                sc_img = sc_img.filter(ImageFilter.GaussianBlur(radius=22))
                canvas.alpha_composite(sc_img)
                od = ImageDraw.Draw(canvas)
            else:
                od.rounded_rectangle((tb_x0, tb_y0, tb_x1, tb_y1), radius=tb_rad, fill=tb_col)
        use_exact_box = bool(layer.get("exact_box") or st.get("exact_box"))
        if layer.get("fill") and use_exact_box and w > 4 and h > 4:
            rad = int(layer.get("corner_radius") or 10)
            glow = layer.get("glow")
            if glow:
                gr = max(4, int(glow.get("radius", 16)))
                gi = float(glow.get("intensity", 0.6))
                gimg = Image.new("RGBA", (W, H), (0, 0, 0, 0))
                ImageDraw.Draw(gimg).rounded_rectangle((int(x - 4), int(y - 4), int(x + w + 4), int(y + h + 4)), radius=rad + 4, fill=hex_to_rgba(glow.get("color", "#5EF0D2"), opacity * min(0.85, gi * 0.65)))
                canvas.alpha_composite(gimg.filter(ImageFilter.GaussianBlur(radius=gr)))
                od = ImageDraw.Draw(canvas)
            od.rounded_rectangle((int(x), int(y), int(x + w), int(y + h)), radius=rad, fill=hex_to_rgba(layer.get("fill"), opacity), outline=hex_to_rgba(layer.get("stroke") or "#5EF0D2", opacity) if layer.get("stroke") else None, width=int(layer.get("stroke_width") or 2))
            ln0 = lines[0] if lines else txt
            bb0 = od.textbbox((0, 0), ln0, font=font)
            tw0 = bb0[2] - bb0[0]
            tx0 = int(round(x + (w - tw0) * 0.5))
            ty0 = int(round(y + (h - (bb0[3] - bb0[1])) * 0.5 - bb0[1]))
            draw_text_spaced(od, (tx0, ty0), ln0, font, fill_col, lspace)
            lines = []
        elif layer.get("fill"):
            pad_x, pad_y = 24, 14
            tw = max((measure_text_spaced(od, ln, font, lspace) for ln in lines), default=0)
            th = len(lines) * lh
            rad = int(layer.get("corner_radius") or 18)
            glow = layer.get("glow")
            if glow:
                gr = max(4, int(glow.get("radius", 16)))
                gi = float(glow.get("intensity", 0.6))
                gimg = Image.new("RGBA", (W, H), (0, 0, 0, 0))
                ImageDraw.Draw(gimg).rounded_rectangle((int(x - 4) if ts.get('align', 'left') == 'center' and max_w > tw else int(x - pad_x - 4), int(y - pad_y - 4), int(x + max_w + 4) if ts.get('align', 'left') == 'center' and max_w > tw else int(x + tw + pad_x + 4), int(y + th + pad_y + 4)), radius=rad + 4, fill=hex_to_rgba(glow.get("color", "#5EF0D2"), opacity * min(0.85, gi * 0.65)))
                canvas.alpha_composite(gimg.filter(ImageFilter.GaussianBlur(radius=gr)))
                od = ImageDraw.Draw(canvas)
            al_p = ts.get("align", "left")
            if al_p == "center" and max_w > tw:
                px0, px1 = int(x), int(x + max_w)
            elif al_p == "right" and max_w > tw:
                px0, px1 = int(x + max_w - tw - pad_x * 2), int(x + max_w)
            else:
                px0, px1 = int(x - pad_x), int(x + tw + pad_x)
            od.rounded_rectangle((px0, int(y - pad_y), px1, int(y + th + pad_y)), radius=rad, fill=hex_to_rgba(layer.get("fill"), opacity), outline=hex_to_rgba(layer.get("stroke") or "#5EF0D2", opacity) if layer.get("stroke") else None, width=int(layer.get("stroke_width") or 3))

        cy = int(y)
        if amode == "kinetic":
            cy += int(round((1.0 - apply_easing(min(1.0, lf_rel / 18.0), {"type": "overshoot"})) * 26.0))
        for ln in lines:
            lw = measure_text_spaced(od, ln, font, lspace)
            tx = int(x)
            if ts.get("align") == "center":
                tx = int(x + (max_w - lw) / 2)
            elif ts.get("align") == "right":
                tx = int(x + max_w - lw)
            if tx < 16 or tx + lw > W - 16:
                qc_stats["margin_warnings"] += 1
            for hl in ts.get("highlights") or []:
                phr = hl.get("phrase", "")
                if phr and phr in ln and local_frame >= int(hl.get("start_frame", 0)) and local_frame <= int(hl.get("end_frame", 10**9)):
                    idx = ln.index(phr)
                    pw = measure_text_spaced(od, ln[:idx], font, lspace) if idx > 0 else 0
                    phw = measure_text_spaced(od, phr, font, lspace)
                    sw_f = max(1, int(hl.get("sweep_frames", 14)))
                    prog = apply_easing((local_frame - int(hl.get("start_frame", 0))) / float(sw_f), {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})
                    hw = int(phw * prog)
                    hc = hl.get("color", "#5EF0D2")
                    if hl.get("underline"):
                        od.rectangle((tx + pw, cy + fsize + 6, tx + pw + hw, cy + fsize + 12), fill=hex_to_rgba(hc, opacity))
                    else:
                        od.rounded_rectangle((tx + pw - 6, cy - 3, tx + pw + hw + 6, cy + fsize + 8), radius=9, fill=hex_to_rgba(hc, opacity * (0.18 if hl.get("selection_box") else 0.32)), outline=hex_to_rgba(hc, opacity), width=2)
            if amode in ("word_rise", "word_pop", "char_rise", "char_fade"):
                slide_y = float(ts.get("slide_y_px", 26.0))
                if amode in ("word_rise", "word_pop"):
                    tokens = [(tok, idx_t) for idx_t, tok in enumerate(ln.split(" "))]
                    cur_x = float(tx)
                    sp_w = measure_text_spaced(od, " ", font, lspace)
                    line_word_base = sum(len(pl.split(" ")) for pl in lines[:lines.index(ln)])
                    for tok, ti in tokens:
                        tw_t = measure_text_spaced(od, tok, font, lspace)
                        dt_tok = lf_rel - (line_word_base + ti) * stagger
                        if dt_tok >= 0:
                            u_tok = min(1.0, dt_tok / 10.0)
                            ep = apply_easing(u_tok, {"type": "overshoot" if amode == "word_pop" else "ease_out"})
                            al_tok = max(0.0, min(1.0, opacity * min(1.0, dt_tok / 6.0)))
                            dy_tok = int(round((1.0 - ep) * slide_y))
                            draw_text_spaced(od, (int(cur_x), cy + dy_tok), tok, font, hex_to_rgba(layer.get("color") or "#F2F8FA", al_tok), lspace)
                        cur_x += tw_t + sp_w
                else:
                    if is_deva:
                        u_d = min(1.0, lf_rel / max(1.0, stagger * 6.0))
                        ep_d = apply_easing(u_d, {"type": "ease_out"})
                        dy_d = int(round((1.0 - ep_d) * slide_y)) if amode == "char_rise" else 0
                        draw_text_spaced(od, (tx, cy + dy_d), ln, font, hex_to_rgba(layer.get("color") or "#F2F8FA", opacity * ep_d), lspace)
                    else:
                        cur_x = float(tx)
                        base_ci = sum(len(pl) for pl in lines[:lines.index(ln)])
                        for ci, ch in enumerate(ln):
                            cw_c = measure_text_spaced(od, ch, font, lspace)
                            dt_c = lf_rel - (base_ci + ci) * max(1, stagger)
                            if dt_c >= 0:
                                u_c = min(1.0, dt_c / 8.0)
                                ep_c = apply_easing(u_c, {"type": "ease_out"})
                                dy_c = int(round((1.0 - ep_c) * slide_y)) if amode == "char_rise" else 0
                                draw_text_spaced(od, (int(cur_x), cy + dy_c), ch, font, hex_to_rgba(layer.get("color") or "#F2F8FA", opacity * ep_c), lspace)
                            cur_x += cw_c + lspace
            elif amode in ("line_rise", "line_fade", "line_mask_reveal"):
                li_idx = lines.index(ln)
                dt_ln = lf_rel - li_idx * max(1, stagger * 2)
                if dt_ln >= 0:
                    u_ln = min(1.0, dt_ln / 12.0)
                    ep_ln = apply_easing(u_ln, {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})
                    al_ln = opacity * (ep_ln if amode != "line_mask_reveal" else min(1.0, ep_ln * 1.4))
                    dy_ln = 0 if amode == "line_fade" else int(round((1.0 - ep_ln) * float(ts.get("slide_y_px", fsize * 0.85))))
                    if amode == "line_mask_reveal":
                        band_h = max(8, int(lh + 12))
                        band = Image.new("RGBA", (W, band_h), (0, 0, 0, 0))
                        bd = ImageDraw.Draw(band)
                        draw_text_spaced(bd, (tx, 4 + dy_ln), ln, font, hex_to_rgba(layer.get("color") or "#F2F8FA", al_ln), lspace)
                        canvas.alpha_composite(band, dest=(0, max(0, cy - 4)))
                        od = ImageDraw.Draw(canvas)
                    else:
                        draw_text_spaced(od, (tx, cy + dy_ln), ln, font, hex_to_rgba(layer.get("color") or "#F2F8FA", al_ln), lspace)
            else:
                st_out = ts.get("stroke_outline") or {}
                if float(st_out.get("width") or 0) > 0:
                    sw_o = int(max(1, min(16, float(st_out["width"]))))
                    od.text((tx, cy), ln, font=font, fill=fill_col, stroke_width=sw_o, stroke_fill=hex_to_rgba(st_out.get("color", "#5EF0D2"), opacity))
                else:
                    draw_text_spaced(od, (tx, cy), ln, font, fill_col, lspace)
            cy += lh

    # 11C: Curved text_path rendering & feathered reveal_mask & shape_transition
    if ltype in ("text", "rich_text", "caption"):
        ts_11 = layer.get("text_style") or {}
        if ts_11.get("text_path"):
            canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            tp_fsize = int(float(eval_track(kfs.get("font_size"), local_frame, ts_11.get("font_size", 42))))
            tp_deva = has_devanagari(str(layer.get("text") or "")) or ts_11.get("language") in ("hi", "mr")
            tp_font = get_font(tp_fsize, int(ts_11.get("font_weight", 600)), tp_deva, ts_11.get("font_family"), ts_11.get("font_fallback"))
            tp_off = float(eval_track(kfs.get("text_path_offset"), local_frame, (ts_11["text_path"]).get("offset", 0.0)))
            render_text_on_path_rgba(
                canvas, str(layer.get("text") or ""), tp_font,
                hex_to_rgba(layer.get("color") or "#F2F8FA", opacity),
                ts_11["text_path"], x, y,
                float(eval_track(kfs.get("letter_spacing"), local_frame, ts_11.get("letter_spacing", 0.0))),
                lambda d: parse_svg_path_points(d),
                has_devanagari, measure_text_spaced,
                offset_override=tp_off,
                fallback_font=get_font(tp_fsize, int(ts_11.get("font_weight", 600)), False) if tp_deva else None,
            )
        st_tr = ts_11.get("shape_transition")
        if st_tr and (float(st_tr.get("progress") or 0.0) > 0.0 or "shape_transition_progress" in kfs):
            sp_p = max(0.0, min(1.0, float(eval_track(kfs.get("shape_transition_progress"), local_frame, st_tr.get("progress", 0.0)))))
            if sp_p > 0.01:
                bb_t = canvas.getchannel("A").getbbox()
                if bb_t:
                    bx0, by0, bx1, by1 = bb_t
                    t_col = hex_to_rgba(st_tr.get("color") or layer.get("color") or "#5EF0D2", opacity * min(1.0, sp_p * 1.15))
                    sh_ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
                    sd = ImageDraw.Draw(sh_ov)
                    tgt = st_tr.get("target_shape", "pill")
                    if tgt == "underline":
                        sd.rounded_rectangle((bx0, by1 - 6, bx0 + (bx1 - bx0) * sp_p, by1 + 4), radius=4, fill=t_col)
                    elif tgt == "box":
                        sd.rounded_rectangle((bx0 - 12, by0 - 8, bx1 + 12, by1 + 8), radius=8, fill=t_col)
                    else:
                        sd.rounded_rectangle((bx0 - 18, by0 - 10, bx1 + 18, by1 + 8), radius=max(12, (by1 - by0) // 2), fill=t_col)
                    if sp_p > 0.55:
                        fade_t = max(0.0, 1.0 - (sp_p - 0.55) / 0.45)
                        canvas.putalpha(canvas.getchannel("A").point(lambda v: int(v * fade_t)))
                    sh_ov.alpha_composite(canvas)
                    canvas = sh_ov
        rm = ts_11.get("reveal_mask")
        if rm:
            rm_sf = int(rm.get("start_frame") if rm.get("start_frame") is not None else layer.get("start_frame", 0))
            rm_dur = max(1, int(rm.get("duration_frames") or 18))
            rm_u = max(0.0, min(1.0, (local_frame - rm_sf) / float(rm_dur)))
            rm_p = apply_easing(rm_u, rm.get("easing") or {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})
            canvas = apply_reveal_mask_rgba(canvas, str(rm.get("direction") or "up"), rm_p, float(rm.get("feather_px") or 6.0))

    # Generic Gaussian drop shadow for non-card layers (shape, text, image, svg_graphic, ui_button, etc.)
    if shadow_spec and ltype not in ("gradient", "background", "plate_3d", "ui_email_composer", "ui_research_panel", "ui_browser_window", "ui_dashboard", "ui_notification", "ui_contact_card", "ui_search_results", "ui_data_table", "ui_chart"):
        sh_x = int(shadow_spec.get("x", 0))
        sh_y = int(shadow_spec.get("y", 10))
        sh_blur = max(0, int(shadow_spec.get("blur", 14)))
        sh_col = hex_to_rgba(shadow_spec.get("color", "rgba(0,0,0,0.45)"), opacity)
        alpha = canvas.getchannel("A")
        if alpha.getbbox():
            sh_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            sh_fill = Image.new("RGBA", (W, H), sh_col)
            sh_img.paste(sh_fill, (0, 0), mask=alpha)
            if sh_blur > 0:
                sh_img = sh_img.filter(ImageFilter.GaussianBlur(radius=sh_blur))
            base = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            base.alpha_composite(sh_img, dest=(sh_x, sh_y))
            base.alpha_composite(canvas)
            canvas = base

    # Bounded distortion FX (wave, ripple, turbulence, chromatic)
    dist_spec = layer.get("distortion")
    if dist_spec and dist_spec.get("type", "none") != "none":
        canvas = apply_distortion_rgba(canvas, dist_spec, local_frame)

    # Layer-level blur & rotation
    blur_r = float(layer.get("blur") or 0.0)
    if blur_r > 0.2:
        canvas = canvas.filter(ImageFilter.GaussianBlur(radius=blur_r))
    if abs(rot_z) > 0.1 and ltype not in ("gradient", "background", "plate_3d", "ui_cursor"):
        cx = x + (w * 0.5 if w > 0 else 60)
        cy = y + (h * 0.5 if h > 0 else 30)
        canvas = canvas.rotate(-rot_z, resample=Image.Resampling.BICUBIC, center=(cx, cy))
    return canvas


def _scale_kf_value(val: Any, factor: float) -> Any:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val) * factor
    if isinstance(val, list):
        out = []
        for idx, el in enumerate(val):
            if idx < 2 and isinstance(el, (int, float)) and not isinstance(el, bool):
                out.append(float(el) * factor)
            else:
                out.append(el)
        return out
    return val


def _scale_scene_for_supersample(scene: dict[str, Any], factor: int) -> dict[str, Any]:
    """Deep-copy a scene and scale pixel coordinates/sizes for supersampled rendering."""
    import copy
    if factor <= 1:
        return scene
    f = float(factor)
    sc = copy.deepcopy(scene)
    scale_kf_names = {"x", "y", "transform.x", "transform.y", "width", "height", "font_size"}
    for ly in sc.get("layers") or []:
        tr = ly.get("transform")
        if isinstance(tr, dict):
            for k in ("x", "y"):
                if tr.get(k) is not None:
                    tr[k] = float(tr[k]) * f
        for k in ("width", "height", "corner_radius", "stroke_width", "blur"):
            if ly.get(k) is not None:
                ly[k] = float(ly[k]) * f
        sh = ly.get("shadow")
        if isinstance(sh, dict):
            for k in ("x", "y", "blur"):
                if sh.get(k) is not None:
                    sh[k] = float(sh[k]) * f
        gl = ly.get("glow")
        if isinstance(gl, dict) and gl.get("radius") is not None:
            gl["radius"] = float(gl["radius"]) * f
        gls = ly.get("glass")
        if isinstance(gls, dict):
            if gls.get("blur_radius") is not None:
                gls["blur_radius"] = min(60.0, float(gls["blur_radius"]) * f)
            if gls.get("border_width") is not None:
                gls["border_width"] = float(gls["border_width"]) * f
        ts = ly.get("text_style")
        if isinstance(ts, dict):
            for k in ("font_size", "max_width", "letter_spacing"):
                if ts.get(k) is not None:
                    ts[k] = float(ts[k]) * f
        mp = ly.get("motion_path")
        if isinstance(mp, dict) and isinstance(mp.get("points"), list):
            mp["points"] = [
                [float(pt[0]) * f, float(pt[1]) * f, *pt[2:]]
                for pt in mp["points"]
            ]
        pc = ly.get("particles")
        if isinstance(pc, dict) and pc.get("size") is not None:
            pc["size"] = float(pc["size"]) * f
        if isinstance(ly.get("morph_points"), list):
            ly["morph_points"] = [
                [
                    float(pt[0]) * f if abs(float(pt[0])) > 1.5 else float(pt[0]),
                    float(pt[1]) * f if abs(float(pt[1])) > 1.5 else float(pt[1]),
                ]
                for pt in ly["morph_points"]
            ]
        kfs = ly.get("keyframes")
        if isinstance(kfs, dict):
            for tname, track in kfs.items():
                if tname in scale_kf_names and isinstance(track, dict):
                    for kf in track.get("keyframes") or []:
                        if isinstance(kf, dict) and "value" in kf:
                            kf["value"] = _scale_kf_value(kf["value"], f)
        pr = ly.get("procedural")
        if isinstance(pr, list):
            for p_item in pr:
                if isinstance(p_item, dict) and p_item.get("axis") in ("x", "y") and p_item.get("amplitude") is not None:
                    p_item["amplitude"] = float(p_item["amplitude"]) * f
    return sc



# ---------------------------------------------------------------------------
# Phase 8: Profiler, Parallel Deterministic Hashing, GlyphAtlas, Tight Sprites & Dirty Segments
# ---------------------------------------------------------------------------

from collections import OrderedDict

_GPU_SPRITE_TYPES = frozenset({
    "text", "rich_text", "caption", "shape", "image",
    "ui_email_composer", "ui_research_panel", "ui_browser_window",
    "ui_dashboard", "ui_notification", "ui_contact_card",
    "ui_search_results", "ui_data_table", "ui_chart",
    "ui_button", "ui_input", "ui_progress",
})


class StageProfiler:
    """Lightweight stage-by-stage wall-clock profiler."""

    def __init__(self) -> None:
        self.totals: dict[str, float] = {}

    def add(self, stage: str, elapsed_s: float) -> None:
        self.totals[stage] = self.totals.get(stage, 0.0) + max(0.0, float(elapsed_s))

    def summary(self, frame_count: int) -> dict[str, Any]:
        fc = max(1, frame_count)
        return {
            "totals_s": {k: round(v, 4) for k, v in sorted(self.totals.items())},
            "per_frame_ms": {k: round((v / fc) * 1000.0, 2) for k, v in sorted(self.totals.items())},
        }


class ParallelFrameHasher:
    """Deterministic ordered SHA-256 frame hasher & empty-frame detector using ThreadPoolExecutor."""

    def __init__(self, max_workers: int | None = None) -> None:
        n = max_workers or min(4, max(1, (os.cpu_count() or 2)))
        self._pool = ThreadPoolExecutor(max_workers=n)
        self._futures: list[Any] = []

    @staticmethod
    def _hash_one(rgb_bytes: bytes) -> tuple[str, bool]:
        digest = hashlib.sha256(rgb_bytes).hexdigest()
        is_empty = float(np.frombuffer(rgb_bytes[::64], dtype=np.uint8).std()) < 1.0
        return digest, is_empty

    def submit(self, rgb_bytes: bytes) -> None:
        self._futures.append(self._pool.submit(self._hash_one, rgb_bytes))

    def finalize(self) -> tuple[list[str], int]:
        hashes: list[str] = []
        empty_count = 0
        for fut in self._futures:
            h, emp = fut.result()
            hashes.append(h)
            if emp:
                empty_count += 1
        self._futures.clear()
        return hashes, empty_count

    def close(self) -> None:
        self._pool.shutdown(wait=True)


class _PlateVideoStream:
    """Zero-disk FFmpeg raw RGB24 pipe decoder for 3D plates."""

    def __init__(self, mp4_path: str, width: int, height: int, fps: int) -> None:
        self.mp4_path = str(mp4_path)
        self.width = int(width)
        self.height = int(height)
        self.fps = int(fps)
        self.frame_bytes = self.width * self.height * 3
        self._proc: subprocess.Popen[bytes] | None = None
        self._next_idx = 0
        self._last_frame: bytes | None = None
        self._eof = False

    def _open(self, start_idx: int = 0) -> None:
        self.close()
        vf = f"scale={self.width}:{self.height}:force_original_aspect_ratio=decrease,pad={self.width}:{self.height}:(ow-iw)/2:(oh-ih)/2,fps={self.fps}"
        cmd = [FFMPEG, "-v", "error"]
        if start_idx > 0:
            cmd += ["-ss", f"{start_idx / max(1, self.fps):.4f}"]
        cmd += ["-i", self.mp4_path, "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
        self._proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=max(1024 * 1024, self.frame_bytes * 2))
        self._next_idx = start_idx
        self._eof = False

    def _read_exact(self) -> bytes | None:
        if self._proc is None or self._proc.stdout is None:
            return None
        chunks: list[bytes] = []
        rem = self.frame_bytes
        while rem > 0:
            buf = self._proc.stdout.read(rem)
            if not buf:
                return None
            chunks.append(buf)
            rem -= len(buf)
        return b"".join(chunks)

    def read_frame_rgb(self, idx: int) -> bytes | None:
        idx = max(0, int(idx))
        if self._proc is None or idx < self._next_idx:
            self._open(idx)
        while self._next_idx <= idx and not self._eof:
            data = self._read_exact()
            if data is None:
                self._eof = True
                break
            self._last_frame = data
            self._next_idx += 1
        return self._last_frame

    def close(self) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdout:
                    self._proc.stdout.close()
                self._proc.terminate()
                self._proc.wait(timeout=3)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None


class _LRULayerCache:
    """Bounded in-memory cache of rasterized static RGBA layers & tight sprites."""

    def __init__(self, max_items: int = 128) -> None:
        self.max_items = max(16, int(max_items))
        self._d: OrderedDict[str, Any] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def get(self, key: str) -> tuple[bool, Any]:
        if key in self._d:
            self._d.move_to_end(key)
            self.hits += 1
            return True, self._d[key]
        self.misses += 1
        return False, None

    def put(self, key: str, val: Any) -> None:
        self._d[key] = val
        self._d.move_to_end(key)
        while len(self._d) > self.max_items:
            self._d.popitem(last=False)


def _appearance_cache_key(
    ly: dict[str, Any],
    st: dict[str, float],
    local_frame: int,
    W: int,
    H: int,
    strip_transform: bool = False,
) -> str | None:
    """Return a deterministic appearance cache key.

    When `strip_transform=True` (GPU tight-sprite path), animated `x, y, rotation_z, opacity, kinetic_dy`
    are EXCLUDED so moving/spring/kinetic elements rasterize ONCE across the entire timeline!
    """
    ltype = ly.get("type")
    if ltype in ("particles", "plate_3d", "video", "composition_ref", "ui_connector"):
        return None
    ts = ly.get("text_style") or {}
    amode = ts.get("animation_mode", "none")
    ui = ly.get("ui_props") or {}
    frame_dep: Any = 0
    if amode in ("word", "character", "typing", "counter"):
        frame_dep = local_frame
    elif amode == "kinetic":
        # Kinetic overshoot Y offset is applied on GPU when strip_transform=True!
        frame_dep = 0 if strip_transform else local_frame
    elif amode in ("word_rise", "word_pop", "char_rise", "char_fade", "typewriter", "line_rise", "line_fade", "line_mask_reveal", "tracking_expand", "path_reveal"):
        sf_t = int(ly.get("start_frame", 0))
        stagger_t = max(1, int(ts.get("stagger_frames", 2)))
        raw_t = str(ly.get("text") or "")
        n_units = len(raw_t) if amode in ("char_rise", "char_fade", "typewriter") else max(1, len(raw_t.split()))
        settle_f = sf_t + n_units * stagger_t + 12
        frame_dep = "settled" if local_frame >= settle_f else local_frame
    elif ts.get("highlights"):
        frame_dep = tuple(
            (hl.get("phrase", ""), local_frame >= int(hl.get("start_frame", 0)) and local_frame <= int(hl.get("end_frame", 10**9)), min(int(hl.get("sweep_frames", 14)), max(0, local_frame - int(hl.get("start_frame", 0)))))
            for hl in ts.get("highlights") or []
        )
    elif ltype in ("ui_research_panel", "ui_browser_window", "ui_email_composer", "ui_dashboard", "ui_notification", "ui_contact_card"):
        fd_parts = []
        if ui.get("highlight_phrase") and ui.get("highlight_start_frame") is not None:
            hs = int(ui["highlight_start_frame"])
            sw = max(1, int(ui.get("highlight_sweep_frames") or 16))
            fd_parts.append(("hl", min(sw, max(-1, local_frame - hs))))
        if ui.get("hide_phrase_until_frame") is not None:
            fd_parts.append(("hide", local_frame >= int(ui["hide_phrase_until_frame"])))
        if ui.get("strikethrough_text"):
            kfs_u = ly.get("keyframes") or {}
            if "strikethrough_progress" in kfs_u:
                fd_parts.append(("st", round(float(eval_track(kfs_u.get("strikethrough_progress"), local_frame, 0.0)), 3)))
            elif ui.get("strikethrough_start_frame") is not None:
                sts = int(ui["strikethrough_start_frame"])
                stf = max(1, int(ui.get("strikethrough_frames") or 12))
                fd_parts.append(("st", min(stf, max(-1, local_frame - sts))))
        if ui.get("line_reveals"):
            lr_tup = []
            for lr in ui["line_reveals"]:
                if isinstance(lr, dict) and "line_index" in lr:
                    lsf = int(lr.get("start_frame", 0))
                    lff = max(1, int(lr.get("fade_frames", 10)))
                    lr_tup.append((int(lr["line_index"]), min(lff, max(-1, local_frame - lsf))))
            fd_parts.append(("lr", tuple(lr_tup)))
        frame_dep = tuple(fd_parts) if fd_parts else None
    elif ltype == "ui_connector" and (ly.get("keyframes") or {}).get("progress"):
        frame_dep = round(float(eval_track(ly["keyframes"]["progress"], local_frame, ui.get("progress", 1.0))), 3)
    elif ltype == "ui_cursor":
        cfx_l = ly.get("cursor_fx") or {}
        if cfx_l.get("target_layer_id") or cfx_l.get("click_frames") or cfx_l.get("drag_ghost_text"):
            frame_dep = local_frame
        else:
            cfs = ui.get("click_frames") or []
            frame_dep = tuple(local_frame - int(cf) for cf in cfs if 0 <= local_frame - int(cf) <= 16)
    elif ltype == "ui_input" and ui.get("focused", True):
        frame_dep = (local_frame // 10) % 2
    elif ltype in ("ui_progress", "ui_chart"):
        if (ly.get("keyframes") or {}).get("progress"):
            frame_dep = round(float(eval_track(ly["keyframes"]["progress"], local_frame, ui.get("progress", 0.5))), 4)
    elif ltype in ("svg_graphic", "vector_path"):
        _kfl = ly.get("keyframes") or {}
        _parts = []
        if _kfl.get("stroke_progress"):
            _parts.append(("sp", round(float(eval_track(_kfl["stroke_progress"], local_frame, ui.get("stroke_progress", 1.0))), 4)))
        for _ali, _can in (("trim_start", "trim_path.start"), ("trim_end", "trim_path.end"), ("trim_offset", "trim_path.offset"), ("dash_offset", "trim_path.dash_offset")):
            _tr_t = _kf_get(_kfl, _ali, _can)
            if _tr_t:
                _parts.append((_ali, round(float(eval_track(_tr_t, local_frame, 0.0)), 4)))
        if _parts:
            frame_dep = tuple(_parts)
    elif ltype == "shape" and ly.get("procedural_shape"):
        _kfl = ly.get("keyframes") or {}
        _parts = []
        for _pk in ("arc_end", "wave_phase", "trim_start", "trim_end", "trim_offset", "trim_path.start", "trim_path.end", "trim_path.offset"):
            if _kfl.get(_pk):
                _parts.append((_pk, round(float(eval_track(_kfl[_pk], local_frame, 0.0)), 4)))
        if _parts:
            frame_dep = tuple(_parts)
    elif ly.get("morph_points"):
        frame_dep = round(float(eval_track((ly.get("keyframes") or {}).get("morph_progress"), local_frame, 0.0)), 4)
    elif ly.get("rich_spans"):
        kfs_l = ly.get("keyframes") or {}
        if any(k.startswith("rich_span.") for k in kfs_l):
            frame_dep = tuple(
                round(float(eval_track(kfs_l.get(k), local_frame, 1.0)), 3)
                for k in sorted(kfs_l) if k.startswith("rich_span.")
            )
    if ly.get("distortion") and (ly["distortion"].get("type", "none") != "none"):
        frame_dep = (frame_dep, local_frame)
    if ly.get("procedural_shape"):
        pkfs = ly.get("keyframes") or {}
        if (ly.get("audio_reactive") or {}).get("enabled") or any(k in pkfs for k in ("arc_end", "wave_phase", "trim_start", "trim_end", "trim_offset")):
            frame_dep = (frame_dep, local_frame)
    if ltype == "map_geo":
        frame_dep = (frame_dep, local_frame)
    if ly.get("trim_path"):
        tkfs = ly.get("keyframes") or {}
        if any(k in tkfs for k in ("trim_start", "trim_end", "trim_offset")):
            frame_dep = (frame_dep, local_frame)
    if ts.get("reveal_mask") or ts.get("text_path") or ts.get("shape_transition") or any(k in (ly.get("keyframes") or {}) for k in ("letter_spacing", "line_height", "text_path_offset", "shape_transition_progress")):
        frame_dep = (frame_dep, local_frame)
    if ly.get("route_style"):
        kfs_l = ly.get("keyframes") or {}
        if kfs_l.get("route_style.dash_offset") or kfs_l.get("route_style.marker_progress"):
            frame_dep = (frame_dep, local_frame)

    if strip_transform:
        st_key: Any = (round(st["width"], 2), round(st["height"], 2), bool(st.get("exact_box") or ly.get("exact_box")), round(float(st.get("resolved_font_size", 0.0)), 1))
    else:
        st_key = (
            round(st["x"], 2), round(st["y"], 2), round(st["z"], 2),
            round(st["scale_x"], 4), round(st["scale_y"], 4),
            round(st["rotation_z"], 2), round(st["opacity"], 4),
            round(st["width"], 2), round(st["height"], 2),
            round(st.get("glow_boost", 1.0), 3),
        )
    payload = json.dumps(
        {
            "id": ly.get("layer_id"), "t": ltype, "st": st_key, "fd": frame_dep,
            "sp": strip_transform, "W": 0 if strip_transform else W, "H": 0 if strip_transform else H,
            "tx": ly.get("text"), "ts": ts,
            "f": ly.get("fill"), "c": ly.get("color"), "s": ly.get("stroke"),
            "sw": ly.get("stroke_width"), "cr": ly.get("corner_radius"),
            "sh": None if strip_transform else ly.get("shadow"),
            "gl": None if strip_transform else ly.get("glow"),
            "bl": 0 if strip_transform else ly.get("blur"),
            "g": ly.get("gradient"), "sk": ly.get("shape_kind"), "svg": ly.get("svg_path"),
            "mp": ly.get("morph_points"), "ui": ui, "a": ly.get("asset_src"), "av": ly.get("asset_version"), "rs": ly.get("rich_spans"), "rt": ly.get("route_style"), "cfx": ly.get("cursor_fx"), "pt": ly.get("paper_texture"),
            "tp": ly.get("trim_path"), "ps": ly.get("procedural_shape"), "ds": ly.get("distortion"),
        },
        sort_keys=True,
        default=str,
    )
    return ("spr_" if strip_transform else "lyr_") + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            b = f.read(1024 * 1024)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def _compute_segment_key(
    tl: dict[str, Any],
    scenes_with_spans: list[tuple[dict[str, Any], int, int]],
    sf: int,
    ef: int,
    W: int,
    H: int,
    fps: int,
    ss_factor: int,
    plate_hashes: dict[str, str],
    renderer_ver: str,
) -> str:
    overlapping = []
    for sc, s0, s1 in scenes_with_spans:
        if s1 <= sf or s0 >= ef:
            continue
        loc_sf = max(0, sf - s0)
        loc_ef = min(s1 - s0, ef - s0)
        active_layers = []
        for ly in sc.get("layers") or []:
            lsf = int(ly.get("start_frame", 0))
            lef = int(ly.get("end_frame", 10**9))
            if not (lsf < loc_ef and lef > loc_sf):
                continue
            ts = ly.get("text_style") or {}
            amode = ts.get("animation_mode", "none")
            if amode in ("none", None) and not ts.get("highlights"):
                ly_norm = dict(ly)
                ly_norm["start_frame"] = max(lsf, loc_sf)
                ly_norm["end_frame"] = min(lef, loc_ef)
                active_layers.append(ly_norm)
            else:
                active_layers.append(ly)
        sc_min = {k: v for k, v in sc.items() if k != "layers"}
        sc_min["layers"] = active_layers
        overlapping.append({"s0": s0, "s1": s1, "scene": sc_min, "plate_sha": plate_hashes.get(sc.get("scene_id", ""), "")})
    key_obj = {
        "v": renderer_ver, "W": W, "H": H, "fps": fps, "ss": ss_factor,
        "bg": tl.get("background_color"), "seed": tl.get("seed", 42),
        "sf": sf, "ef": ef, "ov": overlapping,
    }
    return "seg_" + hashlib.sha256(json.dumps(key_obj, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:28]


def _count_mp4_video_frames(mp4_path: Path) -> tuple[int, int]:
    """Count actual decoded video frames via ffprobe; returns (nb_read_frames, has_b_frames)."""
    raw = subprocess.check_output(
        [
            FFPROBE, "-v", "error", "-count_frames", "-select_streams", "v:0",
            "-show_entries", "stream=nb_read_frames,nb_frames,has_b_frames",
            "-of", "json", str(mp4_path),
        ],
        text=True,
    )
    streams = (json.loads(raw) or {}).get("streams") or []
    if not streams:
        return 0, 0
    vs = streams[0]
    cnt = int(vs.get("nb_read_frames") or vs.get("nb_frames") or 0)
    bf = int(vs.get("has_b_frames") or 0)
    return cnt, bf


def _open_ffmpeg_pipe_encoder(
    out_mp4: Path, W: int, H: int, fps: int, video_encoder: str,
    nvenc_preset: str | None = None, gop: int = 60,
) -> subprocess.Popen[bytes]:
    if video_encoder == "h264_nvenc":
        v_args = ["-c:v", "h264_nvenc", "-preset", nvenc_preset or "p4", "-cq", "19", "-g", str(max(1, gop)), "-pix_fmt", "yuv420p"]
    else:
        v_args = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "19", "-preset", "fast", "-g", str(max(1, gop)), "-keyint_min", str(max(1, gop)), "-sc_threshold", "0"]
    cmd = [
        FFMPEG, "-v", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(fps), "-i", "pipe:0",
        *v_args, "-movflags", "+faststart", str(out_mp4),
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)


def _eval_velocity_px(scene: dict[str, Any], ly: dict[str, Any], local_frame: int, fps: float, audio_env: list[float] | None, global_frame: int) -> tuple[float, float, int]:
    mb = ly.get("motion_blur")
    if not (mb and mb.get("enabled") and int(mb.get("samples", 1)) > 1):
        return 0.0, 0.0, 1
    shutter = max(0.0, min(1.0, float(mb.get("shutter_angle", 180.0)) / 360.0))
    if shutter <= 0.01:
        return 0.0, 0.0, 1
    lid = ly["layer_id"]
    s0 = evaluate_scene_layers(scene, float(local_frame) - 0.5 * shutter, fps, audio_env=audio_env, global_frame=global_frame)[lid]
    s1 = evaluate_scene_layers(scene, float(local_frame) + 0.5 * shutter, fps, audio_env=audio_env, global_frame=global_frame)[lid]
    vx = float(s1["x"] - s0["x"])
    vy = float(s1["y"] - s0["y"])
    samples = max(2, min(9, int(mb.get("samples", 4))))
    if math.hypot(vx, vy) < 0.35:
        return 0.0, 0.0, 1
    return vx, vy, samples


def _render_tight_sprite(
    ly: dict[str, Any],
    st_cur: dict[str, float],
    local_frame: int,
    global_frame: int,
    W: int,
    H: int,
    fps: int,
    qc_stats: dict[str, Any],
    library_dir: str,
    nested_comps: dict[str, dict[str, Any]],
    states: dict[str, dict[str, float]],
    glyph_atlas: GlyphAtlas,
) -> tuple[Image.Image | None, int, int]:
    """Rasterize a layer as a tight appearance-only RGBA sprite `(img, offset_x, offset_y)`.

    Excludes animated `(x, y, rotation_z, opacity, shadow, glow, blur, kinetic_dy)` so the GPU
    performs transforms, shadows, glow, blur, and directional motion blur with zero re-rasterization!
    """
    ltype = ly.get("type")
    ts = ly.get("text_style") or {}
    amode = ts.get("animation_mode", "none")

    # Ultra-fast GlyphAtlas tight path for plain text/rich_text/caption (supports Hindi & Marathi conjuncts!)
    if ltype in ("text", "rich_text", "caption") and ly.get("rich_spans"):
        max_w = int(ts.get("max_width") or ly.get("width") or (W - 120))
        return render_rich_spans_rgba(
            ly["rich_spans"], W, H, 0, 0,
            hex_to_rgba(ly.get("color") or "#F2F8FA", 1.0),
            ts, get_font, has_devanagari, hex_to_rgba, 1.0, local_frame, ly.get("keyframes") or {}, eval_track, max_w=max_w, tight=True,
        )

    _has_complex_text_fx = bool(
        ly.get("fill")
        or ts.get("highlights")
        or ts.get("text_path")
        or ts.get("reveal_mask")
        or ts.get("shape_transition")
        or ts.get("text_backdrop")
        or (float((ts.get("stroke_outline") or {}).get("width") or 0.0) > 0.0)
        or any(k in (ly.get("keyframes") or {}) for k in ("letter_spacing", "line_height", "text_path_offset", "shape_transition_progress"))
    )
    if ltype in ("text", "rich_text", "caption") and not _has_complex_text_fx and amode in ("none", "kinetic"):
        raw_txt = str(ly.get("text") or "")
        if not raw_txt:
            return None, 0, 0
        fsize = int(float(eval_track((ly.get("keyframes") or {}).get("font_size"), local_frame, ts.get("font_size", 42))))
        fweight = int(ts.get("font_weight", 600))
        lspace = float(ts.get("letter_spacing", 0.0))
        is_deva = has_devanagari(raw_txt) or ts.get("language") in ("hi", "mr")
        font = get_font(fsize, fweight, is_deva, ts.get('font_family'), ts.get('font_fallback'))
        max_w = int(ts.get("max_width") or ly.get("width") or (W - 120))
        tmp_d = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
        lines = wrap_lines(tmp_d, raw_txt, font, max_w, lspace) if ts.get("wrap", True) else raw_txt.split("\n")
        lh = int(fsize * float(ts.get("line_height", 1.25)))
        fill_col = hex_to_rgba(ly.get("color") or "#F2F8FA", 1.0)
        if fsize < 14:
            qc_stats["small_text_count"] += 1
        fb_font = get_font(fsize, fweight, False) if is_deva else None
        sp, ox, oy = glyph_atlas.render_text_tight(
            lines, font, fill_col, align=ts.get("align", "left"),
            max_w=max_w, lh=lh, letter_spacing=lspace, devanagari=is_deva, pad=12,
            fallback_font=fb_font,
        )
        return sp, ox, oy

    # General tight-sprite path for cards, shapes, pills with fill, buttons, images, etc.
    pad = 40
    ly_clean = dict(ly)
    ly_clean["shadow"] = None
    ly_clean["glow"] = None
    ly_clean["blur"] = 0.0
    if amode == "kinetic":
        ts_c = dict(ts)
        ts_c["animation_mode"] = "none"
        ly_clean["text_style"] = ts_c

    st_local = dict(st_cur)
    st_local["x"] = float(pad)
    st_local["y"] = float(pad)
    st_local["scale_x"] = 1.0
    st_local["scale_y"] = 1.0
    st_local["rotation_z"] = 0.0
    st_local["opacity"] = 1.0
    st_local["glow_boost"] = 1.0

    # Render onto a right-sized local canvas (much smaller than 1080x1920!)
    lw = max(64, int(math.ceil(st_cur["width"] or (ts.get("max_width") or W - 120))))
    if ltype in ("text", "rich_text", "caption"):
        _fsz = int(float(eval_track((ly.get("keyframes") or {}).get("font_size"), local_frame, ts.get("font_size", 42))))
        _deva = has_devanagari(str(ly.get("text") or "")) or ts.get("language") in ("hi", "mr")
        _fnt = get_font(_fsz, int(ts.get("font_weight", 600)), _deva)
        _lsm = float(eval_track((ly.get("keyframes") or {}).get("letter_spacing"), local_frame, ts.get("letter_spacing", 0.0)))
        _td = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
        _raw = str(ly.get("text") or "")
        _lns = wrap_lines(_td, _raw, _fnt, lw, _lsm) if ts.get("wrap", True) else _raw.split("\n")
        _lhm = float(eval_track((ly.get("keyframes") or {}).get("line_height"), local_frame, ts.get("line_height", 1.25)))
        _est_h = int(math.ceil(max(1, len(_lns)) * _fsz * max(0.9, _lhm) + _fsz * 0.8 + 80))
        lh_box = max(64, int(math.ceil(st_cur["height"] or 0)), _est_h)
    else:
        lh_box = max(64, int(math.ceil(st_cur["height"] or 240)))
    cw = min(W + pad * 2, lw + pad * 2 + 160)
    ch = min(H + pad * 2, lh_box + pad * 2 + 160)
    rendered = render_layer_to_rgba(ly_clean, st_local, local_frame, global_frame, cw, ch, fps, qc_stats, library_dir, nested_comps, {ly["layer_id"]: st_local}, None)
    if rendered is None:
        return None, 0, 0
    bbox = rendered.getbbox()
    if not bbox:
        return None, 0, 0
    x0, y0, x1, y1 = max(0, bbox[0] - 4), max(0, bbox[1] - 4), min(rendered.width, bbox[2] + 4), min(rendered.height, bbox[3] + 4)
    return rendered.crop((x0, y0, x1, y1)), x0 - pad, y0 - pad




def apply_safe_margin_clamp(layers: list[dict[str, Any]], states: dict[str, dict[str, float]], W: int, H: int) -> None:
    """Declarative `safe_margin_clamp`: keeps opted-in layers inside title-safe screen bounds."""
    is_portrait = H > W
    sl = W * 0.045
    sr = W * 0.955
    st_top = H * (0.095 if is_portrait else 0.045)
    sb = H * (0.88 if is_portrait else 0.94)
    for ly in layers:
        if not ly.get("safe_margin_clamp"):
            continue
        lid = ly.get("layer_id")
        if lid not in states:
            continue
        st = states[lid]
        w = max(0.0, float(st.get("width") or ly.get("width") or (ly.get("text_style") or {}).get("max_width") or 120.0)) * abs(float(st.get("scale_x", 1.0)))
        h = max(0.0, float(st.get("height") or ly.get("height") or ((ly.get("text_style") or {}).get("font_size", 42) * 1.4))) * abs(float(st.get("scale_y", 1.0)))
        st["x"] = max(sl, min(max(sl, sr - w), float(st["x"])))
        st["y"] = max(st_top, min(max(st_top, sb - h), float(st["y"])))


def _render_scene_frame_core(
    scene: dict[str, Any],
    local_frame: int,
    global_frame: int,
    W: int,
    H: int,
    fps: int,
    default_bg: str,
    qc_stats: dict[str, Any],
    library_dir: str,
    nested_comps: dict[str, dict[str, Any]],
    plate_rgb: bytes | None = None,
    plate_frames: list[Path] | None = None,
    audio_env: list[float] | None = None,
    gpu_comp: ModernGLCompositor | None = None,
    layer_cache: _LRULayerCache | None = None,
    glyph_atlas: GlyphAtlas | None = None,
    profiler: StageProfiler | None = None,
    plate_track: dict[str, Any] | None = None,
    cube_lut_path: str | None = None,
    persistent_layers: list[dict[str, Any]] | None = None,
) -> tuple[bytes, Image.Image | None]:
    """Render one frame using v4.0 GPU tight-sprite/gradient/shadow/glow/motion-blur pipeline."""
    bg_rgba = hex_to_rgba(scene.get("background_color") or default_bg or "#06121F")
    te0 = time.monotonic()
    layer_map = {ly["layer_id"]: ly for ly in scene.get("layers", [])}
    states = evaluate_scene_layers(scene, local_frame, fps, audio_env=audio_env, global_frame=global_frame)
    apply_safe_margin_clamp(scene.get("layers", []), states, W, H)
    cam = scene.get("camera") or {}
    ckfs = cam.get("keyframes") or {}
    zoom = float(eval_track(ckfs.get("zoom"), local_frame, cam.get("zoom", 1.0)))
    crot = float(eval_track(ckfs.get("rotation_z"), local_frame, (cam.get("rotation") or [0, 0, 0])[2]))
    cpos = eval_track(ckfs.get("pos"), local_frame, None)
    is_3d_plate_scene = scene.get("renderer", "2d") != "2d"
    has_2d_cam = (not is_3d_plate_scene) and (abs(zoom - 1.0) > 0.002 or abs(crot) > 0.05 or cpos is not None)
    dof = cam.get("dof") or {}
    dof_enabled = bool(dof.get("enabled", False))
    dof_focus = float(dof.get("focus_distance", 5.0))
    dof_ap = max(0.5, float(dof.get("aperture", 2.8)))
    layers = sorted(scene.get("layers", []), key=lambda l: int(l.get("z_index", 0)))
    referenced_masks = {l.get("mask_layer_id") for l in layers if l.get("mask_layer_id")}
    if profiler:
        profiler.add("layer_eval_s", time.monotonic() - te0)

    if glyph_atlas is None:
        glyph_atlas = GlyphAtlas()
    use_gpu_stream = gpu_comp is not None

    if use_gpu_stream and gpu_comp is not None:
        tg0 = time.monotonic()
        gpu_comp.begin_frame(bg_rgba)
        if plate_rgb is not None and not any(l.get("type") == "plate_3d" for l in layers):
            gpu_comp.upload_plate_rgb(plate_rgb)
        if profiler:
            profiler.add("gpu_upload_s", time.monotonic() - tg0)

        # Pre-upload any referenced mask layers into GPU texture cache (per matte_mode)
        needed_mask_modes = {(l.get("mask_layer_id"), l.get("matte_mode", "alpha")) for l in layers if l.get("mask_layer_id")}
        mask_gpu_tex: dict[tuple[str, str], Any] = {}
        for ly in layers:
            lid = ly["layer_id"]
            if lid in referenced_masks:
                mst = states[lid]
                base_mkey = _appearance_cache_key(ly, mst, local_frame, W, H, strip_transform=False)
                mb = None
                for (ml, mm) in needed_mask_modes:
                    if ml != lid:
                        continue
                    mmkey = f"{base_mkey}:{mm}" if base_mkey else None
                    if mmkey and gpu_comp.has_cached_texture(mmkey):
                        mask_gpu_tex[(lid, mm)] = gpu_comp._layer_tex_cache[mmkey]
                    else:
                        if mb is None:
                            mb = render_layer_to_rgba(ly, mst, local_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, states, plate_frames)
                        if mb is not None:
                            mtex_img = mb if mm == "alpha" else _matte_texture_for_mode(mb, mm)
                            mask_gpu_tex[(lid, mm)] = gpu_comp._get_or_upload_layer_tex(mmkey, mtex_img)

        for ly in layers:
            ltype = ly.get("type")
            if ltype == "mask":
                continue
            if not ly.get("visible", True):
                continue
            if local_frame < int(ly.get("start_frame", 0)) or local_frame >= int(ly.get("end_frame", 10**9)):
                continue
            st_cur = states[ly["layer_id"]]
            if st_cur["opacity"] <= 0.005:
                continue

            # 1) GPU Gradient Shader (0 CPU raster, 0 bytes uploaded!)
            if ltype == "gradient":
                tsg = time.monotonic()
                grad = ly.get("gradient") or {}
                raw_stops = grad.get("stops") or [{"at": 0.0, "color": "#06121F"}, {"at": 1.0, "color": "#102848"}]
                stops = [(float(s.get("at", 0.0)), hex_to_rgba(s.get("color"), None)) for s in raw_stops]
                gkfs = ly.get("keyframes") or {}
                g_ang = float(eval_track(gkfs.get("gradient_angle"), local_frame, grad.get("angle", 135.0)))
                g_sh = float(eval_track(gkfs.get("gradient_shift"), local_frame, 0.0))
                if abs(g_sh) > 1e-4:
                    stops = [((at_v + g_sh) % 1.0, col_v) for at_v, col_v in stops]
                    stops.sort(key=lambda item: item[0])
                gx0 = float(st_cur.get("x", 0.0))
                gy0 = float(st_cur.get("y", 0.0))
                gw = float(st_cur.get("width", 0.0)) * float(st_cur.get("scale_x", 1.0))
                gh = float(st_cur.get("height", 0.0)) * float(st_cur.get("scale_y", 1.0))
                g_rect = (gx0, gy0, gx0 + gw, gy0 + gh) if (gw > 1.0 and gh > 1.0 and (abs(gx0) > 0.5 or abs(gy0) > 0.5 or gw < W - 0.5 or gh < H - 0.5)) else None
                gpu_comp.draw_gradient_gpu(
                    grad.get("kind", "linear"),
                    g_ang,
                    stops,
                    opacity=float(st_cur["opacity"]),
                    blend_mode=ly.get("blend_mode", "normal"),
                    rect=g_rect,
                )
                if profiler:
                    profiler.add("gpu_shader_s", time.monotonic() - tsg)
                continue

            # 2) GPU Frosted Glass SDF Shader (0 CPU blur/crop!)
            glass_spec = ly.get("glass")
            if glass_spec and glass_spec.get("enabled") and abs(st_cur.get("rotation_x", 0.0)) < 0.1 and abs(st_cur.get("rotation_y", 0.0)) < 0.1:
                tsg = time.monotonic()
                gx0, gy0 = st_cur["x"], st_cur["y"]
                gw = max(1.0, st_cur["width"] * st_cur["scale_x"])
                gh = max(1.0, st_cur["height"] * st_cur["scale_y"])
                tint_c = hex_to_rgba(glass_spec.get("tint", "rgba(255,255,255,0.10)"), 1.0)
                bcol_c = hex_to_rgba(glass_spec.get("border_color", "rgba(255,255,255,0.28)"), 1.0)
                gpu_comp.apply_frosted_glass(
                    box=(gx0, gy0, gx0 + gw, gy0 + gh),
                    radius=float(ly.get("corner_radius") or 24),
                    tint_rgba=tint_c, border_rgba=bcol_c,
                    border_width=float(glass_spec.get("border_width", 1.5)),
                    blur_radius=float(glass_spec.get("blur_radius", 16.0)),
                    opacity=float(st_cur["opacity"]),
                )
                if profiler:
                    profiler.add("gpu_shader_s", time.monotonic() - tsg)

            blur_r = float(ly.get("blur") or 0.0)
            if dof_enabled and ltype not in ("background", "gradient"):
                z_dist = abs(float(st_cur.get("z", 0.0)) - dof_focus)
                coc = (z_dist / max(0.5, dof_ap)) * 2.2
                if coc > 0.35:
                    blur_r = max(blur_r, min(18.0, coc))

            # 3) GPU Tight-Sprite Transform + Analytical Motion Blur + Shadow + Glow + Mask!
            _ts_route = ly.get("text_style") or {}
            _force_full_canvas = bool(_ts_route.get("text_path") or ltype == "map_geo")
            if ltype in _GPU_SPRITE_TYPES and not _force_full_canvas and not (ltype == "ui_cursor" and (ly.get("cursor_fx") or {}).get("target_layer_id")):
                skey = _appearance_cache_key(ly, st_cur, local_frame, W, H, strip_transform=True)
                if skey is not None:
                    sprite_img = None
                    off_x, off_y = 0, 0
                    meta_key = skey + "_meta"
                    if gpu_comp.has_cached_sprite(skey) and layer_cache is not None:
                        hit_m, meta_val = layer_cache.get(meta_key)
                        if hit_m:
                            off_x, off_y = meta_val
                    else:
                        tr0 = time.monotonic()
                        sprite_img, off_x, off_y = _render_tight_sprite(
                            ly, st_cur, local_frame, global_frame, W, H, fps,
                            qc_stats, library_dir, nested_comps, states, glyph_atlas,
                        )
                        if profiler:
                            profiler.add("layer_raster_s", time.monotonic() - tr0)
                        if sprite_img is None:
                            continue
                        if layer_cache is not None:
                            layer_cache.put(meta_key, (off_x, off_y))

                    # Kinetic text offset applied on GPU (avoids 18x re-rasterization!)
                    kinetic_dy = 0.0
                    ts_l = ly.get("text_style") or {}
                    if ltype in ("text", "rich_text", "caption") and ts_l.get("animation_mode") == "kinetic":
                        lf_rel = max(0, local_frame - int(ly.get("start_frame", 0)))
                        kinetic_dy = (1.0 - apply_easing(min(1.0, lf_rel / 18.0), {"type": "overshoot"})) * 26.0

                    vx, vy, mb_s = _eval_velocity_px(scene, ly, local_frame, fps, audio_env, global_frame)
                    # Audio-reactive glow boost merged with layer glow
                    glow_spec = ly.get("glow")
                    gb = float(st_cur.get("glow_boost", 1.0))
                    if gb > 1.05 and not glow_spec:
                        glow_spec = {"radius": min(24.0, (gb - 1.0) * 10.0), "color": ly.get("color") or "#5EF0D2", "intensity": min(1.0, (gb - 1.0) * 0.6)}
                    # Avoid double-shadowing card types whose borders/fills are already crisp
                    m_lid_cur = ly.get("mask_layer_id")
                    m_mode_cur = ly.get("matte_mode", "alpha")
                    m_tex = mask_gpu_tex.get((m_lid_cur, m_mode_cur)) if m_lid_cur else None
                    # Pivot around sprite center
                    ent_cur = gpu_comp._sprite_tex_cache.get(skey)
                    piv_x = (ent_cur[1] if ent_cur else (sprite_img.width if sprite_img else 10)) * 0.5
                    piv_y = (ent_cur[2] if ent_cur else (sprite_img.height if sprite_img else 10)) * 0.5

                    ts0 = time.monotonic()
                    # Live 3D->2D socket lock & occlusion + leader line
                    vis_3d, sock_xy = resolve_anchor_3d(ly, st_cur, plate_track, local_frame)
                    if not vis_3d:
                        continue
                    if sock_xy is not None and (ly.get("anchor_3d") or {}).get("draw_leader", True):
                        a3 = ly["anchor_3d"]
                        l_ov = build_leader_overlay(
                            W, H, sock_xy[0], sock_xy[1],
                            st_cur["x"], st_cur["y"], max(80.0, st_cur["width"]), max(36.0, st_cur["height"]),
                            hex_to_rgba(a3.get("leader_color", "#5EF0D2"), st_cur["opacity"]),
                            int(a3.get("leader_width", 2)),
                        )
                        gpu_comp.composite_cached_layer(None, l_ov, "normal", 1.0, blur_radius=0.0)
                    # Specular glass sheen (keyframeable + audio-reactive boost)
                    sh_spec = dict(ly.get("sheen") or {})
                    if sh_spec.get("enabled"):
                        sh_spec["position"] = float(st_cur.get("sheen_pos", sh_spec.get("position", 0.5)))
                        sh_spec["intensity"] = float(sh_spec.get("intensity", 0.55)) + float(st_cur.get("sheen_boost", 0.0))
                    mt_spec_g = ly.get("motion_trail")
                    if mt_spec_g and int(mt_spec_g.get("samples") or 0) > 0:
                        n_tr = min(12, int(mt_spec_g["samples"]))
                        step_tr = max(0.25, float(mt_spec_g.get("step_frames", 1.0)))
                        decay_tr = max(0.1, min(0.95, float(mt_spec_g.get("decay", 0.62))))
                        for ti in range(n_tr, 0, -1):
                            tf_g = max(0.0, float(local_frame) - ti * step_tr)
                            tst_g = evaluate_scene_layers(scene, tf_g, fps, audio_env=audio_env, global_frame=global_frame).get(ly["layer_id"])
                            if not tst_g:
                                continue
                            op_g = float(tst_g["opacity"]) * (decay_tr ** ti) * 0.65
                            if op_g <= 0.01:
                                continue
                            gpu_comp.composite_sprite_gpu(
                                sprite_key=skey,
                                img=sprite_img if ti == n_tr else None,
                                dst_x=tst_g["x"] + off_x,
                                dst_y=tst_g["y"] + off_y + kinetic_dy,
                                scale_x=tst_g["scale_x"],
                                scale_y=tst_g["scale_y"],
                                pivot_x=piv_x,
                                pivot_y=piv_y,
                                rotation_deg=tst_g["rotation_z"],
                                opacity=op_g,
                                blend_mode=ly.get("blend_mode", "normal"),
                                blur_radius=blur_r + ti * 0.8,
                                vel_px=(0.0, 0.0),
                                mb_samples=1,
                                mask_tex=m_tex,
                                shadow_spec=None,
                                glow_spec=None,
                                hex_to_rgba_fn=hex_to_rgba,
                                rotation_x_deg=float(tst_g.get("rotation_x", 0.0)),
                                rotation_y_deg=float(tst_g.get("rotation_y", 0.0)),
                                perspective_px=float(tst_g.get("perspective_px", 1200.0)),
                                sheen_spec=None,
                            )
                            sprite_img = None
                    gpu_comp.composite_sprite_gpu(
                        sprite_key=skey,
                        img=sprite_img,
                        dst_x=st_cur["x"] + off_x,
                        dst_y=st_cur["y"] + off_y + kinetic_dy,
                        scale_x=st_cur["scale_x"],
                        scale_y=st_cur["scale_y"],
                        pivot_x=piv_x,
                        pivot_y=piv_y,
                        rotation_deg=st_cur["rotation_z"],
                        opacity=st_cur["opacity"],
                        blend_mode=ly.get("blend_mode", "normal"),
                        blur_radius=blur_r,
                        vel_px=(vx, vy),
                        mb_samples=mb_s,
                        mask_tex=m_tex,
                        shadow_spec=ly.get("shadow"),
                        glow_spec=glow_spec,
                        hex_to_rgba_fn=hex_to_rgba,
                        rotation_x_deg=float(st_cur.get("rotation_x", 0.0)),
                        rotation_y_deg=float(st_cur.get("rotation_y", 0.0)),
                        perspective_px=float(st_cur.get("perspective_px", 1200.0)),
                        sheen_spec=sh_spec if sh_spec.get("enabled") else None,
                    )
                    if profiler:
                        profiler.add("gpu_shader_s", time.monotonic() - ts0)
                    continue

            # 4) Fallback full-layer cached upload (particles, svg_graphic, ui_connector, etc.)
            ckey = _appearance_cache_key(ly, st_cur, local_frame, W, H, strip_transform=False)
            rendered = None
            if not (ckey and gpu_comp.has_cached_texture(ckey)):
                tr0 = time.monotonic()
                rendered = render_layer_to_rgba(ly, st_cur, local_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, states, plate_frames, all_layers=layer_map)
                if profiler:
                    profiler.add("layer_raster_s", time.monotonic() - tr0)
                if rendered is None:
                    continue
            ts0 = time.monotonic()
            gpu_comp.composite_cached_layer(ckey, rendered, ly.get("blend_mode", "normal"), 1.0, blur_radius=blur_r)
            if profiler:
                profiler.add("gpu_shader_s", time.monotonic() - ts0)

        if has_2d_cam:
            tcm = time.monotonic()
            c_pan_x = float(cpos[0]) * 40.0 if isinstance(cpos, (list, tuple)) and len(cpos) >= 1 else 0.0
            c_pan_y = float(cpos[1]) * 40.0 if isinstance(cpos, (list, tuple)) and len(cpos) >= 2 else 0.0
            gpu_comp.apply_camera_2d_gpu(zoom=zoom, pan_x=c_pan_x, pan_y=c_pan_y, rot_deg=crot, bg_rgba=bg_rgba)
            if profiler:
                profiler.add("gpu_shader_s", time.monotonic() - tcm)
        sd_fx = scene.get("metadata", {}).get("distortion") if isinstance(scene.get("metadata"), dict) else None
        if sd_fx and sd_fx.get("type", "none") != "none":
            tsg = time.monotonic()
            gpu_comp.apply_distortion_gpu(sd_fx, global_frame)
            if profiler:
                profiler.add("gpu_shader_s", time.monotonic() - tsg)
        pg = scene.get("post_grade") or {}
        if pg.get("enabled"):
            tsg = time.monotonic()
            gpu_comp.apply_film_post_gpu(pg, grain_seed=float(global_frame * 13 + 7), cube_lut_path=cube_lut_path)
            if profiler:
                profiler.add("gpu_shader_s", time.monotonic() - tsg)
        if persistent_layers:
            _ps = {"scene_id": "_persistent", "renderer": "2d", "layers": persistent_layers}
            _pstates = evaluate_scene_layers(_ps, float(global_frame), fps, audio_env=audio_env, global_frame=global_frame)
            for _ply in sorted(persistent_layers, key=lambda l: int(l.get("z_index", 0))):
                if not _ply.get("visible", True):
                    continue
                if global_frame < int(_ply.get("start_frame", 0)) or global_frame >= int(_ply.get("end_frame", 10**9)):
                    continue
                _pst = _pstates[_ply["layer_id"]]
                if _pst["opacity"] <= 0.005:
                    continue
                _pck = _appearance_cache_key(_ply, _pst, global_frame, W, H, strip_transform=True)
                if _ply.get("type") in _GPU_SPRITE_TYPES and _pck is not None:
                    _p_img = None
                    _pox, _poy = 0, 0
                    if gpu_comp.has_cached_sprite(_pck) and layer_cache is not None:
                        _hm, _mv = layer_cache.get(_pck + "_meta")
                        if _hm:
                            _pox, _poy = _mv
                    else:
                        _p_img, _pox, _poy = _render_tight_sprite(_ply, _pst, global_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, _pstates, glyph_atlas)
                        if _p_img is not None and layer_cache is not None:
                            layer_cache.put(_pck + "_meta", (_pox, _poy))
                    if _p_img is not None or gpu_comp.has_cached_sprite(_pck):
                        _pent = gpu_comp._sprite_tex_cache.get(_pck)
                        _pw = _pent[1] if _pent else (_p_img.width if _p_img else 10)
                        _ph = _pent[2] if _pent else (_p_img.height if _p_img else 10)
                        gpu_comp.composite_sprite_gpu(
                            sprite_key=_pck, img=_p_img,
                            dst_x=_pst["x"] + _pox, dst_y=_pst["y"] + _poy,
                            scale_x=_pst["scale_x"], scale_y=_pst["scale_y"],
                            pivot_x=_pw * 0.5, pivot_y=_ph * 0.5,
                            rotation_deg=_pst["rotation_z"], opacity=_pst["opacity"],
                            blend_mode=_ply.get("blend_mode", "normal"),
                            blur_radius=float(_ply.get("blur") or 0.0),
                            vel_px=(0.0, 0.0), mb_samples=0, mask_tex=None,
                            shadow_spec=_ply.get("shadow"), glow_spec=_ply.get("glow"),
                            hex_to_rgba_fn=hex_to_rgba,
                        )
                        continue
                _p_full = render_layer_to_rgba(_ply, _pst, global_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, _pstates)
                if _p_full is not None:
                    gpu_comp.composite_cached_layer(None, _p_full, _ply.get("blend_mode", "normal"), 1.0, blur_radius=0.0)
        trb = time.monotonic()
        rgb_bytes = gpu_comp.end_frame_rgb_bytes()
        if profiler:
            profiler.add("gpu_readback_s", time.monotonic() - trb)
        return rgb_bytes, None

    # ---------------- CPU RGBA Compositing Path ----------------
    img = Image.new("RGBA", (W, H), bg_rgba)
    mask_buffers: dict[str, Image.Image] = {}
    for ly in layers:
        if ly.get("type") == "mask" or ly.get("layer_id") in referenced_masks:
            mb = render_layer_to_rgba(ly, states[ly["layer_id"]], local_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, states, plate_frames)
            if mb is not None:
                mask_buffers[ly["layer_id"]] = mb

    if plate_rgb is not None and not any(l.get("type") == "plate_3d" for l in layers):
        img.alpha_composite(Image.frombytes("RGB", (W, H), plate_rgb).convert("RGBA"))
    elif plate_frames and not any(l.get("type") == "plate_3d" for l in layers):
        pidx = min(len(plate_frames) - 1, max(0, local_frame))
        pimg = Image.open(plate_frames[pidx]).convert("RGBA")
        if pimg.size != (W, H):
            pimg = pimg.resize((W, H), Image.Resampling.LANCZOS)
        img.alpha_composite(pimg)

    for ly in layers:
        if ly.get("type") == "mask":
            continue
        if not ly.get("visible", True):
            continue
        if local_frame < int(ly.get("start_frame", 0)) or local_frame >= int(ly.get("end_frame", 10**9)):
            continue
        st_cur = states[ly["layer_id"]]
        if st_cur["opacity"] <= 0.005:
            continue
        glass_spec = ly.get("glass")
        if glass_spec and glass_spec.get("enabled"):
            gx0, gy0 = st_cur["x"], st_cur["y"]
            gw = max(1.0, st_cur["width"] * st_cur["scale_x"])
            gh = max(1.0, st_cur["height"] * st_cur["scale_y"])
            g_img = apply_frosted_glass(img, (gx0, gy0, gx0 + gw, gy0 + gh), int(ly.get("corner_radius") or 24), glass_spec, st_cur["opacity"])
            composite_blend(img, g_img, "normal")

        vx, vy, mb_s = _eval_velocity_px(scene, ly, local_frame, fps, audio_env, global_frame)
        need_mb = mb_s > 1
        ckey = None if (need_mb or st_cur.get("glow_boost", 1.0) > 1.05) else _appearance_cache_key(ly, st_cur, local_frame, W, H, strip_transform=False)
        rendered = None
        hit = False
        if ckey and layer_cache is not None:
            hit, rendered = layer_cache.get(ckey)
        if not hit:
            tr0 = time.monotonic()
            if need_mb:
                mb = ly.get("motion_blur") or {}
                n_samp = max(2, min(8, int(mb.get("samples", 4))))
                shutter = max(0.0, min(1.0, float(mb.get("shutter_angle", 180.0)) / 360.0))
                acc: np.ndarray | None = None
                for si in range(n_samp):
                    sub_f = float(local_frame) + ((si / float(n_samp - 1)) - 0.5) * shutter
                    sub_states = evaluate_scene_layers(scene, sub_f, fps, audio_env=audio_env, global_frame=global_frame)
                    sub_im = render_layer_to_rgba(ly, sub_states[ly["layer_id"]], int(round(max(0, sub_f))), global_frame, W, H, fps, qc_stats, library_dir, nested_comps, sub_states, plate_frames)
                    if sub_im is None:
                        continue
                    arr = np.asarray(sub_im, dtype=np.float32)
                    acc = arr if acc is None else (acc + arr)
                rendered = Image.fromarray(np.clip(acc / float(n_samp), 0, 255).astype(np.uint8), "RGBA") if acc is not None else None
            else:
                rendered = render_layer_to_rgba(ly, st_cur, local_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, states, plate_frames, all_layers=layer_map)
            if rendered is not None:
                gb = float(st_cur.get("glow_boost", 1.0))
                if gb > 1.05:
                    glow_copy = rendered.filter(ImageFilter.GaussianBlur(radius=min(24.0, (gb - 1.0) * 10.0)))
                    rendered = Image.alpha_composite(glow_copy, rendered)
                if dof_enabled and ly.get("type") not in ("background", "gradient"):
                    z_dist = abs(float(st_cur.get("z", 0.0)) - dof_focus)
                    coc = (z_dist / max(0.5, dof_ap)) * 2.2
                    if coc > 0.35:
                        rendered = rendered.filter(ImageFilter.GaussianBlur(radius=min(18.0, coc)))
            if profiler:
                profiler.add("layer_raster_s", time.monotonic() - tr0)
            if ckey and layer_cache is not None:
                layer_cache.put(ckey, rendered)
        if rendered is None:
            continue
        mt_spec = ly.get("motion_trail")
        if mt_spec and int(mt_spec.get("samples") or 0) > 0:
            n_tr = min(12, int(mt_spec["samples"]))
            step_tr = max(0.25, float(mt_spec.get("step_frames", 1.0)))
            decay_tr = max(0.1, min(0.95, float(mt_spec.get("decay", 0.62))))
            for ti in range(n_tr, 0, -1):
                tf = max(0.0, float(local_frame) - ti * step_tr)
                tst = evaluate_scene_layers(scene, tf, fps, audio_env=audio_env, global_frame=global_frame).get(ly["layer_id"])
                if not tst:
                    continue
                tst = dict(tst)
                tst["opacity"] = tst["opacity"] * (decay_tr ** ti) * 0.65
                if tst["opacity"] <= 0.01:
                    continue
                tim = render_layer_to_rgba(ly, tst, int(round(tf)), global_frame, W, H, fps, qc_stats, library_dir, nested_comps, states, plate_frames, all_layers=layer_map)
                if tim is not None:
                    composite_blend(img, tim, ly.get("blend_mode", "normal"))
        mlid = ly.get("mask_layer_id")
        if mlid and mlid in mask_buffers:
            ma = _extract_matte_channel(mask_buffers[mlid], ly.get("matte_mode", "alpha"))
            rc = rendered.copy()
            rc.putalpha(ImageChops.multiply(rc.getchannel("A"), ma))
            rendered = rc
        if gpu_comp is not None:
            img = gpu_comp.composite(img, rendered, ly.get("blend_mode", "normal"), 1.0)
        else:
            composite_blend(img, rendered, ly.get("blend_mode", "normal"))

    if has_2d_cam:
        z = max(0.5, min(3.0, zoom))
        cw_s, ch_s = max(1, int(round(W / z))), max(1, int(round(H / z)))
        pan_x = float(cpos[0]) * 40.0 if isinstance(cpos, list) else 0.0
        pan_y = float(cpos[1]) * 40.0 if isinstance(cpos, list) and len(cpos) > 1 else 0.0
        left = max(0, min(W - cw_s, int(round((W - cw_s) * 0.5 + pan_x))))
        top = max(0, min(H - ch_s, int(round((H - ch_s) * 0.5 + pan_y))))
        if z > 1.002:
            img = img.crop((left, top, left + cw_s, top + ch_s)).resize((W, H), Image.Resampling.BICUBIC)
        elif z < 0.998:
            sw, sh = int(round(W * z)), int(round(H * z))
            small = img.resize((sw, sh), Image.Resampling.BICUBIC)
            bg = Image.new("RGBA", (W, H), bg_rgba)
            bg.alpha_composite(small, dest=((W - sw) // 2, (H - sh) // 2))
            img = bg
        if abs(crot) > 0.05:
            img = img.rotate(-crot, resample=Image.Resampling.BICUBIC, fillcolor=bg_rgba)

    return img.convert("RGB").tobytes(), img


def render_scene_frame(
    scene: dict[str, Any], local_frame: int, global_frame: int, W: int, H: int, fps: int,
    default_bg: str, qc_stats: dict[str, Any], library_dir: str, nested_comps: dict[str, dict[str, Any]],
    plate_frames: list[Path] | None = None, audio_env: list[float] | None = None, gpu_comp: ModernGLCompositor | None = None,
) -> Image.Image:
    rgb_bytes, img = _render_scene_frame_core(
        scene, local_frame, global_frame, W, H, fps, default_bg, qc_stats,
        library_dir, nested_comps, plate_rgb=None, plate_frames=plate_frames,
        audio_env=audio_env, gpu_comp=gpu_comp,
    )
    return img if img is not None else Image.frombytes("RGB", (W, H), rgb_bytes).convert("RGBA")



def _extract_matte_channel(mask_img: Image.Image, matte_mode: str = "alpha") -> Image.Image:
    """Extract matte alpha channel for alpha, alpha_inverted, luma, luma_inverted."""
    mm = str(matte_mode or "alpha")
    if mm == "luma":
        return mask_img.convert("L")
    if mm == "luma_inverted":
        return ImageChops.invert(mask_img.convert("L"))
    if mm == "alpha_inverted":
        return ImageChops.invert(mask_img.getchannel("A"))
    return mask_img.getchannel("A")


def _matte_texture_for_mode(mask_img: Image.Image, matte_mode: str = "alpha") -> Image.Image:
    ch = _extract_matte_channel(mask_img, matte_mode)
    out = Image.new("RGBA", mask_img.size, (255, 255, 255, 0))
    out.putalpha(ch)
    return out

def blend_transition(prev_img: Image.Image, cur_img: Image.Image, tr_spec: dict[str, Any], progress: float) -> Image.Image:
    t = max(0.0, min(1.0, apply_easing(progress, tr_spec.get("easing"))))
    ttype = tr_spec.get("type", "none")
    W, H = cur_img.size
    if ttype in ("dissolve", "shared_object"):
        return Image.blend(prev_img, cur_img, t)
    if ttype in ("wipe", "blade", "mask"):
        direction = tr_spec.get("mask_direction", "left")
        out = prev_img.copy()
        if direction == "right":
            x = int(W * (1.0 - t))
            out.paste(cur_img.crop((x, 0, W, H)), (x, 0))
        elif direction == "up":
            y = int(H * t)
            out.paste(cur_img.crop((0, 0, W, y)), (0, 0))
        elif direction == "down":
            y = int(H * (1.0 - t))
            out.paste(cur_img.crop((0, y, W, H)), (0, y))
        elif direction == "radial":
            mask = Image.new("L", (W, H), 0)
            r = math.hypot(W, H) * 0.5 * t
            ImageDraw.Draw(mask).ellipse((W * 0.5 - r, H * 0.5 - r, W * 0.5 + r, H * 0.5 + r), fill=255)
            out = Image.composite(cur_img, prev_img, mask)
        else:
            x = int(W * t)
            out.paste(cur_img.crop((0, 0, x, H)), (0, 0))
        return out
    return cur_img


# ---------------------------------------------------------------------------
# Main Pipeline v4.0 (GPU Tight Sprites + GlyphAtlas + Parallel SHA-256 + Dirty Segments)
# ---------------------------------------------------------------------------


def _composite_persistent_layers(
    frame_img: Image.Image,
    persistent_layers: list[dict[str, Any]],
    global_frame: int,
    W: int,
    H: int,
    fps: int,
    qc_stats: dict[str, Any],
    library_dir: str,
    nested_comps: dict[str, dict[str, Any]],
    audio_env: list[float] | None = None,
) -> Image.Image:
    if not persistent_layers:
        return frame_img
    ps = {"scene_id": "_persistent", "renderer": "2d", "layers": persistent_layers}
    pstates = evaluate_scene_layers(ps, float(global_frame), fps, audio_env=audio_env, global_frame=global_frame)
    out = frame_img
    for ly in sorted(persistent_layers, key=lambda l: int(l.get("z_index", 0))):
        rendered = render_layer_to_rgba(ly, pstates[ly["layer_id"]], global_frame, global_frame, W, H, fps, qc_stats, library_dir, nested_comps, pstates)
        if rendered is not None:
            out = out.copy()
            composite_blend(out, rendered, ly.get("blend_mode", "normal"))
    return out


def _render_shared_object_overlay(
    prev_scene: dict[str, Any],
    cur_scene: dict[str, Any],
    prev_lf: int,
    cur_lf: int,
    gf: int,
    tr_spec: dict[str, Any],
    progress: float,
    W: int,
    H: int,
    fps: int,
    qc_stats: dict[str, Any],
    library_dir: str,
    nested_comps: dict[str, dict[str, Any]],
    audio_env: list[float] | None = None,
) -> Image.Image | None:
    """Interpolate matched `object_id` layers smoothly with optional parabolic `arc_px` flight."""
    t = max(0.0, min(1.0, apply_easing(progress, tr_spec.get("easing") or {"type": "cubic_bezier", "bezier": [0.22, 1.0, 0.36, 1.0]})))
    explicit = set(tr_spec.get("shared_object_ids") or [])
    p_by_oid = {l["object_id"]: l for l in (prev_scene.get("layers") or []) if l.get("object_id")}
    c_by_oid = {l["object_id"]: l for l in (cur_scene.get("layers") or []) if l.get("object_id")}
    matched = sorted((explicit or set(p_by_oid.keys())) & set(p_by_oid.keys()) & set(c_by_oid.keys()))
    if not matched:
        return None
    p_states = evaluate_scene_layers(prev_scene, float(prev_lf), fps, audio_env=audio_env, global_frame=gf)
    c_states = evaluate_scene_layers(cur_scene, float(cur_lf), fps, audio_env=audio_env, global_frame=gf)
    arc_px = float(tr_spec.get("arc_px", -90.0))
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    has_any = False
    for oid in matched:
        pl, cl = p_by_oid[oid], c_by_oid[oid]
        ps_t, cs_t = p_states[pl["layer_id"]], c_states[cl["layer_id"]]
        tween_st = {}
        for k in ("x", "y", "z", "scale_x", "scale_y", "rotation_z", "width", "height", "opacity"):
            tween_st[k] = float(ps_t.get(k, 0.0)) + (float(cs_t.get(k, 0.0)) - float(ps_t.get(k, 0.0))) * t
        tween_st["y"] += math.sin(math.pi * t) * arc_px
        base_ly = dict(cl if t >= 0.5 else pl)
        base_ly["start_frame"] = 0
        base_ly["end_frame"] = 10**9
        if pl.get("corner_radius") is not None or cl.get("corner_radius") is not None:
            r0 = float(pl.get("corner_radius") or 0.0)
            r1 = float(cl.get("corner_radius") or 0.0)
            base_ly["corner_radius"] = r0 + (r1 - r0) * t
        pts_s = pl.get("text_style") or {}
        cts_s = cl.get("text_style") or {}
        if pts_s.get("font_size") or cts_s.get("font_size"):
            fs0 = float(pts_s.get("font_size") or 36.0)
            fs1 = float(cts_s.get("font_size") or fs0)
            tween_st["resolved_font_size"] = fs0 + (fs1 - fs0) * t
        im = render_layer_to_rgba(base_ly, tween_st, cur_lf, gf, W, H, fps, qc_stats, library_dir, nested_comps, c_states)
        if im is not None:
            overlay.alpha_composite(im)
            has_any = True
    return overlay if has_any else None

def run_bundle(bundle: dict[str, Any]) -> dict[str, Any]:
    global FFMPEG, FFPROBE, FONT_DIR
    FFMPEG = resolve_media_bin("ffmpeg", "STUDIO_FFMPEG", "/data/video-studio/bin/ffmpeg")
    FFPROBE = resolve_media_bin("ffprobe", "STUDIO_FFPROBE", "/data/video-studio/bin/ffprobe")
    FONT_DIR = resolve_font_dir("STUDIO_FONT_DIR", "/data/video-studio/fonts")
    _FONT_CACHE.clear()

    renderer_ver = "4.2.0"
    clear_anchor_cache()
    profiler = StageProfiler()
    t0 = time.monotonic()

    tl = bundle["timeline"]
    out_dir = Path(bundle["output_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    plate_paths: dict[str, str] = dict(bundle.get("plate_paths") or {})
    library_dir = str(bundle.get("library_dir") or "/data/spikes/studio/library")
    _ss_tmp = 2 if int(tl.get("supersample", 1)) == 2 else 1
    nested_comps = {}
    for _nc in (tl.get("nested_compositions") or []):
        if not _nc.get("composition_id"):
            continue
        if _ss_tmp != 1:
            _nc_s = scale_scene_coords(_nc, float(_ss_tmp))
            if _nc_s.get("width"):
                _nc_s["width"] = float(_nc_s["width"]) * _ss_tmp
            if _nc_s.get("height"):
                _nc_s["height"] = float(_nc_s["height"]) * _ss_tmp
            nested_comps[_nc["composition_id"]] = _nc_s
        else:
            nested_comps[_nc["composition_id"]] = _nc

    for sc in tl.get("scenes", []):
        if sc.get("renderer", "2d") != "2d" and sc.get("scene_id") not in plate_paths:
            raise RuntimeError(
                f"STRICT_RENDERER_ERROR: scene {sc.get('scene_id')} requires '{sc.get('renderer')}' with no verified 3D plate; refusing 2D CPU fallback"
            )

    W, H, fps = int(tl["width"]), int(tl["height"]), int(tl["fps"])
    ss_factor = 2 if int(tl.get("supersample", 1)) == 2 else 1
    RW, RH = W * ss_factor, H * ss_factor

    scenes_with_spans: list[tuple[dict[str, Any], int, int]] = []
    cur_f = 0
    for sc in tl["scenes"]:
        dur = int(sc["duration_frames"])
        scenes_with_spans.append((sc, cur_f, cur_f + dur))
        cur_f += dur
    total_frames = cur_f

    seg_start = max(0, int(bundle.get("start_frame", 0)))
    seg_end = min(total_frames, int(bundle.get("end_frame", total_frames)))
    seg_size = max(15, int(bundle.get("segment_frames") or tl.get("segment_frames") or 60))
    progress_file = Path(bundle["progress_file"]) if bundle.get("progress_file") else None
    sample_indices = set(np.linspace(seg_start, max(seg_start, seg_end - 1), min(8, max(1, seg_end - seg_start)), dtype=int).tolist())
    extra_kf = set(int(x) for x in (bundle.get("extra_keyframe_indices") or []))

    seg_cache_dir = Path(bundle["segment_cache_dir"]) if bundle.get("segment_cache_dir") else None
    if seg_cache_dir:
        seg_cache_dir.mkdir(parents=True, exist_ok=True)
    plate_hashes = {sid: _sha256_file(Path(pp)) for sid, pp in plate_paths.items() if pp and Path(pp).is_file()}

    ta0 = time.monotonic()
    audio_tracks = tl.get("audio_tracks") or []
    audio_wav = out_dir / "mix.wav"
    _audio_cache_dir = bundle.get("audio_cache_dir") or (str(seg_cache_dir) if seg_cache_dir else None)
    audio_qc = mix_audio_tracks(audio_tracks, fps, total_frames, library_dir, str(audio_wav), str(out_dir / "audio_qc.json"), master_audio=tl.get("master_audio"), audio_cache_dir=_audio_cache_dir) if audio_tracks else {"has_audio": False, "track_count": 0}
    has_audio_reactive = any(
        (ly.get("audio_reactive") or {}).get("enabled")
        for sc in tl.get("scenes", [])
        for ly in sc.get("layers", [])
    )
    audio_multiband = compute_audio_multiband_envelopes(audio_wav, fps, total_frames) if audio_qc.get("has_audio") else None
    if audio_multiband and audio_multiband.get("beat_frames"):
        audio_qc["beat_frames"] = audio_multiband["beat_frames"]
    audio_env = audio_multiband if has_audio_reactive else None
    profiler.add("audio_mix_s", time.monotonic() - ta0)

    nvenc_info = detect_nvenc_support(FFMPEG) if bool(bundle.get("prefer_nvenc", False)) else {"nvenc_available": False, "encoder": "libx264", "nvenc_preset": None, "reason": "not_requested"}
    video_encoder = nvenc_info["encoder"]
    nvenc_preset = nvenc_info.get("nvenc_preset")

    use_gpu_comp = bool(bundle.get("use_gpu_compositor", False))
    require_gpu = bool(bundle.get("require_gpu", False))
    gpu_comp: ModernGLCompositor | None = None
    gpu_comp_meta: dict[str, Any] | None = None
    if use_gpu_comp:
        gpu_comp = ModernGLCompositor(RW, RH, require_gpu=require_gpu, preferred_backend="egl")
        gpu_comp_meta = gpu_comp.metadata()

    plate_streams: dict[str, _PlateVideoStream] = {
        sid: _PlateVideoStream(pp, RW, RH, fps)
        for sid, pp in plate_paths.items()
        if pp and Path(pp).is_file()
    }
    scaled_scenes_cache: dict[str, dict[str, Any]] = {}
    layer_cache = _LRULayerCache(max_items=256)
    glyph_atlas = GlyphAtlas(page_size=2048, max_pages=4)
    hasher = ParallelFrameHasher()

    def _get_scaled_scene(sc: dict[str, Any]) -> dict[str, Any]:
        sid = str(sc.get("scene_id") or "")
        if ss_factor <= 1:
            return sc
        if sid not in scaled_scenes_cache:
            scaled_scenes_cache[sid] = _scale_scene_for_supersample(sc, ss_factor)
        return scaled_scenes_cache[sid]

    def _scene_at(gf: int) -> tuple[dict[str, Any], int, int, int]:
        for sc, s0, s1 in scenes_with_spans:
            if s0 <= gf < s1:
                return sc, s0, s1, gf - s0
        sc, s0, s1 = scenes_with_spans[-1]
        return sc, s0, s1, max(0, s1 - s0 - 1)

    def _emit_progress(done_f: int, stage: str = "rendering") -> None:
        if progress_file:
            span = max(1, seg_end - seg_start)
            try:
                progress_file.write_text(json.dumps({
                    "stage": stage, "frames_done": done_f, "total_frames": span,
                    "progress": round(min(1.0, done_f / float(span)), 4),
                    "elapsed_seconds": round(time.monotonic() - t0, 3),
                    "updated_at": time.time(),
                }), encoding="utf-8")
            except Exception:
                pass

    frame_hashes: list[str] = []
    empty_frames = 0
    identical_adjacent = 0
    prev_hash = None
    qc_stats = {"small_text_count": 0, "margin_warnings": 0}
    sb_tiles: list[tuple[int, Image.Image]] = []
    tw, th = 270, max(152, int(round(270 * H / W)))

    segments_manifest: list[dict[str, Any]] = []
    segment_mp4s: list[Path] = []
    reused_segments = 0
    rendered_segments = 0
    frames_reused = 0
    frames_rendered = 0
    done_total = 0

    seg_tmp_dir = Path(tempfile.mkdtemp(prefix="v5_segs_", dir=str(out_dir)))
    try:
        s_idx = 0
        for sf in range(seg_start, seg_end, seg_size):
            ef = min(seg_end, sf + seg_size)
            n_seg_frames = ef - sf
            seg_key = _compute_segment_key(tl, scenes_with_spans, sf, ef, W, H, fps, ss_factor, plate_hashes, renderer_ver)

            cached_mp4 = (seg_cache_dir / f"{seg_key}.mp4") if seg_cache_dir else None
            cached_meta = (seg_cache_dir / f"{seg_key}.json") if seg_cache_dir else None
            seg_mp4 = seg_tmp_dir / f"seg_{s_idx:04d}.mp4"

            cache_hit = False
            if cached_mp4 and cached_meta and cached_mp4.is_file() and cached_meta.is_file():
                try:
                    meta = json.loads(cached_meta.read_text(encoding="utf-8"))
                    hs = meta.get("hashes") or []
                    if len(hs) == n_seg_frames and _sha256_file(cached_mp4) == meta.get("mp4_sha256"):
                        shutil.copy2(cached_mp4, seg_mp4)
                        seg_hashes = hs
                        cache_hit = True
                except Exception:
                    cache_hit = False

            if cache_hit:
                reused_segments += 1
                frames_reused += n_seg_frames
                for h in seg_hashes:
                    if prev_hash == h:
                        identical_adjacent += 1
                    prev_hash = h
                frame_hashes.extend(seg_hashes)
                s_sha = hashlib.sha256("|".join(seg_hashes).encode("utf-8")).hexdigest()
                segments_manifest.append({
                    "segment_index": s_idx, "start_frame": sf, "end_frame": ef,
                    "frame_count": n_seg_frames, "sha256": s_sha, "segment_key": seg_key, "reused": True,
                })
                segment_mp4s.append(seg_mp4)
                seg_samples = sorted(i for i in sample_indices if sf <= i < ef)
                if seg_samples:
                    tsb = time.monotonic()
                    dec = _PlateVideoStream(str(seg_mp4), tw, th, fps)
                    try:
                        for gf in seg_samples:
                            raw_t = dec.read_frame_rgb(gf - sf)
                            if raw_t:
                                sb_tiles.append((gf, Image.frombytes("RGB", (tw, th), raw_t)))
                    finally:
                        dec.close()
                    profiler.add("storyboard_s", time.monotonic() - tsb)
                done_total += n_seg_frames
                s_idx += 1
                continue

            enc = _open_ffmpeg_pipe_encoder(seg_mp4, W, H, fps, video_encoder, nvenc_preset=nvenc_preset, gop=n_seg_frames)
            assert enc.stdin is not None
            prev_scene_last_img: Image.Image | None = None
            prev_scene_obj: dict[str, Any] | None = None
            last_scene_id: str | None = None

            try:
                for gf in range(sf, ef):
                    sc, s0, s1, lf = _scene_at(gf)
                    sid = str(sc.get("scene_id") or "")
                    tr_in = sc.get("transition_in") or {}
                    tr_dur = int(tr_in.get("duration_frames") or 0) if tr_in.get("type", "none") != "none" else 0
                    need_tr = tr_dur > 0 and lf < tr_dur and s0 > 0

                    if need_tr and last_scene_id != sid and prev_scene_last_img is None:
                        psc, ps0, ps1, plf = _scene_at(s0 - 1)
                        prev_scene_obj = psc
                        pstream = plate_streams.get(str(psc.get("scene_id") or ""))
                        prgb = pstream.read_frame_rgb(plf) if pstream else None
                        _, prev_scene_last_img = _render_scene_frame_core(
                            _get_scaled_scene(psc), plf, s0 - 1, RW, RH, fps,
                            tl.get("background_color") or "#06121F", qc_stats, library_dir,
                            nested_comps, plate_rgb=prgb, audio_env=audio_env,
                            gpu_comp=None, layer_cache=layer_cache, glyph_atlas=glyph_atlas, profiler=profiler,
                        plate_track=(bundle.get("plate_tracks") or {}).get(psc.get("scene_id", "")),
                        )

                    pstream = plate_streams.get(sid)
                    plate_rgb = None
                    if pstream is not None:
                        tpd = time.monotonic()
                        plate_rgb = pstream.read_frame_rgb(lf)
                        profiler.add("plate_decode_s", time.monotonic() - tpd)

                    rgb_bytes, rgba_opt = _render_scene_frame_core(
                        _get_scaled_scene(sc), lf, gf, RW, RH, fps,
                        tl.get("background_color") or "#06121F", qc_stats, library_dir,
                        nested_comps, plate_rgb=plate_rgb, audio_env=audio_env,
                        gpu_comp=None if need_tr else gpu_comp,
                        layer_cache=layer_cache, glyph_atlas=glyph_atlas, profiler=profiler,
                        plate_track=(bundle.get("plate_tracks") or {}).get(sid),
                        cube_lut_path=(bundle.get("cube_luts") or {}).get((sc.get("post_grade") or {}).get("lut_cube_asset", "")),
                        persistent_layers=(tl.get("persistent_layers") or []) if (gpu_comp is not None and not need_tr and ss_factor == 1) else None,
                    )

                    if need_tr and prev_scene_last_img is not None:
                        tr_p = (lf + 1) / float(tr_dur + 1)
                        if tr_in.get("type") == "shared_object" and prev_scene_obj is not None:
                            so_explicit = set(tr_in.get("shared_object_ids") or [])
                            p_oids = {l["object_id"] for l in (prev_scene_obj.get("layers") or []) if l.get("object_id")}
                            c_oids = {l["object_id"] for l in (sc.get("layers") or []) if l.get("object_id")}
                            so_match = (so_explicit or p_oids) & p_oids & c_oids
                            if so_match:
                                p_bg_sc = {**prev_scene_obj, "layers": [l for l in (prev_scene_obj.get("layers") or []) if l.get("object_id") not in so_match]}
                                c_bg_sc = {**sc, "layers": [l for l in (sc.get("layers") or []) if l.get("object_id") not in so_match]}
                                _, p_bg_img = _render_scene_frame_core(_get_scaled_scene(p_bg_sc), max(0, int(prev_scene_obj["duration_frames"]) - 1), gf, RW, RH, fps, tl.get("background_color") or "#06121F", qc_stats, library_dir, nested_comps, audio_env=audio_env, gpu_comp=None)
                                _, c_bg_img = _render_scene_frame_core(_get_scaled_scene(c_bg_sc), lf, gf, RW, RH, fps, tl.get("background_color") or "#06121F", qc_stats, library_dir, nested_comps, audio_env=audio_env, gpu_comp=None)
                                blended = blend_transition(p_bg_img, c_bg_img, tr_in, tr_p)
                                so_ov = _render_shared_object_overlay(_get_scaled_scene(prev_scene_obj), _get_scaled_scene(sc), max(0, int(prev_scene_obj["duration_frames"]) - 1), lf, gf, tr_in, tr_p, RW, RH, fps, qc_stats, library_dir, nested_comps, audio_env=audio_env)
                                if so_ov is not None:
                                    blended = blended.copy()
                                    blended.alpha_composite(so_ov)
                            else:
                                cur_rgba = rgba_opt if rgba_opt is not None else Image.frombytes("RGB", (RW, RH), rgb_bytes).convert("RGBA")
                                blended = blend_transition(prev_scene_last_img, cur_rgba, tr_in, tr_p)
                        else:
                            cur_rgba = rgba_opt if rgba_opt is not None else Image.frombytes("RGB", (RW, RH), rgb_bytes).convert("RGBA")
                            blended = blend_transition(prev_scene_last_img, cur_rgba, tr_in, tr_p)
                        out_img = blended.resize((W, H), Image.Resampling.LANCZOS) if ss_factor > 1 else blended
                        out_rgb_img = out_img.convert("RGB")
                        rgb_bytes = out_rgb_img.tobytes()
                        rgba_opt = blended
                    elif ss_factor > 1:
                        cur_rgb = Image.frombytes("RGB", (RW, RH), rgb_bytes)
                        out_rgb_img = cur_rgb.resize((W, H), Image.Resampling.LANCZOS)
                        rgb_bytes = out_rgb_img.tobytes()
                    else:
                        out_rgb_img = None

                    if tl.get("persistent_layers") and not (gpu_comp is not None and not need_tr and ss_factor == 1):
                        base_pimg = rgba_opt if rgba_opt is not None else Image.frombytes("RGB", (RW, RH), rgb_bytes).convert("RGBA")
                        base_pimg = _composite_persistent_layers(base_pimg, tl.get("persistent_layers") or [], gf, RW, RH, fps, qc_stats, library_dir, nested_comps, audio_env=audio_env)
                        out_p = base_pimg.resize((W, H), Image.Resampling.LANCZOS) if ss_factor > 1 else base_pimg
                        out_rgb_img = out_p.convert("RGB")
                        rgb_bytes = out_rgb_img.tobytes()
                        rgba_opt = base_pimg

                    if lf == (s1 - s0 - 1) and tr_dur >= 0:
                        prev_scene_last_img = rgba_opt if rgba_opt is not None else Image.frombytes("RGB", (RW, RH), rgb_bytes).convert("RGBA")
                        prev_scene_obj = sc
                    last_scene_id = sid

                    # Submit SHA-256 + empty check to parallel thread pool (non-blocking!)
                    th0 = time.monotonic()
                    hasher.submit(rgb_bytes)
                    profiler.add("frame_hash_s", time.monotonic() - th0)

                    te_w = time.monotonic()
                    enc.stdin.write(rgb_bytes)
                    profiler.add("ffmpeg_encode_s", time.monotonic() - te_w)

                    if gf in sample_indices:
                        tsb = time.monotonic()
                        src_for_sb = out_rgb_img if out_rgb_img is not None else Image.frombytes("RGB", (W, H), rgb_bytes)
                        sb_tiles.append((gf, src_for_sb.resize((tw, th), Image.Resampling.LANCZOS)))
                        profiler.add("storyboard_s", time.monotonic() - tsb)
                    if gf in extra_kf:
                        (out_dir / "keyframes").mkdir(exist_ok=True)
                        src_for_kf = out_rgb_img if out_rgb_img is not None else Image.frombytes("RGB", (W, H), rgb_bytes)
                        src_for_kf.save(out_dir / "keyframes" / f"extra_{gf:06d}.png")

                    done_total += 1
                    if done_total % 10 == 0:
                        _emit_progress(done_total, "rendering")
            finally:
                te_c = time.monotonic()
                try:
                    enc.stdin.close()
                except Exception:
                    pass
                err_out = enc.stderr.read().decode("utf-8", errors="replace") if enc.stderr else ""
                rc = enc.wait()
                profiler.add("ffmpeg_encode_s", time.monotonic() - te_c)
                if rc != 0:
                    raise RuntimeError(f"FFMPEG_PIPE_ENCODE_FAILED (seg {s_idx}, encoder={video_encoder}): {err_out[-400:]}")

            thf = time.monotonic()
            seg_hashes, seg_empty = hasher.finalize()
            profiler.add("frame_hash_s", time.monotonic() - thf)
            empty_frames += seg_empty
            for h in seg_hashes:
                if prev_hash == h:
                    identical_adjacent += 1
                prev_hash = h

            if cached_mp4 and cached_meta:
                try:
                    shutil.copy2(seg_mp4, cached_mp4)
                    cached_meta.write_text(json.dumps({
                        "segment_key": seg_key,
                        "frame_count": n_seg_frames,
                        "mp4_sha256": _sha256_file(cached_mp4),
                        "hashes": seg_hashes,
                    }), encoding="utf-8")
                except Exception:
                    pass

            rendered_segments += 1
            frames_rendered += n_seg_frames
            frame_hashes.extend(seg_hashes)
            s_sha = hashlib.sha256("|".join(seg_hashes).encode("utf-8")).hexdigest()
            segments_manifest.append({
                "segment_index": s_idx, "start_frame": sf, "end_frame": ef,
                "frame_count": n_seg_frames, "sha256": s_sha, "segment_key": seg_key, "reused": False,
            })
            segment_mp4s.append(seg_mp4)
            s_idx += 1

        _emit_progress(done_total, "encoding")
        mp4_path = out_dir / "render.mp4"
        expected_out_frames = max(0, seg_end - seg_start)
        tc0 = time.monotonic()

        # Stage 1: Verify per-segment frame counts BEFORE concatenation
        per_segment_sum = 0
        seg_has_b_frames = 0
        for si, smp in enumerate(segment_mp4s):
            scnt, sbf = _count_mp4_video_frames(smp)
            per_segment_sum += scnt
            seg_has_b_frames = max(seg_has_b_frames, sbf)
        if per_segment_sum != expected_out_frames:
            raise RuntimeError(
                f"PRE_CONCAT_FRAME_COUNT_MISMATCH: expected {expected_out_frames}, got {per_segment_sum} across {len(segment_mp4s)} segment(s)"
            )

        # Stage 2: Concatenate video-only (master clock) and verify post-concat frame count
        if len(segment_mp4s) == 1:
            video_only_mp4 = segment_mp4s[0]
        else:
            video_only_mp4 = seg_tmp_dir / "video_only.mp4"
            concat_txt = seg_tmp_dir / "segs.txt"
            concat_txt.write_text("".join(f"file '{mp.resolve()}'\n" for mp in segment_mp4s), encoding="utf-8")
            subprocess.run(
                [FFMPEG, "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(concat_txt), "-c:v", "copy", "-movflags", "+faststart", str(video_only_mp4)],
                check=True,
            )
        post_concat_frames, post_concat_bf = _count_mp4_video_frames(video_only_mp4)
        if post_concat_frames != expected_out_frames:
            raise RuntimeError(
                f"POST_CONCAT_FRAME_COUNT_MISMATCH: expected {expected_out_frames}, got {post_concat_frames} (pre_concat={per_segment_sum}, has_b_frames={max(seg_has_b_frames, post_concat_bf)})"
            )

        # Stage 3: Mux audio padded/trimmed to exact master video duration (NO -shortest!)
        if audio_qc.get("has_audio") and audio_wav.is_file() and seg_start == 0:
            target_dur = expected_out_frames / float(max(1, fps))
            ccmd = [
                FFMPEG, "-v", "error", "-y",
                "-i", str(video_only_mp4), "-i", str(audio_wav),
                "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy",
                "-af", f"aresample=48000,apad=whole_len={max(1, int(round(target_dur * 48000)))},atrim=end_sample={max(1, int(round(target_dur * 48000)))},asetpts=PTS-STARTPTS",
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                "-movflags", "+faststart",
                str(mp4_path),
            ]
            subprocess.run(ccmd, check=True)
        else:
            shutil.move(str(video_only_mp4), str(mp4_path))

        post_mux_frames, post_mux_bf = _count_mp4_video_frames(mp4_path)
        if post_mux_frames != expected_out_frames:
            raise RuntimeError(
                f"POST_MUX_FRAME_COUNT_MISMATCH: expected {expected_out_frames}, got {post_mux_frames} (pre_concat={per_segment_sum}, post_concat={post_concat_frames}, has_b_frames={max(seg_has_b_frames, post_concat_bf, post_mux_bf)})"
            )
        frame_count_audit = {
            "expected_frames": expected_out_frames,
            "per_segment_sum": per_segment_sum,
            "post_concat_frames": post_concat_frames,
            "post_mux_frames": post_mux_frames,
            "segment_count": len(segment_mp4s),
            "has_b_frames": max(seg_has_b_frames, post_concat_bf, post_mux_bf),
        }
        profiler.add("segment_concat_s", time.monotonic() - tc0)
    finally:
        hasher.close()
        for ps in plate_streams.values():
            ps.close()
        transfer_stats = gpu_comp.get_transfer_stats() if gpu_comp is not None else None
        if gpu_comp is not None:
            gpu_comp.release()
        shutil.rmtree(seg_tmp_dir, ignore_errors=True)

    seg_manifest_obj = {
        "segment_frames": seg_size,
        "total_segments": len(segments_manifest),
        "reused_segments": reused_segments,
        "rendered_segments": rendered_segments,
        "frames_reused": frames_reused,
        "frames_rendered": frames_rendered,
        "segments": segments_manifest,
    }
    (out_dir / "segment_manifest.json").write_text(json.dumps(seg_manifest_obj, indent=2), encoding="utf-8")

    tv0 = time.monotonic()
    dec = subprocess.run([FFMPEG, "-v", "error", "-i", str(mp4_path), "-f", "null", "-"], capture_output=True, text=True)
    decode_ok = dec.returncode == 0 and dec.stderr.strip() == ""
    probe = subprocess.run([FFPROBE, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(mp4_path)], capture_output=True, text=True, check=True)
    probe_data = json.loads(probe.stdout)
    profiler.add("verify_probe_s", time.monotonic() - tv0)

    tsb_w = time.monotonic()
    sb_path = out_dir / "storyboard.jpg"
    sb_tiles.sort(key=lambda x: x[0])
    if sb_tiles:
        cols = min(4, len(sb_tiles))
        rows = math.ceil(len(sb_tiles) / cols)
        pad = 12
        sheet = Image.new("RGB", (cols * tw + (cols + 1) * pad, rows * (th + 30) + (rows + 1) * pad), (10, 16, 26))
        sd = ImageDraw.Draw(sheet)
        lfnt = get_font(16, 700)
        for idx, (fnum, tile) in enumerate(sb_tiles):
            r, c = divmod(idx, cols)
            ox = pad + c * (tw + pad)
            oy = pad + r * (th + 30 + pad)
            sheet.paste(tile, (ox, oy))
            sd.text((ox + 6, oy + th + 6), f"F{fnum:03d} ({fnum / fps:.2f}s)", font=lfnt, fill=(94, 240, 210))
        sheet.save(sb_path, quality=92)
    profiler.add("storyboard_s", time.monotonic() - tsb_w)

    close_video_decoders()
    if audio_wav.is_file():
        audio_wav.unlink()

    (out_dir / "frame_hashes.json").write_text(json.dumps({"fps": fps, "width": W, "height": H, "frame_count": len(frame_hashes), "hashes": frame_hashes}), encoding="utf-8")

    elapsed = round(time.monotonic() - t0, 3)
    used_plate = bool(plate_paths)
    qc = {
        "decode_check_passed": decode_ok,
        "frame_count": len(frame_hashes),
        "frame_count_audit": frame_count_audit,
        "empty_frames": empty_frames,
        "identical_adjacent_frames": identical_adjacent,
        "small_text_count": qc_stats["small_text_count"],
        "margin_warnings": qc_stats["margin_warnings"],
        "audio_qc": audio_qc,
        "composited_3d_plates": sorted(plate_paths.keys()),
        "requested_renderer": "hybrid_plate_composite" if used_plate else "2d_compositor",
        "actual_renderer": (
            f"{gpu_comp_meta['actual_compositor']}_{video_encoder}"
            if gpu_comp_meta
            else (f"v5_stream_pipe_{video_encoder}_compositor" if used_plate else f"v5_stream_pipe_{video_encoder}_2d")
        ),
        "renderer_version": renderer_ver,
        "acceleration_backend": (
            f"{'gpu' if gpu_comp_meta and gpu_comp_meta.get('hardware_accelerated') else 'cpu'}_{video_encoder}"
        ),
        "video_encoder": video_encoder,
        "nvenc_probe": nvenc_info,
        "gpu_compositor": gpu_comp_meta,
        "gpu_transfer_stats": transfer_stats,
        "glyph_atlas_stats": glyph_atlas.get_stats(),
        "layer_cache_stats": {"hits": layer_cache.hits, "misses": layer_cache.misses},
        "segment_reuse": {
            "total_segments": len(segments_manifest),
            "reused_segments": reused_segments,
            "rendered_segments": rendered_segments,
            "frames_reused": frames_reused,
            "frames_rendered": frames_rendered,
        },
        "png_frames_written": 0,
        "profile": profiler.summary(len(frame_hashes)),
        "supersample": ss_factor,
        "audio_reactive_used": bool(audio_env),
        "anchor_memo": get_anchor_cache_stats(),
        "segment_count": len(segments_manifest),
        "render_seconds": elapsed,
        "render_fps": round(len(frame_hashes) / max(elapsed, 1e-6), 2),
        "output_bytes": mp4_path.stat().st_size,
        "probe_streams": [s.get("codec_name") for s in probe_data.get("streams", [])],
    }
    (out_dir / "qc_report.json").write_text(json.dumps(qc, indent=2), encoding="utf-8")
    return {"status": "ok", "mp4": str(mp4_path), "storyboard": str(sb_path), "qc": qc}


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: render_frames.py <job_bundle.json>", file=sys.stderr)
        return 2
    bundle = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    print(json.dumps(run_bundle(bundle)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
