"""Video Studio V5 — Phase 11 Reusable Motion Graphics & Typography FX Helpers.

Bounded, deterministic, zero arbitrary code execution:
- Vector trim paths (`slice_polyline_trim`, `draw_dashed_polyline`)
- Procedural shapes (`render_procedural_shape_rgba`: polygon, star, ring, arc, wave, grid)
- Stateless deterministic particle emitter + attractor physics (`simulate_particles_at_frame`)
- Bounded distortion FX (`apply_distortion_rgba`: wave, ripple, turbulence, chromatic)
- Devanagari / complex-script grapheme cluster splitter (`split_grapheme_clusters`)
- Masked text reveals (`apply_reveal_mask_rgba`: up, down, left, right, center_split)
- Curved text-on-path renderer (`render_text_on_path_rgba`)
- Phrase anchor memoization helper cache
"""
from __future__ import annotations

import math
import struct
import unicodedata
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw


# ---------------------------------------------------------------------------
# 11B — Vector Trim Paths & Dashed Polylines
# ---------------------------------------------------------------------------

def _polyline_lengths(pts: list[tuple[float, float]]) -> tuple[list[float], float]:
    cum = [0.0]
    for i in range(1, len(pts)):
        dx = pts[i][0] - pts[i - 1][0]
        dy = pts[i][1] - pts[i - 1][1]
        cum.append(cum[-1] + math.hypot(dx, dy))
    return cum, cum[-1]


def _interp_at_dist(pts: list[tuple[float, float]], cum: list[float], d: float) -> tuple[float, float]:
    if d <= 0.0:
        return pts[0]
    if d >= cum[-1]:
        return pts[-1]
    for i in range(1, len(cum)):
        if cum[i] >= d:
            seg = max(1e-9, cum[i] - cum[i - 1])
            t = (d - cum[i - 1]) / seg
            return (
                pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t,
                pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t,
            )
    return pts[-1]


def slice_polyline_trim(
    pts: list[tuple[float, float]],
    trim_start: float = 0.0,
    trim_end: float = 1.0,
    trim_offset: float = 0.0,
) -> list[list[tuple[float, float]]]:
    """Slice a polyline using After Effects-style [start, end] + wrap-around offset."""
    if len(pts) < 2:
        return []
    cum, total = _polyline_lengths(pts)
    if total < 1e-6:
        return []
    s = max(0.0, min(1.0, float(trim_start)))
    e = max(0.0, min(1.0, float(trim_end)))
    if e <= s:
        return []
    span = e - s
    off = float(trim_offset) % 1.0
    a = (s + off) % 1.0
    b = a + span
    intervals: list[tuple[float, float]] = []
    if b <= 1.0:
        intervals.append((a * total, b * total))
    else:
        intervals.append((a * total, total))
        intervals.append((0.0, (b - 1.0) * total))

    out: list[list[tuple[float, float]]] = []
    for d0, d1 in intervals:
        if d1 - d0 < 0.5:
            continue
        seg = [_interp_at_dist(pts, cum, d0)]
        for i in range(1, len(pts) - 1):
            if d0 < cum[i] < d1:
                seg.append(pts[i])
        seg.append(_interp_at_dist(pts, cum, d1))
        if len(seg) >= 2:
            out.append(seg)
    return out


def draw_dashed_polyline(
    draw: ImageDraw.ImageDraw,
    pts: list[tuple[float, float]],
    color: tuple[int, int, int, int],
    width: int,
    dash_array: list[float] | None = None,
    dash_offset: float = 0.0,
) -> None:
    if len(pts) < 2:
        return
    if not dash_array:
        draw.line(pts, fill=color, width=max(1, int(width)), joint="curve")
        return
    pattern = [max(1.0, float(v)) for v in dash_array if float(v) > 0]
    if not pattern:
        draw.line(pts, fill=color, width=max(1, int(width)), joint="curve")
        return
    if len(pattern) == 1:
        pattern = [pattern[0], pattern[0]]
    cum, total = _polyline_lengths(pts)
    if total < 1e-6:
        return
    plen = sum(pattern)
    pos = -(float(dash_offset) % plen)
    idx = 0
    while pos < total:
        seg_len = pattern[idx % len(pattern)]
        if idx % 2 == 0:
            d0 = max(0.0, pos)
            d1 = min(total, pos + seg_len)
            if d1 - d0 >= 0.5:
                sub = [_interp_at_dist(pts, cum, d0)]
                for i in range(1, len(pts) - 1):
                    if d0 < cum[i] < d1:
                        sub.append(pts[i])
                sub.append(_interp_at_dist(pts, cum, d1))
                draw.line(sub, fill=color, width=max(1, int(width)), joint="curve")
        pos += seg_len
        idx += 1


# ---------------------------------------------------------------------------
# 11B — Procedural Shapes (polygon, star, ring, arc, wave, grid)
# ---------------------------------------------------------------------------

