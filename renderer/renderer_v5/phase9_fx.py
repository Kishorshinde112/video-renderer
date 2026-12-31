"""Phase 9 creative motion, rich typography, audio FFT, route, cursor, paper & 3D socket helpers."""

from __future__ import annotations

import math
import wave
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


# ---------------------------------------------------------------------------
# 1. Multi-Band FFT Audio Reactivity & Beat Grid Detection
# ---------------------------------------------------------------------------

def compute_audio_multiband_envelopes(
    wav_path: str | Path,
    fps: int,
    total_frames: int,
    smoothing: float = 0.0,
) -> dict[str, Any]:
    """Extract normalized per-frame rms, bass (20-250Hz), mid (250-4kHz), high (4k-16kHz), beat_pulse & beat_frames."""
    n = max(0, int(total_frames))
    zeros = [0.0] * n
    empty = {"rms": zeros, "bass": list(zeros), "mid": list(zeros), "high": list(zeros), "beat_pulse": list(zeros), "beat_frames": [], "bands": [[0.0] * 8 for _ in range(n)]}
    wp = Path(wav_path)
    if not wp.is_file() or n == 0:
        return empty
    try:
        with wave.open(str(wp), "rb") as wf:
            n_ch = wf.getnchannels()
            sw = wf.getsampwidth()
            sr = wf.getframerate()
            raw = wf.readframes(wf.getnframes())
        if sw != 2 or not raw or sr <= 0:
            return empty
        samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if n_ch > 1:
            samples = samples.reshape(-1, n_ch).mean(axis=1)
        spf = max(1, int(round(sr / max(1, fps))))
        fft_n = max(512, 1 << (spf - 1).bit_length())
        freqs = np.fft.rfftfreq(fft_n, d=1.0 / sr)
        m_bass = (freqs >= 20.0) & (freqs < 250.0)
        m_mid = (freqs >= 250.0) & (freqs < 4000.0)
        m_high = (freqs >= 4000.0) & (freqs <= min(16000.0, sr * 0.5))
        # 8 log-spaced frequency bands (35 Hz -> Nyquist/2 capped at 14 kHz)
        f_edges = np.geomspace(35.0, min(14000.0, sr * 0.48), 9)
        band_masks = [(freqs >= f_edges[bi]) & (freqs < f_edges[bi + 1]) for bi in range(8)]
        win = np.hanning(fft_n).astype(np.float32)

        rms_l, bass_l, mid_l, high_l = [], [], [], []
        bands_raw: list[list[float]] = [[] for _ in range(8)]
        for f in range(n):
            seg = samples[f * spf : (f + 1) * spf]
            rms_l.append(float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0)
            if seg.size == 0:
                bass_l.append(0.0); mid_l.append(0.0); high_l.append(0.0)
                for bi in range(8):
                    bands_raw[bi].append(0.0)
                continue
            buf = np.zeros(fft_n, dtype=np.float32)
            cnt = min(fft_n, seg.size)
            buf[:cnt] = seg[:cnt]
            mag = np.abs(np.fft.rfft(buf * win))
            bass_l.append(float(np.sqrt(np.mean(mag[m_bass] ** 2))) if m_bass.any() else 0.0)
            mid_l.append(float(np.sqrt(np.mean(mag[m_mid] ** 2))) if m_mid.any() else 0.0)
            high_l.append(float(np.sqrt(np.mean(mag[m_high] ** 2))) if m_high.any() else 0.0)
            for bi in range(8):
                bm = band_masks[bi]
                bands_raw[bi].append(float(np.sqrt(np.mean(mag[bm] ** 2))) if bm.any() else 0.0)

        def _norm(arr: list[float]) -> list[float]:
            pk = max(arr) if arr else 0.0
            out = [v / pk for v in arr] if pk > 1e-6 else list(arr)
            if smoothing > 0.0:
                sm = max(0.0, min(0.95, smoothing))
                res, prev = [], 0.0
                for v in out:
                    prev = prev * sm + v * (1.0 - sm)
                    res.append(prev)
                return res
            return out

        rms = _norm(rms_l)
        bass = _norm(bass_l)
        mid = _norm(mid_l)
        high = _norm(high_l)
        bands_norm = [_norm(bands_raw[bi]) for bi in range(8)]

        # Beat onset detection on bass + rms energy flux
        flux = [max(0.0, bass[i] - bass[i - 1]) * 0.7 + max(0.0, rms[i] - rms[i - 1]) * 0.3 if i > 0 else 0.0 for i in range(n)]
        flux_arr = np.array(flux, dtype=np.float32)
        thresh = max(0.16, float(np.mean(flux_arr) + 1.15 * np.std(flux_arr)))
        min_gap = max(4, int(round(fps * 0.25)))
        beat_frames: list[int] = []
        for i in range(1, n - 1):
            if flux[i] >= thresh and flux[i] >= flux[i - 1] and flux[i] >= flux[i + 1]:
                if not beat_frames or (i - beat_frames[-1]) >= min_gap:
                    beat_frames.append(i)
        beat_pulse = [0.0] * n
        decay = max(3, int(round(fps * 0.22)))
        for bf in beat_frames:
            for dt in range(decay):
                idx = bf + dt
                if idx < n:
                    beat_pulse[idx] = max(beat_pulse[idx], float(math.exp(-dt / max(1.0, decay * 0.42))))

        return {
            "rms": [round(v, 4) for v in rms],
            "bass": [round(v, 4) for v in bass],
            "mid": [round(v, 4) for v in mid],
            "high": [round(v, 4) for v in high],
            "beat_pulse": [round(v, 4) for v in beat_pulse],
            "beat_frames": beat_frames,
            "bands": [[round(bands_norm[bi][f], 4) for bi in range(8)] for f in range(n)],
        }
    except Exception:
        return empty