def render_procedural_shape_rgba(
    draw: ImageDraw.ImageDraw,
    spec: dict[str, Any],
    x: float,
    y: float,
    w: float,
    h: float,
    fill: tuple[int, int, int, int] | None,
    stroke: tuple[int, int, int, int] | None,
    stroke_width: int,
    arc_end_override: float | None = None,
    wave_phase_override: float | None = None,
    trim_spec: dict[str, Any] | None = None,
    trim_vals: tuple[float, float, float] | None = None,
    audio_bands: list[float] | None = None,
    wave_amp_override: float | None = None,
) -> None:
    kind = str(spec.get("kind") or "polygon")
    cx, cy = x + w * 0.5, y + h * 0.5
    rx, ry = max(1.0, w * 0.5), max(1.0, h * 0.5)
    sw = max(1, int(stroke_width or 3))
    col = stroke or fill or (94, 240, 210, 255)
    dash_arr = (trim_spec or {}).get("dash_array")
    dash_off = float((trim_spec or {}).get("dash_offset") or 0.0)

    def _emit_path(pts: list[tuple[float, float]], closed: bool = False) -> None:
        if closed and fill and len(pts) >= 3 and (not trim_vals or (trim_vals[0] <= 0.001 and trim_vals[1] >= 0.999)):
            draw.polygon(pts, fill=fill)
        p_use = pts + [pts[0]] if (closed and len(pts) >= 2 and pts[0] != pts[-1]) else pts
        if trim_vals is not None:
            for seg in slice_polyline_trim(p_use, trim_vals[0], trim_vals[1], trim_vals[2]):
                draw_dashed_polyline(draw, seg, col, sw, dash_arr, dash_off)
        elif stroke or not closed:
            draw_dashed_polyline(draw, p_use, col, sw, dash_arr, dash_off)

    if kind == "polygon":
        sides = max(3, min(32, int(spec.get("sides") or 6)))
        pts = [(cx + math.cos(2 * math.pi * k / sides - math.pi * 0.5) * rx,
                cy + math.sin(2 * math.pi * k / sides - math.pi * 0.5) * ry) for k in range(sides)]
        _emit_path(pts, closed=True)
    elif kind == "star":
        sides = max(3, min(32, int(spec.get("sides") or 5)))
        inner = max(0.1, min(0.95, float(spec.get("inner_ratio") or 0.45)))
        pts = []
        for k in range(sides * 2):
            ang = math.pi * k / sides - math.pi * 0.5
            r_mul = 1.0 if k % 2 == 0 else inner
            pts.append((cx + math.cos(ang) * rx * r_mul, cy + math.sin(ang) * ry * r_mul))
        _emit_path(pts, closed=True)
    elif kind == "ring":
        thick = max(1.0, min(min(rx, ry), float(spec.get("thickness") or 16.0)))
        draw.ellipse((x, y, x + w, y + h), outline=col, width=int(round(thick)))
        if fill and stroke and fill != stroke:
            draw.ellipse((x + thick, y + thick, x + w - thick, y + h - thick), outline=fill, width=max(1, sw))
    elif kind == "arc":
        a0 = float(spec.get("start_angle_deg") or 0.0)
        a1 = float(arc_end_override if arc_end_override is not None else (spec.get("end_angle_deg") if spec.get("end_angle_deg") is not None else 270.0))
        thick = max(1.0, float(spec.get("thickness") or sw))
        steps = max(16, int(abs(a1 - a0) / 3.0))
        pts = []
        for i in range(steps + 1):
            ang = math.radians(a0 + (a1 - a0) * (i / float(steps)))
            pts.append((cx + math.cos(ang) * rx, cy + math.sin(ang) * ry))
        if trim_vals is not None:
            for seg in slice_polyline_trim(pts, trim_vals[0], trim_vals[1], trim_vals[2]):
                draw_dashed_polyline(draw, seg, col, int(round(thick)), dash_arr, dash_off)
        else:
            draw_dashed_polyline(draw, pts, col, int(round(thick)), dash_arr, dash_off)
    elif kind == "wave":
        amp = float(wave_amp_override if wave_amp_override is not None else (spec.get("wave_amp") if spec.get("wave_amp") is not None else h * 0.35))
        freq = max(0.1, float(spec.get("wave_freq") or 3.0))
        phase = float(wave_phase_override if wave_phase_override is not None else (spec.get("wave_phase") or 0.0))
        n = max(48, int(w / 6))
        pts = [
            (x + (i / float(n)) * w, cy + math.sin((i / float(n)) * freq * 2.0 * math.pi + phase) * amp)
            for i in range(n + 1)
        ]
        _emit_path(pts, closed=False)
    elif kind == "grid":
        cols = max(2, min(32, int(spec.get("grid_cols") or 6)))
        rows = max(2, min(32, int(spec.get("grid_rows") or 6)))
        for c in range(cols + 1):
            gx = x + (c / float(cols)) * w
            draw.line((gx, y, gx, y + h), fill=col, width=max(1, sw))
        for r in range(rows + 1):
            gy = y + (r / float(rows)) * h
            draw.line((x, gy, x + w, gy), fill=col, width=max(1, sw))
    elif kind == "spectrum_bars":
        bars = max(4, min(64, int(spec.get("bar_count") or 24)))
        gap = max(1.0, float(spec.get("bar_gap") if spec.get("bar_gap") is not None else 8.0))
        min_h = max(4.0, float(spec.get("min_bar_height") if spec.get("min_bar_height") is not None else 12.0))
        rad_b = max(0, int(spec.get("bar_radius") or 6))
        mirror = bool(spec.get("mirror", False))
        b_col = fill or col
        accent_hex = spec.get("accent_color")
        a_col = None
        if isinstance(accent_hex, str) and accent_hex.startswith("#") and len(accent_hex) >= 7:
            a_col = (int(accent_hex[1:3], 16), int(accent_hex[3:5], 16), int(accent_hex[5:7], 16), b_col[3])
        vals = list(audio_bands) if audio_bands else []
        if not vals:
            vals = [0.22 + 0.18 * math.sin(i * 0.65) for i in range(bars)]
        bw = max(2.0, (w - gap * (bars - 1)) / float(bars))
        for i in range(bars):
            u = i / max(1.0, float(bars - 1))
            src_idx = u * (len(vals) - 1)
            i0 = int(math.floor(src_idx))
            i1 = min(len(vals) - 1, i0 + 1)
            frac = src_idx - i0
            amp_v = max(0.0, min(1.0, float(vals[i0]) * (1.0 - frac) + float(vals[i1]) * frac))
            bh = min_h + amp_v * max(4.0, (h - min_h) if not mirror else (h * 0.5 - min_h))
            bx0 = x + i * (bw + gap)
            bx1 = bx0 + bw
            if mirror:
                by0 = cy - bh
                by1 = cy + bh
            else:
                by0 = y + h - bh
                by1 = y + h
            c_use = _lerp_rgba(b_col, a_col, u) if a_col else b_col
            if rad_b > 0:
                draw.rounded_rectangle((bx0, by0, bx1, by1), radius=min(rad_b, int(max(1, bw * 0.5))), fill=c_use, outline=stroke if (stroke and fill) else None, width=max(1, sw) if (stroke and fill) else 0)
            else:
                draw.rectangle((bx0, by0, bx1, by1), fill=c_use)
    elif kind == "radial_spectrum":
        bars = max(8, min(96, int(spec.get("bar_count") or 32)))
        inner_r = max(12.0, min(min(rx, ry) * 0.85, float(spec.get("inner_radius") or (min(rx, ry) * 0.45))))
        max_len = max(8.0, min(rx, ry) - inner_r)
        b_col = stroke or fill or (94, 240, 210, 255)
        accent_hex = spec.get("accent_color")
        a_col = None
        if isinstance(accent_hex, str) and accent_hex.startswith("#") and len(accent_hex) >= 7:
            a_col = (int(accent_hex[1:3], 16), int(accent_hex[3:5], 16), int(accent_hex[5:7], 16), b_col[3])
        vals = list(audio_bands) if audio_bands else []
        if not vals:
            vals = [0.25 + 0.15 * math.sin(i * 0.5) for i in range(bars)]
        for i in range(bars):
            # Symmetrical mirror mapping around the circle for musical feel
            half_i = i if i < bars // 2 else (bars - 1 - i)
            u = half_i / max(1.0, float(max(1, bars // 2 - 1)))
            src_idx = u * (len(vals) - 1)
            i0 = int(math.floor(src_idx))
            i1 = min(len(vals) - 1, i0 + 1)
            frac = src_idx - i0
            amp_v = max(0.0, min(1.0, float(vals[i0]) * (1.0 - frac) + float(vals[i1]) * frac))
            blen = max(6.0, (0.12 + 0.88 * amp_v) * max_len)
            ang = (2.0 * math.pi * i / float(bars)) - math.pi * 0.5
            x0p = cx + math.cos(ang) * inner_r
            y0p = cy + math.sin(ang) * inner_r
            x1p = cx + math.cos(ang) * (inner_r + blen)
            y1p = cy + math.sin(ang) * (inner_r + blen)
            c_use = _lerp_rgba(b_col, a_col, u) if a_col else b_col
            draw.line((x0p, y0p, x1p, y1p), fill=c_use, width=max(2, sw))
            r_dot = max(1.5, sw * 0.5)
            draw.ellipse((x1p - r_dot, y1p - r_dot, x1p + r_dot, y1p + r_dot), fill=c_use)


# ---------------------------------------------------------------------------
# 11B — Deterministic Particle Emitter + Attractor Physics
# ---------------------------------------------------------------------------

def _lerp_rgba(c0: tuple[int, int, int, int], c1: tuple[int, int, int, int], t: float) -> tuple[int, int, int, int]:
    t = max(0.0, min(1.0, t))
    return tuple(int(round(c0[i] + (c1[i] - c0[i]) * t)) for i in range(4))  # type: ignore[return-value]


def simulate_particles_at_frame(
    canvas: Image.Image,
    pc: dict[str, Any],
    global_frame: int,
    W: int,
    H: int,
    opacity: float,
    hex_to_rgba_fn,
    audio_burst: float = 0.0,
) -> None:
    """Stateless, deterministic, seed-locked emitter/attractor particle system."""
    draw = ImageDraw.Draw(canvas)
    count = max(1, min(5000, int(pc.get("count", 80))))
    seed = int(pc.get("seed", 7))
    emitter = str(pc.get("emitter_shape") or "full_canvas")
    col_start = hex_to_rgba_fn(pc.get("color", "#5EF0D2"), 1.0)
    col_end = hex_to_rgba_fn(pc.get("color_end") or pc.get("color", "#5EF0D2"), 1.0)
    base_sz = max(0.8, float(pc.get("size", 4.0)))
    speed = float(pc.get("speed", 1.0))
    rng = np.random.default_rng(seed)

    if emitter == "full_canvas":
        bx = rng.uniform(0, W, count)
        by = rng.uniform(0, H, count)
        sp = rng.uniform(0.4, 1.4, count) * speed
        burst_mul = 1.0 + audio_burst * 0.65
        for i in range(count):
            px = (bx[i] + math.sin(global_frame * 0.03 * sp[i] + i) * 26.0) % W
            py = (by[i] - global_frame * 0.85 * sp[i] * burst_mul) % H
            sz = max(1.0, base_sz * (0.7 + 0.5 * math.sin(i * 1.7 + global_frame * 0.05))) * (1.0 + audio_burst * 0.5)
            c = _lerp_rgba(col_start, col_end, (i % 10) / 9.0)
            a = int(max(0, min(255, round(c[3] * opacity * (0.45 + 0.4 * audio_burst)))))
            draw.ellipse((px - sz, py - sz, px + sz, py + sz), fill=(c[0], c[1], c[2], a))
        return

    epos = pc.get("emitter_pos") or [W * 0.5, H * 0.5]
    esize = pc.get("emitter_size") or [W * 0.4, H * 0.1]
    ex, ey = float(epos[0]), float(epos[1])
    ew, eh = float(esize[0]), float(esize[1])
    vrange = pc.get("velocity_range") or [1.5, 5.5]
    arange = pc.get("angle_range_deg") or [0.0, 360.0]
    grav = pc.get("gravity") or [0.0, 0.0]
    gx, gy = float(grav[0]), float(grav[1])
    drag = max(0.0, min(0.99, float(pc.get("drag", 0.0))))
    turb = float(pc.get("turbulence", 0.0))
    life = max(5.0, float(pc.get("lifetime_frames", 120)))
    sz_life = pc.get("size_over_life") or [1.0, 0.25]
    attr = pc.get("attractor")

    spawn_phase = rng.uniform(0.0, life, count)
    angs = np.radians(rng.uniform(float(arange[0]), float(arange[1]), count))
    vels = rng.uniform(float(vrange[0]), float(vrange[1]), count) * speed * (1.0 + audio_burst * 0.6)
    jx = rng.uniform(-0.5, 0.5, count)
    jy = rng.uniform(-0.5, 0.5, count)
    phases = rng.uniform(0.0, math.tau, count)

    # Closed-form position with drag + gravity + deterministic turbulence + attractor pull
    t_ages = (float(global_frame) + spawn_phase) % life
    u_life = t_ages / life
    if drag > 1e-4:
        d_eff = (1.0 - np.exp(-drag * t_ages * 0.15)) / (drag * 0.15)
    else:
        d_eff = t_ages

    if emitter == "point":
        x0 = np.full(count, ex)
        y0 = np.full(count, ey)
    elif emitter == "line":
        x0 = ex + jx * ew
        y0 = ey + jx * eh
    elif emitter == "ring":
        ra = rng.uniform(0.0, math.tau, count)
        x0 = ex + np.cos(ra) * (ew * 0.5)
        y0 = ey + np.sin(ra) * (eh * 0.5)
    else:  # box
        x0 = ex + jx * ew
        y0 = ey + jy * eh

    px = x0 + np.cos(angs) * vels * d_eff + 0.5 * gx * (t_ages * t_ages) * 0.01
    py = y0 + np.sin(angs) * vels * d_eff + 0.5 * gy * (t_ages * t_ages) * 0.01

    if turb > 1e-4:
        px = px + np.sin(t_ages * 0.11 + phases) * (turb * 28.0) * u_life
        py = py + np.cos(t_ages * 0.09 + phases * 1.3) * (turb * 28.0) * u_life

    if attr:
        ax, ay = float(attr.get("x", W * 0.5)), float(attr.get("y", H * 0.5))
        astr = float(attr.get("strength", 120.0))
        arad = max(10.0, float(attr.get("radius", 400.0)))
        dx = ax - px
        dy = ay - py
        dist = np.hypot(dx, dy) + 1e-5
        falloff = np.clip(1.0 - dist / arad, 0.0, 1.0)
        pull = astr * falloff * (u_life ** 1.3)
        px = px + (dx / dist) * pull
        py = py + (dy / dist) * pull

    for i in range(count):
        ui = float(u_life[i])
        fade = math.sin(min(1.0, ui) * math.pi)
        sz = max(0.8, base_sz * (float(sz_life[0]) + (float(sz_life[1]) - float(sz_life[0])) * ui) * (1.0 + audio_burst * 0.45))
        c = _lerp_rgba(col_start, col_end, ui)
        a = int(max(0, min(255, round(c[3] * opacity * fade * 0.85))))
        if a <= 2:
            continue
        xi, yi = float(px[i]), float(py[i])
        if xi < -sz or xi > W + sz or yi < -sz or yi > H + sz:
            continue
        draw.ellipse((xi - sz, yi - sz, xi + sz, yi + sz), fill=(c[0], c[1], c[2], a))


# ---------------------------------------------------------------------------
# 11B — Bounded Distortion & Displacement Effects
# ---------------------------------------------------------------------------

def apply_distortion_rgba(img: Image.Image, dist: dict[str, Any], frame: int) -> Image.Image:
    """Fast vectorized CPU distortion for wave, ripple, turbulence, chromatic."""
    dtype = str(dist.get("type") or "none")
    amp = max(0.0, min(60.0, float(dist.get("amplitude") or 0.0)))
    chroma = max(0.0, min(24.0, float(dist.get("chroma_px") or 0.0)))
    if dtype == "none" or (amp < 0.05 and chroma < 0.1):
        return img
    arr = np.asarray(img, dtype=np.uint8)
    H, W = arr.shape[:2]
    freq = max(0.1, min(20.0, float(dist.get("frequency") or 3.0)))
    speed = max(-10.0, min(10.0, float(dist.get("speed") or 1.0)))
    t = frame * 0.12 * speed

    if dtype == "chromatic":
        shift = int(round(max(chroma, amp * 0.4)))
        if shift <= 0:
            return img
        out = arr.copy()
        out[:, :, 0] = np.roll(arr[:, :, 0], shift, axis=1)
        out[:, :, 2] = np.roll(arr[:, :, 2], -shift, axis=1)
        return Image.fromarray(out, mode="RGBA")

    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = xx / max(1.0, float(W))
    ny = yy / max(1.0, float(H))
    if dtype == "wave":
        sx = xx + np.sin(ny * freq * math.tau + t) * amp
        sy = yy + np.cos(nx * freq * math.tau * 0.7 + t * 0.8) * (amp * 0.35)
    elif dtype == "ripple":
        ctr = dist.get("center") or [0.5, 0.5]
        cx, cy = float(ctr[0]) * W, float(ctr[1]) * H
        dx, dy = xx - cx, yy - cy
        r = np.hypot(dx, dy) + 1e-5
        w_off = np.sin((r / max(1.0, float(min(W, H)))) * freq * math.tau - t * 1.8) * amp * np.exp(-r / (max(W, H) * 0.9))
        sx = xx + (dx / r) * w_off
        sy = yy + (dy / r) * w_off
    else:  # turbulence
        sx = xx + (np.sin(ny * freq * 9.1 + t) + np.cos(nx * freq * 5.7 - t * 1.1)) * (amp * 0.5)
        sy = yy + (np.cos(nx * freq * 8.3 + t * 0.9) + np.sin(ny * freq * 6.2 + t * 1.3)) * (amp * 0.5)

    ix = np.clip(np.rint(sx).astype(np.int32), 0, W - 1)
    iy = np.clip(np.rint(sy).astype(np.int32), 0, H - 1)
    out = arr[iy, ix]
    if chroma >= 0.5:
        sh = int(round(chroma))
        out = out.copy()
        out[:, :, 0] = np.roll(out[:, :, 0], sh, axis=1)
        out[:, :, 2] = np.roll(out[:, :, 2], -sh, axis=1)
    return Image.fromarray(out, mode="RGBA")


# ---------------------------------------------------------------------------
# 11C — Devanagari-Safe Grapheme Clusters, Masked Reveals & Curved Text Path
# ---------------------------------------------------------------------------

def split_grapheme_clusters(text: str) -> list[str]:
    """Group base characters with combining marks, nukta, matras, and halant conjuncts.

    Prevents splitting Devanagari/Hindi/Marathi ligatures (e.g., 'देवनागरी', 'विश्वसनीय', 'मराठी').
    """
    if not text:
        return []
    clusters: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        cur = ch
        i += 1
        while i < n:
            nxt = text[i]
            cat = unicodedata.category(nxt)
            # Combine marks (Mn, Mc, Cf, ZWJ/ZWNJ), nukta U+093C, or Devanagari virama/halant U+094D + following consonant
            if cat in ("Mn", "Mc", "Cf"):
                cur += nxt
                i += 1
                if nxt in ("\u094d", "\u200d") and i < n:
                    # Attach the conjunct consonant right after halant/ZWJ
                    cur += text[i]
                    i += 1
            else:
                break
        clusters.append(cur)
    return clusters


def apply_reveal_mask_rgba(
    img: Image.Image,
    direction: str,
    progress: float,
    feather_px: float = 0.0,
) -> Image.Image:
    """Apply directional or center-split feathered alpha reveal mask to a sprite/canvas."""
    p = max(0.0, min(1.0, float(progress)))
    if p >= 0.999:
        return img
    arr = np.asarray(img, dtype=np.uint8).copy()
    if p <= 0.001:
        arr[:, :, 3] = 0
        return Image.fromarray(arr, mode="RGBA")
    H, W = arr.shape[:2]
    f_px = max(1.0, float(feather_px or 1.0))

    if direction in ("left", "right"):
        xs = np.arange(W, dtype=np.float32)[None, :]
        if direction == "right":
            edge = p * W
            mask = np.clip((edge - xs) / f_px + 0.5, 0.0, 1.0)
        else:
            edge = (1.0 - p) * W
            mask = np.clip((xs - edge) / f_px + 0.5, 0.0, 1.0)
        arr[:, :, 3] = (arr[:, :, 3].astype(np.float32) * mask).astype(np.uint8)
    elif direction in ("up", "down"):
        ys = np.arange(H, dtype=np.float32)[:, None]
        if direction == "down":
            edge = p * H
            mask = np.clip((edge - ys) / f_px + 0.5, 0.0, 1.0)
        else:
            edge = (1.0 - p) * H
            mask = np.clip((ys - edge) / f_px + 0.5, 0.0, 1.0)
        arr[:, :, 3] = (arr[:, :, 3].astype(np.float32) * mask).astype(np.uint8)
    else:  # center_split
        xs = np.arange(W, dtype=np.float32)[None, :]
        dist = np.abs(xs - (W * 0.5))
        half_span = p * (W * 0.5)
        mask = np.clip((half_span - dist) / f_px + 0.5, 0.0, 1.0)
        arr[:, :, 3] = (arr[:, :, 3].astype(np.float32) * mask).astype(np.uint8)
    return Image.fromarray(arr, mode="RGBA")


def render_text_on_path_rgba(
    canvas: Image.Image,
    text: str,
    font,
    fill_col: tuple[int, int, int, int],
    tp_spec: dict[str, Any],
    x: float,
    y: float,
    letter_spacing: float,
    parse_svg_path_fn,
    has_devanagari_fn,
    measure_fn,
    offset_override: float | None = None,
    fallback_font=None,
) -> None:
    """Render text along a circular arc or parsed SVG path while preserving Devanagari words."""
    if not text:
        return
    offset = float(offset_override if offset_override is not None else (tp_spec.get("offset") or 0.0))
    upright = bool(tp_spec.get("upright", False))
    pts: list[tuple[float, float]] = []
    if tp_spec.get("svg_path"):
        sps = parse_svg_path_fn(str(tp_spec["svg_path"]))
        if sps:
            pts = [(px + x, py + y) for px, py in sps[0]]
    else:
        rad = max(20.0, float(tp_spec.get("arc_radius") or 220.0))
        a0 = float(tp_spec.get("start_angle_deg") if tp_spec.get("start_angle_deg") is not None else -150.0)
        sw = float(tp_spec.get("sweep_angle_deg") if tp_spec.get("sweep_angle_deg") is not None else 120.0)
        steps = 96
        pts = [
            (x + math.cos(math.radians(a0 + sw * (i / float(steps)))) * rad,
             y + math.sin(math.radians(a0 + sw * (i / float(steps)))) * rad)
            for i in range(steps + 1)
        ]
    if len(pts) < 2:
        return
    cum, total = _polyline_lengths(pts)
    if total < 4.0:
        return

    tmp_draw = ImageDraw.Draw(canvas)
    is_deva = has_devanagari_fn(text)
    units = text.split(" ") if is_deva else split_grapheme_clusters(text)
    sep = " " if is_deva else ""
    def _meas_u(u_str: str) -> float:
        if fallback_font is not None and is_deva:
            return float(measure_text_mixed_script(tmp_draw, u_str, font, fallback_font, 0.0))
        return float(measure_fn(tmp_draw, u_str, font, letter_spacing if not is_deva else 0.0))
    advances = [_meas_u(u + sep) for u in units]
    text_total = sum(advances)
    align_tp = str(tp_spec.get("align") or "start")
    if align_tp == "center" and offset_override is None:
        cursor = max(0.0, (total - text_total) * 0.5) + float(offset) * total
    elif align_tp == "end" and offset_override is None:
        cursor = max(0.0, total - text_total) + float(offset) * total
    else:
        cursor = max(0.0, offset) * total
    for u, adv in zip(units, advances):
        if not u:
            cursor += adv
            continue
        mid_d = cursor + adv * 0.5
        if mid_d < 0 or mid_d > total:
            cursor += adv
            continue
        px, py = _interp_at_dist(pts, cum, mid_d)
        pa = _interp_at_dist(pts, cum, max(0.0, mid_d - 2.0))
        pb = _interp_at_dist(pts, cum, min(total, mid_d + 2.0))
        ang = 0.0 if upright else math.degrees(math.atan2(pb[1] - pa[1], pb[0] - pa[0]))
        gw = max(12, int(math.ceil(adv)) + 28)
        gh = max(12, int(math.ceil(getattr(font, "size", 32) * 2.1)) + 28)
        gimg = Image.new("RGBA", (gw, gh), (0, 0, 0, 0))
        gd = ImageDraw.Draw(gimg)
        if fallback_font is not None and is_deva:
            draw_text_mixed_script(gd, (14, 14), u, font, fallback_font, fill_col, 0.0)
        else:
            gd.text((14, 14), u, font=font, fill=fill_col)
        if abs(ang) > 0.2:
            gimg = gimg.rotate(-ang, resample=Image.Resampling.BICUBIC, expand=True)
        canvas.alpha_composite(gimg, dest=(int(round(px - gimg.width * 0.5)), int(round(py - gimg.height * 0.5))))
        cursor += adv


# ---------------------------------------------------------------------------
# 11.1 — Pure-Python TTF cmap Coverage & Mixed-Script Devanagari/Latin Fallback
# ---------------------------------------------------------------------------

_CMAP_CACHE: dict[str, set[int]] = {}


def parse_ttf_cmap(ttf_path: str | Path) -> set[int]:
    """Parse Unicode codepoints covered by a TTF font's cmap table (formats 4 & 12)."""
    key = str(ttf_path)
    if key in _CMAP_CACHE:
        return _CMAP_CACHE[key]
    cps: set[int] = set()
    p = Path(ttf_path)
    if not p.is_file():
        _CMAP_CACHE[key] = cps
        return cps
    data = p.read_bytes()
    if len(data) < 12:
        _CMAP_CACHE[key] = cps
        return cps
    num_tables = struct.unpack_from(">H", data, 4)[0]
    cmap_off = None
    for i in range(num_tables):
        off = 12 + i * 16
        if off + 16 > len(data):
            break
        tag = data[off : off + 4]
        if tag == b"cmap":
            cmap_off = struct.unpack_from(">I", data, off + 8)[0]
            break
    if cmap_off is None or cmap_off + 4 > len(data):
        _CMAP_CACHE[key] = cps
        return cps
    n_sub = struct.unpack_from(">H", data, cmap_off + 2)[0]
    for i in range(n_sub):
        rec = cmap_off + 4 + i * 8
        if rec + 8 > len(data):
            break
        pid, eid, sub_rel = struct.unpack_from(">HHI", data, rec)
        if not (pid == 0 or (pid == 3 and eid in (1, 10))):
            continue
        sub = cmap_off + sub_rel
        if sub + 4 > len(data):
            continue
        fmt = struct.unpack_from(">H", data, sub)[0]
        if fmt == 4 and sub + 14 <= len(data):
            seg_cnt = struct.unpack_from(">H", data, sub + 6)[0] // 2
            end_pos = sub + 14
            start_pos = end_pos + seg_cnt * 2 + 2
            delta_pos = start_pos + seg_cnt * 2
            if delta_pos + seg_cnt * 2 > len(data):
                continue
            for s_idx in range(seg_cnt):
                end_c = struct.unpack_from(">H", data, end_pos + s_idx * 2)[0]
                start_c = struct.unpack_from(">H", data, start_pos + s_idx * 2)[0]
                if start_c == 0xFFFF and end_c == 0xFFFF:
                    continue
                for cp in range(start_c, min(end_c + 1, start_c + 8192)):
                    cps.add(cp)
        elif fmt == 12 and sub + 16 <= len(data):
            n_grp = struct.unpack_from(">I", data, sub + 12)[0]
            g_pos = sub + 16
            for g in range(n_grp):
                off_g = g_pos + g * 12
                if off_g + 12 > len(data):
                    break
                sc, ec, _sgid = struct.unpack_from(">III", data, off_g)
                if ec - sc < 16384:
                    cps.update(range(sc, ec + 1))
    _CMAP_CACHE[key] = cps
    return cps


def get_font_cmaps_for_dir(font_dir: str | Path, weight: int = 400) -> tuple[set[int], set[int]]:
    fd = Path(font_dir)
    wt = "700" if weight >= 600 else "400"
    deva = parse_ttf_cmap(fd / f"noto-sans-devanagari-devanagari-{wt}-normal.ttf")
    inter = parse_ttf_cmap(fd / f"inter-latin-{wt}-normal.ttf")
    return deva, inter


def find_missing_glyphs(text: str, font_dir: str | Path, weight: int = 400) -> list[str]:
    """Return unique printable chars not covered by either Devanagari or Inter bundled fonts."""
    if not text:
        return []
    deva_c, inter_c = get_font_cmaps_for_dir(font_dir, weight)
    if not deva_c and not inter_c:
        return []
    missing: list[str] = []
    seen: set[str] = set()
    for ch in text:
        cp = ord(ch)
        if cp <= 0x20 or ch in ("\n", "\r", "\t", "\u200d", "\u200c"):
            continue
        if cp not in deva_c and cp not in inter_c and ch not in seen:
            seen.add(ch)
            missing.append(ch)
    return missing


def split_script_runs(
    text: str,
    primary_cmap: set[int] | None,
    fallback_cmap: set[int] | None,
) -> list[tuple[str, bool]]:
    """Split text into contiguous `(run_str, use_fallback)` runs preserving Devanagari conjuncts."""
    if not text:
        return []
    if not primary_cmap or not fallback_cmap:
        return [(text, False)]
    runs: list[tuple[str, bool]] = []
    cur: list[str] = []
    cur_fb: bool | None = None
    for ch in text:
        cp = ord(ch)
        if ch in ("\u200d", "\u200c") or unicodedata.category(ch) in ("Mn", "Mc"):
            use_fb = cur_fb if cur_fb is not None else False
        elif cp == 0x20:
            # Keep spaces attached to the current run to avoid awkward inter-script gaps
            use_fb = cur_fb if cur_fb is not None else False
        elif cp in primary_cmap:
            use_fb = False
        elif cp in fallback_cmap:
            use_fb = True
        else:
            use_fb = False
        if cur_fb is None:
            cur_fb = use_fb
            cur.append(ch)
        elif use_fb == cur_fb:
            cur.append(ch)
        else:
            runs.append(("".join(cur), cur_fb))
            cur = [ch]
            cur_fb = use_fb
    if cur:
        runs.append(("".join(cur), bool(cur_fb)))
    return runs


def _font_cmap(font) -> set[int]:
    fp = getattr(font, "path", None)
    return parse_ttf_cmap(fp) if fp else set()


def measure_text_mixed_script(
    draw: ImageDraw.ImageDraw,
    text: str,
    primary_font,
    fallback_font,
    spacing: float = 0.0,
) -> int:
    if not text:
        return 0
    if fallback_font is None or primary_font is fallback_font:
        return int(round(draw.textlength(text, font=primary_font)))
    p_cmap = _font_cmap(primary_font)
    f_cmap = _font_cmap(fallback_font)
    runs = split_script_runs(text, p_cmap, f_cmap)
    total = 0.0
    for rtxt, use_fb in runs:
        f_use = fallback_font if use_fb else primary_font
        total += float(draw.textlength(rtxt, font=f_use))
        if not use_fb and abs(spacing) >= 0.05:
            # preserve spacing only when explicitly requested on non-Devanagari
            pass
    return int(round(total))


def draw_text_mixed_script(
    draw: ImageDraw.ImageDraw,
    xy: tuple[float, float],
    text: str,
    primary_font,
    fallback_font,
    fill: tuple[int, int, int, int],
    spacing: float = 0.0,
) -> int:
    if not text:
        return 0
    x0, y0 = float(xy[0]), float(xy[1])
    if fallback_font is None or primary_font is fallback_font:
        draw.text((int(round(x0)), int(round(y0))), text, font=primary_font, fill=fill)
        return int(round(draw.textlength(text, font=primary_font)))
    p_cmap = _font_cmap(primary_font)
    f_cmap = _font_cmap(fallback_font)
    runs = split_script_runs(text, p_cmap, f_cmap)
    cx = x0
    # Slight vertical baseline alignment for Inter next to Noto Devanagari
    p_sz = float(getattr(primary_font, "size", 32))
    f_sz = float(getattr(fallback_font, "size", 32))
    p_asc = float(primary_font.getmetrics()[0]) if hasattr(primary_font, "getmetrics") else p_sz * 0.85
    f_asc = float(fallback_font.getmetrics()[0]) if hasattr(fallback_font, "getmetrics") else f_sz * 0.85
    fb_dy = p_asc - f_asc
    for rtxt, use_fb in runs:
        f_use = fallback_font if use_fb else primary_font
        dy = fb_dy if use_fb else 0.0
        draw.text((int(round(cx)), int(round(y0 + dy))), rtxt, font=f_use, fill=fill)
        cx += float(draw.textlength(rtxt, font=f_use))
    return int(round(cx - x0))


# ---------------------------------------------------------------------------
# 11.1 — Declarative Geographic Map Layer Renderer (`map_geo`)
# ---------------------------------------------------------------------------

def render_map_geo_rgba(
    W: int,
    H: int,
    spec: dict[str, Any],
    opacity: float,
    route_progress: float,
    dash_offset: float,
    hex_to_rgba_fn,
    get_font_fn,
    has_deva_fn,
    draw_mixed_fn=None,
) -> Image.Image:
    """Render a stylized documentary geographic map with ocean gradient, graticule,
    coastlines/landmasses, labeled city markers, and animated geodesic routes."""
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    bounds = spec.get("bounds") or {}
    x0 = float(bounds.get("x", 0.0))
    y0 = float(bounds.get("y", 0.0))
    mw = max(64.0, float(bounds.get("width", W)))
    mh = max(64.0, float(bounds.get("height", H)))

    ocean_top = hex_to_rgba_fn(spec.get("ocean_color_top") or "#061522", opacity)
    ocean_bot = hex_to_rgba_fn(spec.get("ocean_color_bottom") or "#0C293D", opacity)
    land_col = hex_to_rgba_fn(spec.get("land_color") or "#1B2E38", opacity)
    coast_col = hex_to_rgba_fn(spec.get("coast_color") or "#3C6E7C", opacity * 0.9)
    grid_col = hex_to_rgba_fn(spec.get("grid_color") or "#24475B", opacity * 0.45)

    # Ocean gradient clipped to map rect
    ix0, iy0 = max(0, int(round(x0))), max(0, int(round(y0)))
    ix1, iy1 = min(W, int(round(x0 + mw))), min(H, int(round(y0 + mh)))
    if ix1 > ix0 and iy1 > iy0:
        gh, gw = iy1 - iy0, ix1 - ix0
        grad = np.zeros((gh, gw, 4), dtype=np.uint8)
        t = np.linspace(0.0, 1.0, gh, dtype=np.float32)[:, None]
        for c in range(4):
            grad[:, :, c] = np.clip(ocean_top[c] * (1.0 - t) + ocean_bot[c] * t, 0, 255).astype(np.uint8)
        map_bg = Image.fromarray(grad, mode="RGBA")
        # Soft corner rounding if requested
        cr = int(spec.get("corner_radius") or 0)
        if cr > 0:
            mask = Image.new("L", (gw, gh), 0)
            ImageDraw.Draw(mask).rounded_rectangle((0, 0, gw - 1, gh - 1), radius=cr, fill=255)
            map_bg.putalpha(mask)
        canvas.alpha_composite(map_bg, dest=(ix0, iy0))

    draw = ImageDraw.Draw(canvas)

    # Graticule lat/lon grid
    lon_range = spec.get("lon_range") or [56.0, 78.0]
    lat_range = spec.get("lat_range") or [8.0, 26.0]
    lon0, lon1 = float(lon_range[0]), float(lon_range[1])
    lat0, lat1 = float(lat_range[0]), float(lat_range[1])
    dlon = max(1e-6, lon1 - lon0)
    dlat = max(1e-6, lat1 - lat0)

    def _proj(lon: float, lat: float) -> tuple[float, float]:
        ux = (lon - lon0) / dlon
        uy = 1.0 - (lat - lat0) / dlat
        return (x0 + ux * mw, y0 + uy * mh)

    if spec.get("show_grid", True):
        step_deg = max(1.0, float(spec.get("grid_step_deg") or 5.0))
        lo_g = math.ceil(lon0 / step_deg) * step_deg
        while lo_g <= lon1:
            px, _ = _proj(lo_g, lat0)
            draw.line((px, iy0, px, iy1), fill=grid_col, width=1)
            lo_g += step_deg
        la_g = math.ceil(lat0 / step_deg) * step_deg
        while la_g <= lat1:
            _, py = _proj(lon0, la_g)
            draw.line((ix0, py, ix1, py), fill=grid_col, width=1)
            la_g += step_deg

    # Subtle radial water shimmer near ocean center
    if spec.get("show_vignette", True):
        rad_col = hex_to_rgba_fn(spec.get("glow_color") or "#1B5670", opacity * 0.22)
        ecx, ecy = x0 + mw * 0.45, y0 + mh * 0.48
        draw.ellipse((ecx - mw * 0.38, ecy - mh * 0.32, ecx + mw * 0.38, ecy + mh * 0.32), fill=rad_col)

    # Landmasses (geo polygons in [lon, lat])
    for poly in spec.get("landmasses") or []:
        pts_raw = poly.get("points") or []
        if len(pts_raw) < 3:
            continue
        pts = [_proj(float(p[0]), float(p[1])) for p in pts_raw]
        p_fill = hex_to_rgba_fn(poly.get("fill") or spec.get("land_color") or "#1D323E", opacity)
        p_edge = hex_to_rgba_fn(poly.get("stroke") or spec.get("coast_color") or "#4C8899", opacity * 0.95)
        draw.polygon(pts, fill=p_fill)
        draw.line(pts + [pts[0]], fill=p_edge, width=max(1, int(poly.get("stroke_width") or 2)), joint="curve")

    # Optional region water/land labels
    for rlbl in spec.get("region_labels") or []:
        tx, ty = _proj(float(rlbl["lon"]), float(rlbl["lat"]))
        txt = str(rlbl.get("text") or "")
        if not txt:
            continue
        fsz = int(rlbl.get("font_size") or 26)
        is_d = has_deva_fn(txt)
        f_main = get_font_fn(fsz, int(rlbl.get("font_weight") or 400), is_d)
        f_fb = get_font_fn(fsz, int(rlbl.get("font_weight") or 400), False) if is_d else None
        col_r = hex_to_rgba_fn(rlbl.get("color") or "#6EA6BE", opacity * float(rlbl.get("opacity", 0.72)))
        if draw_mixed_fn and is_d:
            tw = measure_text_mixed_script(draw, txt, f_main, f_fb, 0.0)
            draw_mixed_fn(draw, (tx - tw * 0.5, ty - fsz * 0.5), txt, f_main, f_fb, col_r, 0.0)
        else:
            tw = int(round(draw.textlength(txt, font=f_main)))
            draw.text((int(round(tx - tw * 0.5)), int(round(ty - fsz * 0.5))), txt, font=f_main, fill=col_r)

    # Animated routes in [lon, lat]
    for rt in spec.get("routes") or []:
        rpts_raw = rt.get("points") or []
        if len(rpts_raw) < 2:
            continue
        rpts = [_proj(float(p[0]), float(p[1])) for p in rpts_raw]
        r_col = hex_to_rgba_fn(rt.get("color") or "#F5C453", opacity)
        r_glow = hex_to_rgba_fn(rt.get("glow_color") or rt.get("color") or "#F5C453", opacity * 0.28)
        rw = max(2, int(rt.get("width") or 5))
        prog = max(0.0, min(1.0, float(rt.get("progress") if rt.get("progress") is not None else route_progress)))
        dash_arr = rt.get("dash_array")
        # Background faint reference line
        bg_col = hex_to_rgba_fn(rt.get("track_color") or "#38687C", opacity * 0.45)
        draw_dashed_polyline(draw, rpts, bg_col, max(1, rw - 2), [10.0, 10.0], 0.0)
        # Active drawn route segment
        for seg in slice_polyline_trim(rpts, 0.0, max(0.005, prog), 0.0):
            draw.line(seg, fill=r_glow, width=rw + 10, joint="curve")
            draw_dashed_polyline(draw, seg, r_col, rw, dash_arr, float(dash_offset))
        # Animated vessel/marker dot at the tip
        if rt.get("show_marker", True) and prog > 0.01:
            cum, total = _polyline_lengths(rpts)
            mx, my = _interp_at_dist(rpts, cum, prog * total)
            mr = max(6.0, float(rt.get("marker_radius") or 10.0))
            m_col = hex_to_rgba_fn(rt.get("marker_color") or "#FFFFFF", opacity)
            draw.ellipse((mx - mr * 1.9, my - mr * 1.9, mx + mr * 1.9, my + mr * 1.9), fill=r_glow)
            draw.ellipse((mx - mr, my - mr, mx + mr, my + mr), fill=m_col, outline=r_col, width=3)

    # City/port markers + pill labels with offset to avoid collisions
    for mk in spec.get("markers") or []:
        mx, my = _proj(float(mk["lon"]), float(mk["lat"]))
        mcol = hex_to_rgba_fn(mk.get("color") or "#5EF0D2", opacity)
        r_dot = max(4.0, float(mk.get("radius") or 7.0))
        draw.ellipse((mx - r_dot * 2.0, my - r_dot * 2.0, mx + r_dot * 2.0, my + r_dot * 2.0), outline=hex_to_rgba_fn(mk.get("color") or "#5EF0D2", opacity * 0.45), width=2)
        draw.ellipse((mx - r_dot, my - r_dot, mx + r_dot, my + r_dot), fill=mcol, outline=(255, 255, 255, int(230 * opacity)), width=2)
        lbl = str(mk.get("label") or "")
        if lbl:
            fsz = int(mk.get("font_size") or 24)
            is_d = has_deva_fn(lbl)
            f_main = get_font_fn(fsz, 700, is_d)
            f_fb = get_font_fn(fsz, 700, False) if is_d else None
            tw = measure_text_mixed_script(draw, lbl, f_main, f_fb, 0.0) if is_d else int(round(draw.textlength(lbl, font=f_main)))
            ox = float(mk.get("label_dx", 16.0))
            oy = float(mk.get("label_dy", -fsz * 0.65))
            lx = mx + ox
            ly = my + oy
            # Leader line if offset is significant
            if math.hypot(ox, oy) > 26.0:
                draw.line((mx, my, lx + (0 if ox >= 0 else tw), ly + fsz * 0.55), fill=mcol, width=2)
            pad_x, pad_y = 10, 6
            bg_pill = hex_to_rgba_fn(mk.get("label_bg") or "#071522", opacity * 0.88)
            draw.rounded_rectangle((lx - pad_x, ly - pad_y, lx + tw + pad_x, ly + fsz + pad_y + 4), radius=8, fill=bg_pill, outline=mcol, width=1)
            tcol = hex_to_rgba_fn(mk.get("label_color") or "#F2F8FA", opacity)
            if draw_mixed_fn and is_d:
                draw_mixed_fn(draw, (lx, ly), lbl, f_main, f_fb, tcol, 0.0)
            else:
                draw.text((int(round(lx)), int(round(ly))), lbl, font=f_main, fill=tcol)

    # Outer border frame if requested
    if spec.get("border_color"):
        bcol = hex_to_rgba_fn(spec["border_color"], opacity * 0.85)
        cr = int(spec.get("corner_radius") or 0)
        draw.rounded_rectangle((ix0, iy0, ix1 - 1, iy1 - 1), radius=cr, outline=bcol, width=max(1, int(spec.get("border_width") or 2)))

    return canvas