# ---------------------------------------------------------------------------
# 2. Inline Rich-Text Spans (Latin + Hindi + Marathi, HarfBuzz/raqm safe!)
# ---------------------------------------------------------------------------

def render_rich_spans_rgba(
    spans: list[dict[str, Any]],
    W: int,
    H: int,
    x: float,
    y: float,
    base_color: tuple[int, int, int, int],
    ts: dict[str, Any],
    get_font_fn: Any,
    has_deva_fn: Any,
    hex_to_rgba_fn: Any,
    opacity: float,
    local_frame: int,
    kfs: dict[str, Any],
    eval_track_fn: Any,
    max_w: int = 900,
    tight: bool = False,
) -> tuple[Image.Image | None, int, int]:
    """Render inline rich spans sequentially with exact HarfBuzz advance metrics, highlight pills, underlines, strikes & gradients."""
    if not spans:
        return None, 0, 0
    fsize = int(float(eval_track_fn(kfs.get("font_size"), local_frame, ts.get("font_size", 42))))
    base_weight = int(ts.get("font_weight", 600))
    lh = int(round(fsize * float(ts.get("line_height", 1.32))))
    align = ts.get("align", "left")

    # Tokenize spans into lines honoring explicit \n and automatic wrapping at max_w
    tmp_d = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    lines: list[list[dict[str, Any]]] = [[]]
    line_w = 0.0
    extra_gap_cache: list[dict[str, Any]] = []

    for idx, sp in enumerate(spans):
        raw = str(sp.get("text", ""))
        if not raw:
            continue
        is_deva = has_deva_fn(raw)
        wgt = int(sp.get("font_weight") or base_weight)
        fnt = get_font_fn(fsize, wgt, is_deva)
        hl_col = sp.get("highlight_color")
        hl_pad = float(sp.get("highlight_padding", 8)) if hl_col else 0.0
        parts = raw.split("\n")
        for pi, part in enumerate(parts):
            if pi > 0:
                lines.append([])
                line_w = 0.0
            if not part:
                continue
            pw = float(tmp_d.textlength(part, font=fnt)) + (hl_pad * 2.0 if hl_col else 0.0)
            if lines[-1] and line_w + pw > max_w and ts.get("wrap", True):
                # Split on spaces if possible
                words = part.split(" ")
                buf = ""
                for wi, word in enumerate(words):
                    cand = (buf + " " + word) if buf else word
                    cw = float(tmp_d.textlength(cand, font=fnt)) + (hl_pad * 2.0 if hl_col else 0.0)
                    if buf and line_w + cw > max_w:
                        lines[-1].append({"idx": idx, "sp": sp, "text": buf, "font": fnt, "w": float(tmp_d.textlength(buf, font=fnt)), "hl_pad": hl_pad, "is_deva": is_deva})
                        lines.append([])
                        line_w = 0.0
                        buf = word
                    else:
                        buf = cand
                if buf:
                    bw = float(tmp_d.textlength(buf, font=fnt))
                    lines[-1].append({"idx": idx, "sp": sp, "text": buf, "font": fnt, "w": bw, "hl_pad": hl_pad, "is_deva": is_deva})
                    line_w += bw + hl_pad * 2.0
            else:
                tw = float(tmp_d.textlength(part, font=fnt))
                lines[-1].append({"idx": idx, "sp": sp, "text": part, "font": fnt, "w": tw, "hl_pad": hl_pad, "is_deva": is_deva})
                line_w += pw

    if not any(lines):
        return None, 0, 0

    pad_canvas = 28
    cw = max(64, int(max_w) + pad_canvas * 2) if tight else W
    ch = max(64, len(lines) * lh + pad_canvas * 2) if tight else H
    base_ox = pad_canvas if tight else int(x)
    base_oy = pad_canvas if tight else int(y)

    canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    for li, ln in enumerate(lines):
        total_w = sum(seg["w"] + seg["hl_pad"] * 2.0 for seg in ln)
        if align == "center":
            cx = base_ox + (max_w - total_w) * 0.5
        elif align == "right":
            cx = base_ox + (max_w - total_w)
        else:
            cx = float(base_ox)
        cy = float(base_oy + li * lh)

        for seg in ln:
            sp = seg["sp"]
            sidx = seg["idx"]
            fnt = seg["font"]
            txt = seg["text"]
            tw = seg["w"]
            hp = seg["hl_pad"]
            # Evaluate per-span keyframes if authored
            hl_prog = max(0.0, min(1.0, float(eval_track_fn(kfs.get(f"rich_span.{sidx}.highlight_progress"), local_frame, sp.get("highlight_progress", 1.0)))))
            ul_prog = max(0.0, min(1.0, float(eval_track_fn(kfs.get(f"rich_span.{sidx}.underline_progress"), local_frame, sp.get("underline_progress", 0.0)))))
            st_prog = max(0.0, min(1.0, float(eval_track_fn(kfs.get(f"rich_span.{sidx}.strike_progress"), local_frame, sp.get("strike_progress", 0.0)))))

            # Animated pill highlight behind text (with clean padding preventing collisions)
            if sp.get("highlight_color") and hl_prog > 0.01:
                hc = hex_to_rgba_fn(sp["highlight_color"], opacity)
                rad = int(sp.get("highlight_radius", 8))
                bx0 = cx
                bx1 = cx + (tw + hp * 2.0) * hl_prog
                by0 = cy - 2
                by1 = cy + fsize * 1.18
                if bx1 > bx0 + 2:
                    draw.rounded_rectangle((bx0, by0, bx1, by1), radius=min(rad, int((by1 - by0) * 0.5)), fill=hc)

            tx = cx + hp
            fg_col = hex_to_rgba_fn(sp["color"], opacity) if sp.get("color") else base_color
            grad_cols = sp.get("gradient_colors")
            if grad_cols and len(grad_cols) >= 2:
                # Render gradient fill masked by text glyphs
                gw = max(4, int(math.ceil(tw + 6)))
                gh = max(4, int(math.ceil(lh + 6)))
                mask = Image.new("L", (gw, gh), 0)
                ImageDraw.Draw(mask).text((0, 0), txt, font=fnt, fill=255)
                c0 = hex_to_rgba_fn(grad_cols[0], opacity)
                c1 = hex_to_rgba_fn(grad_cols[-1], opacity)
                t_arr = np.linspace(0.0, 1.0, gw, dtype=np.float32)[None, :, None]
                grad_rgb = (np.array(c0, dtype=np.float32)[None, None, :] * (1.0 - t_arr) + np.array(c1, dtype=np.float32)[None, None, :] * t_arr)
                grad_arr = np.repeat(grad_rgb, gh, axis=0).astype(np.uint8)
                g_im = Image.fromarray(grad_arr, "RGBA")
                canvas.paste(g_im, (int(round(tx)), int(round(cy))), mask)
            elif sp.get("highlight_color") and hl_prog < 0.995:
                # Draw unswept text in high-contrast base color first, then flip swept region to fg_col!
                draw.text((tx, cy), txt, font=fnt, fill=base_color)
                if hl_prog > 0.01:
                    clip_w = max(1, int(round((tw + hp * 2.0) * hl_prog)))
                    tmp_ov = Image.new("RGBA", (max(4, int(round(tw + hp * 2.0 + 12))), max(4, int(round(lh + 12)))), (0, 0, 0, 0))
                    ImageDraw.Draw(tmp_ov).text((hp, 0), txt, font=fnt, fill=fg_col)
                    canvas.alpha_composite(tmp_ov.crop((0, 0, min(tmp_ov.width, clip_w), tmp_ov.height)), (int(round(cx)), int(round(cy))))
            else:
                draw.text((tx, cy), txt, font=fnt, fill=fg_col)

            if sp.get("underline_color") and ul_prog > 0.01:
                uc = hex_to_rgba_fn(sp["underline_color"], opacity)
                uw = max(1, int(sp.get("underline_width", 4)))
                uy = cy + fsize * 1.12
                draw.line((tx, uy, tx + tw * ul_prog, uy), fill=uc, width=uw)
            if st_prog > 0.01:
                sc = hex_to_rgba_fn(sp.get("color") or "#F4F8FC", opacity * 0.85)
                sy_m = cy + fsize * 0.56
                draw.line((tx, sy_m, tx + tw * st_prog, sy_m), fill=sc, width=max(2, fsize // 16))

            cx += tw + hp * 2.0

    if not tight:
        return canvas, 0, 0
    bb = canvas.getbbox()
    if not bb:
        return None, 0, 0
    x0, y0, x1, y1 = max(0, bb[0] - 8), max(0, bb[1] - 8), min(cw, bb[2] + 8), min(ch, bb[3] + 8)
    return canvas.crop((x0, y0, x1, y1)), x0 - pad_canvas, y0 - pad_canvas


# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# 2b. Exact Perspective-Aware Forward Projection (matches gpu_compositor.py!)
# ---------------------------------------------------------------------------

def project_point_through_layer_3d(
    local_x: float,
    local_y: float,
    dst_x: float,
    dst_y: float,
    sw: float,
    sh: float,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    rotation_x_deg: float = 0.0,
    rotation_y_deg: float = 0.0,
    rotation_z_deg: float = 0.0,
    perspective_px: float = 1200.0,
) -> tuple[float, float]:
    """Exact forward projection inverse of `sprite_uv_at()` in gpu_compositor.py."""
    piv_x = sw * 0.5
    piv_y = sh * 0.5
    # 1. Scale around sprite center
    lx = (local_x - piv_x) * scale_x
    ly = (local_y - piv_y) * scale_y
    lz = 0.0
    # 2. Rotate by Ry(ry) * Rx(rx) — inverse of shader's Rx(-rx) * Ry(-ry)
    rx = math.radians(float(rotation_x_deg))
    ry = math.radians(float(rotation_y_deg))
    if abs(rx) > 1e-6 or abs(ry) > 1e-6:
        cx, sx_r = math.cos(rx), math.sin(rx)
        cy, sy_r = math.cos(ry), math.sin(ry)
        # Apply Rx(rx)
        x1 = lx
        y1 = ly * cx - lz * sx_r
        z1 = ly * sx_r + lz * cx
        # Apply Ry(ry)
        x2 = x1 * cy + z1 * sy_r
        y2 = y1
        z2 = -x1 * sy_r + z1 * cy
        d = max(200.0, float(perspective_px))
        # Shader ray starts at (0,0,-d) pointing toward (p_rot.x, p_rot.y, +d)
        denom = max(1e-4, d + z2)
        px_rot = x2 * (d / denom)
        py_rot = y2 * (d / denom)
    else:
        px_rot, py_rot = lx, ly
    # 3. Apply 2D rotation Rz(rot_z)
    rz = math.radians(float(rotation_z_deg))
    cz, sz = math.cos(rz), math.sin(rz)
    px_rel = px_rot * cz - py_rot * sz
    py_rel = px_rot * sz + py_rot * cz
    return dst_x + piv_x + px_rel, dst_y + piv_y + py_rel


def measure_ui_phrase_local_box(
    target_layer: dict[str, Any],
    target_state: dict[str, float],
    phrase: str,
    get_font_fn: Any,
    wrap_lines_fn: Any,
    has_deva_fn: Any,
) -> tuple[float, float, float, float] | None:
    """Measure exact [lx, ly, lw, lh] of `phrase` inside ui_browser_window / ui_email_composer / ui_research_panel."""
    ui = target_layer.get("ui_props") or {}
    ltype = target_layer.get("type")
    w = max(60.0, float(target_state.get("width") or target_layer.get("width") or 600))
    h = max(60.0, float(target_state.get("height") or target_layer.get("height") or 400))
    hdr_h = int(min(92, max(62, h * 0.13)))
    cy = float(hdr_h + 26)
    if ltype == "ui_email_composer":
        for val in (ui.get("to"), ui.get("subject")):
            if val:
                cy += 48.0
        cy += 28.0
    if ltype == "ui_browser_window" and ui.get("url"):
        cy += 70.0
    if ltype == "ui_contact_card":
        cy += 102.0
    if ltype == "ui_dashboard" and ui.get("kpis"):
        cy += 132.0
    cy += 46.0 * len(ui.get("rows") or [])

    body_txt = str(ui.get("body") or ("\n".join(str(x) for x in ui.get("lines")) if ui.get("lines") else "") or target_layer.get("text") or "")
    if not body_txt or not phrase:
        return None
    bsize = int(ui.get("body_font_size") or 36)
    bf = get_font_fn(bsize, int(ui.get("body_weight") or 400), has_deva_fn(body_txt))
    tmp_d = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    lines = wrap_lines_fn(tmp_d, body_txt, bf, int(w - 76))
    lh = int(bsize * 1.42)
    for ln in lines:
        if phrase in ln:
            idx = ln.index(phrase)
            pre_w = float(tmp_d.textlength(ln[:idx], font=bf)) if idx > 0 else 0.0
            ph_w = float(tmp_d.textlength(phrase, font=bf))
            return (38.0 + pre_w - 6.0, cy - 3.0, ph_w + 12.0, float(bsize + 11))
        cy += lh
    return None




_ANCHOR_BOX_CACHE: dict[tuple[Any, ...], dict[str, float] | None] = {}
_ANCHOR_CACHE_STATS: dict[str, int] = {"hits": 0, "misses": 0}


def clear_anchor_cache() -> None:
    _ANCHOR_BOX_CACHE.clear()
    _ANCHOR_CACHE_STATS["hits"] = 0
    _ANCHOR_CACHE_STATS["misses"] = 0


def get_anchor_cache_stats() -> dict[str, int]:
    return dict(_ANCHOR_CACHE_STATS)


def resolve_phrase_anchor_screen_box(
    scene: dict[str, Any],
    anchor: dict[str, Any],
    layer_map: dict[str, dict[str, Any]],
    fallback_frame: float,
    fps: float,
    eval_scene_fn: Any,
    get_font_fn: Any,
    wrap_lines_fn: Any,
    has_deva_fn: Any,
) -> dict[str, float] | None:
    """Resolve exact screen-space bounding box & typography of `anchor.phrase` inside `anchor.layer_id`."""
    tid = anchor.get("layer_id")
    phrase = str(anchor.get("phrase") or "")
    if not tid or not phrase or tid not in layer_map:
        return None
    tly = layer_map[tid]
    af = float(anchor["frame"]) if anchor.get("frame") is not None else float(fallback_frame)
    import hashlib as _hl, json as _js
    _sig = _hl.sha256(_js.dumps({"sc": scene.get("scene_id"), "tly": tly}, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
    _ck = (str(scene.get("scene_id") or ""), tid, phrase, round(af, 3), _sig)
    if _ck in _ANCHOR_BOX_CACHE:
        _ANCHOR_CACHE_STATS["hits"] += 1
        _cached = _ANCHOR_BOX_CACHE[_ck]
        return dict(_cached) if _cached is not None else None
    _ANCHOR_CACHE_STATS["misses"] += 1
    # Prevent infinite recursion by evaluating target layer WITHOUT motion_path anchor resolution
    st_map = eval_scene_fn(scene, af, fps, _skip_anchors=True)
    if tid not in st_map:
        return None
    tst = st_map[tid]
    lbox = measure_ui_phrase_local_box(tly, tst, phrase, get_font_fn, wrap_lines_fn, has_deva_fn)
    if not lbox:
        return None
    lx0, ly0, lw, lh = float(lbox[0]), float(lbox[1]), float(lbox[2]), float(lbox[3])
    sw = max(1.0, float(tst.get("width") or tly.get("width") or 1.0))
    sh = max(1.0, float(tst.get("height") or tly.get("height") or 1.0))
    def _p(px_l: float, py_l: float) -> tuple[float, float]:
        return project_point_through_layer_3d(
            px_l, py_l,
            float(tst["x"]), float(tst["y"]), sw, sh,
            float(tst.get("scale_x", 1.0)), float(tst.get("scale_y", 1.0)),
            float(tst.get("rotation_x", 0.0)), float(tst.get("rotation_y", 0.0)),
            float(tst.get("rotation_z", 0.0)), float(tst.get("perspective_px", 1200.0)),
        )
    corners = [_p(lx0, ly0), _p(lx0 + lw, ly0), _p(lx0 + lw, ly0 + lh), _p(lx0, ly0 + lh)]
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    ui = tly.get("ui_props") or {}
    _res = {
        "x": min(xs),
        "y": min(ys),
        "width": max(xs) - min(xs),
        "height": max(ys) - min(ys),
        "font_size": float(ui.get("body_font_size") or 36.0),
        "font_weight": float(ui.get("body_weight") or 500.0),
    }
    if len(_ANCHOR_BOX_CACHE) < 512:
        _ANCHOR_BOX_CACHE[_ck] = _res
    return dict(_res)

# 3. Cursor Choreography (Click Ripple, Selection Box, Drag Ghost)
# ---------------------------------------------------------------------------

def draw_cursor_fx(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    local_frame: int,
    opacity: float,
    fx: dict[str, Any],
    get_font_fn: Any,
    hex_to_rgba_fn: Any,
    eval_track_fn: Any,
    kfs: dict[str, Any],
    all_layers: dict[str, dict[str, Any]] | None = None,
    all_states: dict[str, dict[str, float]] | None = None,
    wrap_lines_fn: Any = None,
    has_deva_fn: Any = None,
) -> tuple[float, float] | None:
    if not fx:
        return None
    sel_p = max(0.0, min(1.0, float(eval_track_fn(kfs.get("cursor_fx.selection_progress"), local_frame, fx.get("selection_progress", 0.0)))))
    edge_pt: tuple[float, float] | None = None

    # 1. Perspective-aware selection quad bound directly to a target layer's live 3D transform!
    tid = fx.get("target_layer_id")
    if tid and all_layers and all_states and tid in all_layers and tid in all_states and sel_p > 0.01:
        tly = all_layers[tid]
        tst = all_states[tid]
        lbox = fx.get("selection_local_box")
        if not lbox and fx.get("target_phrase") and wrap_lines_fn and has_deva_fn:
            lbox = measure_ui_phrase_local_box(tly, tst, str(fx["target_phrase"]), get_font_fn, wrap_lines_fn, has_deva_fn)
        if lbox:
            lx0, ly0, lw, lh = float(lbox[0]), float(lbox[1]), float(lbox[2]), float(lbox[3])
            lx1 = lx0 + lw * sel_p
            ly1 = ly0 + lh
            sw = max(1.0, float(tst.get("width") or tly.get("width") or 1))
            sh = max(1.0, float(tst.get("height") or tly.get("height") or 1))
            # Match tight sprite card coordinates (stroke border ~1-2px)
            def _proj(px_l: float, py_l: float) -> tuple[float, float]:
                return project_point_through_layer_3d(
                    px_l, py_l,
                    float(tst["x"]), float(tst["y"]), sw, sh,
                    float(tst.get("scale_x", 1.0)), float(tst.get("scale_y", 1.0)),
                    float(tst.get("rotation_x", 0.0)), float(tst.get("rotation_y", 0.0)),
                    float(tst.get("rotation_z", 0.0)), float(tst.get("perspective_px", 1200.0)),
                )
            quad = [_proj(lx0, ly0), _proj(lx1, ly0), _proj(lx1, ly1), _proj(lx0, ly1)]
            scol = hex_to_rgba_fn(fx.get("selection_color", "rgba(94,240,210,0.28)"), opacity)
            border = hex_to_rgba_fn(fx.get("ripple_color", "#5EF0D2"), opacity * 0.92)
            draw.polygon(quad, fill=scol, outline=border, width=2)
            if fx.get("track_selection_edge") and sel_p >= 0.01:
                edge_pt = ((quad[1][0] + quad[2][0]) * 0.5, (quad[1][1] + quad[2][1]) * 0.5)
    else:
        # Legacy axis-aligned selection_box fallback
        sbox = fx.get("selection_box")
        if sbox and sel_p > 0.01:
            sx0, sy0, sw_b, sh_b = float(sbox[0]), float(sbox[1]), float(sbox[2]), float(sbox[3])
            scol = hex_to_rgba_fn(fx.get("selection_color", "rgba(94,240,210,0.22)"), opacity)
            border = hex_to_rgba_fn(fx.get("ripple_color", "#5EF0D2"), opacity * 0.85)
            draw.rounded_rectangle((sx0, sy0, sx0 + sw_b * sel_p, sy0 + sh_b), radius=6, fill=scol, outline=border, width=2)

    cx_use, cy_use = edge_pt if edge_pt is not None else (x, y)

    # 2. Expanding click ripples
    rr_max = float(fx.get("ripple_radius", 64.0))
    rcol = fx.get("ripple_color", "#5EF0D2")
    for cf in fx.get("click_frames") or []:
        dt = local_frame - int(cf)
        if 0 <= dt <= 18:
            p = dt / 18.0
            rr = 10.0 + p * rr_max
            al = opacity * (1.0 - p) ** 1.3
            draw.ellipse((cx_use - rr, cy_use - rr, cx_use + rr, cy_use + rr), outline=hex_to_rgba_fn(rcol, al), width=max(2, int(round(5 * (1.0 - p * 0.6)))))

    # 3. Drag-ghost pill tethered to cursor (gated: never floats before selection completes!)
    gtxt = fx.get("drag_ghost_text")
    has_sel_target = bool(fx.get("target_layer_id") or fx.get("selection_local_box") or fx.get("selection_box"))
    dg_after = bool(fx.get("drag_ghost_after_selection", True))
    dg_start = fx.get("drag_ghost_start_frame")
    dg_end = fx.get("drag_ghost_end_frame")
    dg_ok = bool(gtxt)
    if dg_ok and dg_after and has_sel_target and sel_p < 0.98:
        dg_ok = False
    if dg_ok and dg_start is not None and local_frame < int(dg_start):
        dg_ok = False
    if dg_ok and dg_end is not None and local_frame >= int(dg_end):
        dg_ok = False
    if dg_ok:
        gfnt = get_font_fn(22, 700, False)
        tw = draw.textlength(str(gtxt), font=gfnt)
        gx0, gy0 = cx_use + 18, cy_use + 18
        gx1, gy1 = gx0 + tw + 28, gy0 + 42
        draw.rounded_rectangle((gx0, gy0, gx1, gy1), radius=14, fill=hex_to_rgba_fn(fx.get("drag_ghost_fill", "rgba(94,240,210,0.92)"), opacity * 0.92))
        draw.text((gx0 + 14, gy0 + 8), str(gtxt), font=gfnt, fill=hex_to_rgba_fn(fx.get("drag_ghost_color", "#06121F"), opacity))

    return edge_pt


# ---------------------------------------------------------------------------
# 4. Vector / Map Route Animation (Dashes, Arrowhead, Vessel Marker, Glow)
# ---------------------------------------------------------------------------

def _sample_point_and_tangent(pts: list[tuple[float, float]], progress: float) -> tuple[tuple[float, float], tuple[float, float]]:
    if len(pts) < 2:
        return (pts[0] if pts else (0.0, 0.0)), (1.0, 0.0)
    segs = [math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)]
    total = sum(segs)
    if total < 1e-6:
        return pts[0], (1.0, 0.0)
    target = max(0.0, min(1.0, progress)) * total
    acc = 0.0
    for i, sl in enumerate(segs):
        if acc + sl >= target or i == len(segs) - 1:
            u = (target - acc) / max(1e-6, sl)
            px = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * u
            py = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * u
            dx = (pts[i + 1][0] - pts[i][0]) / max(1e-6, sl)
            dy = (pts[i + 1][1] - pts[i][1]) / max(1e-6, sl)
            return (px, py), (dx, dy)
        acc += sl
    return pts[-1], (1.0, 0.0)


def draw_route_polyline(
    ov: Image.Image,
    pts: list[tuple[float, float]],
    stroke_rgba: tuple[int, int, int, int],
    sw: int,
    route_style: dict[str, Any],
    opacity: float,
    hex_to_rgba_fn: Any,
    local_frame: int,
    kfs: dict[str, Any],
    eval_track_fn: Any,
) -> None:
    if len(pts) < 2:
        return
    gw = float(route_style.get("glow_width", 0.0))
    if gw > 0.5:
        global _ROUTE_GLOW_CACHE
        if "_ROUTE_GLOW_CACHE" not in globals():
            _ROUTE_GLOW_CACHE = {}
        r_blur = max(1.5, gw * 0.45)
        lw_g = max(sw + 4, int(gw))
        pad_g = int(math.ceil(r_blur * 3.0 + lw_g + 4))
        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
        x0 = max(0, int(math.floor(min(xs))) - pad_g)
        y0 = max(0, int(math.floor(min(ys))) - pad_g)
        x1 = min(ov.width, int(math.ceil(max(xs))) + pad_g)
        y1 = min(ov.height, int(math.ceil(max(ys))) + pad_g)
        if x1 > x0 and y1 > y0:
            gcol = (stroke_rgba[0], stroke_rgba[1], stroke_rgba[2], int(stroke_rgba[3] * 0.55))
            gkey = (tuple((round(p[0], 1), round(p[1], 1)) for p in pts), gcol, lw_g, round(r_blur, 2), x0, y0, x1, y1)
            gl_crop = _ROUTE_GLOW_CACHE.get(gkey)
            if gl_crop is None:
                local_pts = [(p[0] - x0, p[1] - y0) for p in pts]
                gl_crop = Image.new("RGBA", (x1 - x0, y1 - y0), (0, 0, 0, 0))
                ImageDraw.Draw(gl_crop).line(local_pts, fill=gcol, width=lw_g, joint="curve")
                gl_crop = gl_crop.filter(ImageFilter.GaussianBlur(radius=r_blur))
                if len(_ROUTE_GLOW_CACHE) >= 16:
                    _ROUTE_GLOW_CACHE.clear()
                _ROUTE_GLOW_CACHE[gkey] = gl_crop
            ov.alpha_composite(gl_crop, (x0, y0))

    od = ImageDraw.Draw(ov)
    dlen = float(route_style.get("dash_length", 0.0))
    dgap = float(route_style.get("dash_gap", 0.0))
    doff = float(eval_track_fn(kfs.get("route_style.dash_offset"), local_frame, route_style.get("dash_offset", 0.0)))
    if dlen > 1.0 and dgap > 0.5:
        period = dlen + dgap
        segs = [math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)]
        total = sum(segs)
        cur = -(doff % period)
        while cur < total:
            s0 = max(0.0, cur)
            s1 = min(total, cur + dlen)
            if s1 > s0 + 0.5:
                p0, _ = _sample_point_and_tangent(pts, s0 / max(1e-6, total))
                p1, _ = _sample_point_and_tangent(pts, s1 / max(1e-6, total))
                od.line([p0, p1], fill=stroke_rgba, width=sw)
            cur += period
    else:
        od.line(pts, fill=stroke_rgba, width=sw, joint="curve")

    # Directional arrowhead
    if route_style.get("arrow_head"):
        asz = float(route_style.get("arrow_size", 18.0))
        (ex, ey), (tx, ty) = _sample_point_and_tangent(pts, 1.0)
        nx, ny = -ty, tx
        p_back = (ex - tx * asz, ey - ty * asz)
        od.polygon([(ex + tx * 2, ey + ty * 2), (p_back[0] + nx * asz * 0.55, p_back[1] + ny * asz * 0.55), (p_back[0] - nx * asz * 0.55, p_back[1] - ny * asz * 0.55)], fill=stroke_rgba)

    # Moving vessel / dot / arrow marker
    mp_default = route_style.get("marker_progress")
    if mp_default is not None or kfs.get("route_style.marker_progress"):
        mp = max(0.0, min(1.0, float(eval_track_fn(kfs.get("route_style.marker_progress"), local_frame, mp_default if mp_default is not None else 0.0))))
        (mx, my), (tx, ty) = _sample_point_and_tangent(pts, mp)
        nx, ny = -ty, tx
        mc = hex_to_rgba_fn(route_style.get("marker_color", "#5EF0D2"), opacity)
        mk = route_style.get("marker_kind", "dot")
        if mk == "vessel":
            # Crisp maritime vessel silhouette pointing along route tangent
            sz = max(12.0, sw * 3.4)
            hull = [
                (mx + tx * sz * 1.15, my + ty * sz * 1.15),
                (mx + tx * sz * 0.25 + nx * sz * 0.45, my + ty * sz * 0.25 + ny * sz * 0.45),
                (mx - tx * sz * 0.85 + nx * sz * 0.38, my - ty * sz * 0.85 + ny * sz * 0.38),
                (mx - tx * sz * 0.85 - nx * sz * 0.38, my - ty * sz * 0.85 - ny * sz * 0.38),
                (mx + tx * sz * 0.25 - nx * sz * 0.45, my + ty * sz * 0.25 - ny * sz * 0.45),
            ]
            od.ellipse((mx - sz * 1.4, my - sz * 1.4, mx + sz * 1.4, my + sz * 1.4), outline=(mc[0], mc[1], mc[2], int(mc[3] * 0.4)), width=3)
            od.polygon(hull, fill=mc, outline=(255, 255, 255, int(opacity * 220)))
        elif mk == "arrow":
            sz = max(10.0, sw * 2.8)
            tri = [(mx + tx * sz, my + ty * sz), (mx - tx * sz * 0.6 + nx * sz * 0.6, my - ty * sz * 0.6 + ny * sz * 0.6), (mx - tx * sz * 0.6 - nx * sz * 0.6, my - ty * sz * 0.6 - ny * sz * 0.6)]
            od.polygon(tri, fill=mc)
        else:
            r = max(6.0, sw * 1.8)
            od.ellipse((mx - r * 1.8, my - r * 1.8, mx + r * 1.8, my + r * 1.8), fill=(mc[0], mc[1], mc[2], int(mc[3] * 0.28)))
            od.ellipse((mx - r, my - r, mx + r, my + r), fill=mc)


# ---------------------------------------------------------------------------
# 5. Archival Documentary Paper Texture Multiply Overlay
# ---------------------------------------------------------------------------

_PAPER_CACHE: dict[tuple[int, int, tuple[int, int, int]], np.ndarray] = {}


def apply_paper_texture_rgba(img: Image.Image, intensity: float = 0.18, warm_tint: tuple[int, int, int] = (232, 222, 200)) -> Image.Image:
    """Deterministic archival paper grain multiply blend (cached per resolution & tint)."""
    if intensity <= 0.005:
        return img
    W, H = img.size
    key = (W, H, warm_tint)
    tex = _PAPER_CACHE.get(key)
    if tex is None:
        rng = np.random.default_rng(1947)
        noise = rng.normal(0.92, 0.08, (max(1, H // 2), max(1, W // 2))).astype(np.float32)
        noise = np.clip(noise, 0.65, 1.0)
        n_up = np.array(Image.fromarray((noise * 255).astype(np.uint8), "L").resize((W, H), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        tint = np.array([warm_tint[0] / 255.0, warm_tint[1] / 255.0, warm_tint[2] / 255.0], dtype=np.float32)
        tex = np.clip(n_up[:, :, None] * tint[None, None, :], 0.0, 1.0)
        if len(_PAPER_CACHE) >= 8:
            _PAPER_CACHE.clear()
        _PAPER_CACHE[key] = tex
    arr = np.array(img, dtype=np.float32) / 255.0
    a = arr[:, :, 3:4]
    k = max(0.0, min(1.0, float(intensity)))
    mul = arr[:, :, :3] * tex
    arr[:, :, :3] = np.clip(arr[:, :, :3] * (1.0 - k) + mul * k, 0.0, 1.0)
    arr[:, :, 3:4] = a
    return Image.fromarray((arr * 255).astype(np.uint8), "RGBA")


# ---------------------------------------------------------------------------
# 6. Auto-Layout Stack Reflow
# ---------------------------------------------------------------------------

def apply_layout_stacks(scene: dict[str, Any], states: dict[str, dict[str, float]]) -> None:
    """Reflow child layers inside any layer declaring `layout_stack` so edited copy never overlaps siblings."""
    for ly in scene.get("layers") or []:
        ls = ly.get("layout_stack")
        if not ls:
            continue
        lid = ly.get("layer_id")
        if lid not in states:
            continue
        pst = states[lid]
        direction = ls.get("direction", "vertical")
        gap = float(ls.get("gap", 24.0))
        pad = float(ls.get("padding", 0.0))
        cx = pst["x"] + pad
        cy = pst["y"] + pad
        for cid in ls.get("child_ids") or []:
            if cid not in states:
                continue
            cst = states[cid]
            cst["x"] = cx
            cst["y"] = cy
            if direction == "horizontal":
                cx += max(40.0, cst["width"] * cst["scale_x"]) + gap
            else:
                cy += max(36.0, cst["height"] * cst["scale_y"]) + gap
        if ls.get("auto_height") and direction == "vertical":
            pst["height"] = max(pst["height"], (cy - gap + pad) - pst["y"])


# ---------------------------------------------------------------------------
# 7. Live 3D -> 2D Socket Resolution & Leader Line
# ---------------------------------------------------------------------------

def resolve_anchor_3d(
    ly: dict[str, Any],
    st: dict[str, float],
    plate_track: dict[str, Any] | None,
    local_frame: int,
) -> tuple[bool, tuple[float, float] | None]:
    """Position a 2D callout relative to a live 3D-projected socket from `track.json`.
    Returns (is_visible, (socket_x, socket_y) or None)."""
    a3 = ly.get("anchor_3d")
    if not a3 or not plate_track:
        return True, None
    aname = a3.get("anchor_name")
    series = (plate_track.get("anchors") or {}).get(aname)
    if not series:
        return True, None
    idx = max(0, min(len(series) - 1, int(local_frame)))
    pt = series[idx]
    if not pt or len(pt) < 3 or pt[0] is None or pt[1] is None:
        return (not a3.get("hide_when_occluded", True)), None
    sx, sy, vis = float(pt[0]), float(pt[1]), bool(pt[2])
    if not vis and a3.get("hide_when_occluded", True):
        return False, (sx, sy)
    st["x"] = sx + float(a3.get("offset_x", 0.0))
    st["y"] = sy + float(a3.get("offset_y", 0.0))
    return True, (sx, sy)


def build_leader_overlay(
    W: int,
    H: int,
    sx: float,
    sy: float,
    lx: float,
    ly: float,
    lw: float,
    lh: float,
    color_rgba: tuple[int, int, int, int],
    width: int = 2,
) -> Image.Image:
    """Draw a crisp engineering target reticle at the 3D socket and angled leader line to the 2D callout."""
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    # Connect to nearest horizontal side of the callout pill
    tx = lx if sx < lx + lw * 0.5 else lx + max(60.0, lw)
    ty = ly + max(24.0, lh * 0.5)
    mx = (sx + tx) * 0.5
    d.line([(sx, sy), (mx, ty), (tx, ty)], fill=color_rgba, width=max(1, width), joint="curve")
    d.ellipse((sx - 11, sy - 11, sx + 11, sy + 11), outline=color_rgba, width=2)
    d.ellipse((sx - 4, sy - 4, sx + 4, sy + 4), fill=color_rgba)
    return ov
