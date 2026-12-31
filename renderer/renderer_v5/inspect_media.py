#!/usr/bin/env python3
"""Video Studio V5 — Phase 11F+: Media Frame, Range, PNG Contact Sheet & Audio Preview Inspector."""
from __future__ import annotations

import hashlib
import json
import math
import subprocess
import sys
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

FFMPEG = "/data/video-studio/bin/ffmpeg"
FFPROBE = "/data/video-studio/bin/ffprobe"
FONT_BOLD = "/data/video-studio/fonts/inter-latin-700-normal.ttf"
MAX_SAMPLES = 36
DEFAULT_SAMPLES = 9


def _parse_fraction(raw: str | None, fallback: str = "30/1") -> Fraction:
    s = str(raw or fallback).strip()
    try:
        if "/" in s:
            num_s, den_s = s.split("/", 1)
            num, den = int(num_s), int(den_s)
            if num > 0 and den > 0:
                return Fraction(num, den)
        else:
            f = float(s)
            if f > 0 and math.isfinite(f):
                return Fraction(f).limit_denominator(100000)
    except (ValueError, ZeroDivisionError):
        pass
    num_s, den_s = fallback.split("/")
    return Fraction(int(num_s), int(den_s))


def _format_ts_ms(sec: float | Fraction) -> str:
    """Format video-relative time strictly as MM:SS.mmm (millisecond precision)."""
    total_ms = max(0, int(round(float(sec) * 1000.0)))
    mins, rem_ms = divmod(total_ms, 60_000)
    secs, ms = divmod(rem_ms, 1000)
    return f"{mins:02d}:{secs:02d}.{ms:03d}"


def _read_vfr_pts(mp4_path: str) -> list[float]:
    """Read decoded presentation timestamps per frame normalized relative to frame 0."""
    p = subprocess.run(
        [
            FFPROBE, "-v", "error", "-select_streams", "v:0",
            "-show_entries", "frame=best_effort_timestamp_time,pkt_pts_time",
            "-of", "json", mp4_path,
        ],
        capture_output=True, text=True, timeout=60,
    )
    if p.returncode != 0:
        raise RuntimeError(f"ffprobe PTS scan failed: {p.stderr[:200]}")
    frames = (json.loads(p.stdout) or {}).get("frames") or []
    pts_raw: list[float] = []
    for fr in frames:
        val = fr.get("best_effort_timestamp_time")
        if val is None or val == "N/A":
            val = fr.get("pkt_pts_time")
        try:
            pts_raw.append(float(val))
        except (TypeError, ValueError):
            pts_raw.append(pts_raw[-1] if pts_raw else 0.0)
    if not pts_raw:
        return []
    t0 = pts_raw[0]
    return [max(0.0, t - t0) for t in pts_raw]


def _probe_nb_frames(mp4_path: str, vs: dict[str, Any] | None, v_dur: float, r_fps: Fraction) -> int:
    raw_nb = (vs or {}).get("nb_frames")
    if raw_nb is not None and str(raw_nb).isdigit() and int(raw_nb) > 0:
        return int(raw_nb)
    p = subprocess.run(
        [
            FFPROBE, "-v", "error", "-count_packets", "-select_streams", "v:0",
            "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", mp4_path,
        ],
        capture_output=True, text=True, timeout=30,
    )
    txt = (p.stdout or "").strip()
    if p.returncode == 0 and txt.isdigit() and int(txt) > 0:
        return int(txt)
    return max(1, int(round(v_dur * float(r_fps))))


def _probe_media(mp4_path: str) -> dict[str, Any]:
    p = subprocess.run(
        [FFPROBE, "-v", "error", "-show_format", "-show_streams", "-print_format", "json", mp4_path],
        capture_output=True, text=True, timeout=15,
    )
    if p.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {p.stderr[:200]}")
    j = json.loads(p.stdout)
    vs = next((s for s in (j.get("streams") or []) if s.get("codec_type") == "video"), None)
    if vs is None:
        raise RuntimeError("No video stream found in media")
    as_ = next((s for s in (j.get("streams") or []) if s.get("codec_type") == "audio"), None)

    r_raw = str(vs.get("r_frame_rate") or "30/1")
    avg_raw = str(vs.get("avg_frame_rate") or r_raw)
    r_frac = _parse_fraction(r_raw, "30/1")
    avg_frac = _parse_fraction(avg_raw, r_raw) if avg_raw not in ("0/0", "0/1", "") else r_frac

    v_dur = float(vs.get("duration") or j.get("format", {}).get("duration") or 0.0)
    a_dur = float(as_.get("duration") or 0.0) if as_ else None
    drift_ms = round((a_dur - v_dur) * 1000.0, 2) if a_dur is not None else None
    nb_frames = _probe_nb_frames(mp4_path, vs, v_dur, r_frac)

    r_val = float(r_frac)
    avg_val = float(avg_frac)
    is_vfr = False
    if r_val > 0 and avg_val > 0 and abs(avg_val - r_val) / max(r_val, avg_val) > 0.005:
        is_vfr = True
    elif v_dur > 0.25 and r_val > 0 and nb_frames >= 3:
        expected_dur = nb_frames / r_val
        if abs(expected_dur - v_dur) / max(expected_dur, v_dur) > 0.02:
            is_vfr = True

    return {
        "width": int(vs.get("width") or 0),
        "height": int(vs.get("height") or 0),
        "fps": round(r_val, 6),
        "fps_rational": f"{r_frac.numerator}/{r_frac.denominator}",
        "fps_num": r_frac.numerator,
        "fps_den": r_frac.denominator,
        "avg_fps_rational": f"{avg_frac.numerator}/{avg_frac.denominator}",
        "is_vfr": is_vfr,
        "timestamp_source": "decoded_pts" if is_vfr else "rational_fps",
        "nb_frames": nb_frames,
        "video_duration_s": round(v_dur, 4),
        "audio_duration_s": round(a_dur, 4) if a_dur is not None else None,
        "av_sync_drift_ms": drift_ms,
        "has_audio": as_ is not None,
    }


def _frame_metrics(png_path: Path) -> dict[str, Any]:
    im = Image.open(png_path).convert("RGB")
    arr = np.asarray(im, dtype=np.float32)
    gray = 0.2126 * arr[:, :, 0] + 0.7152 * arr[:, :, 1] + 0.0722 * arr[:, :, 2]
    dx = np.abs(np.diff(gray, axis=1))
    dy = np.abs(np.diff(gray, axis=0))
    sharpness = float(dx.mean() + dy.mean())
    p5, p95 = float(np.percentile(gray, 5)), float(np.percentile(gray, 95))
    sha = hashlib.sha256(png_path.read_bytes()).hexdigest()
    return {
        "width": im.width,
        "height": im.height,
        "sha256": sha,
        "luma_mean": round(float(gray.mean()), 2),
        "contrast_spread": round(p95 - p5, 2),
        "edge_sharpness": round(sharpness, 2),
        "near_blank": float(gray.std()) < 1.5,
        "excessive_blur_flag": sharpness < 1.2 and float(gray.std()) >= 3.0,
    }


def _load_label_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    try:
        if Path(FONT_BOLD).is_file():
            return ImageFont.truetype(FONT_BOLD, size)
    except Exception:
        pass
    return ImageFont.load_default()


def _extract_unique_frames_ffmpeg(
    mp4_path: str,
    uniq_indices: list[int],
    od: Path,
    meta: dict[str, Any],
    vfr_pts: list[float] | None,
) -> dict[int, Path]:
    """Extract exact zero-based frames in a single FFmpeg pass using `select='eq(n,...)'`."""
    mapping: dict[int, Path] = {}
    if not uniq_indices:
        return mapping
    dec_dir = od / "_dec"
    dec_dir.mkdir(parents=True, exist_ok=True)
    # Remove stale files if directory reused
    for old in dec_dir.glob("dec_*.png"):
        old.unlink()
    expr = "+".join(f"eq(n\\,{fi})" for fi in uniq_indices)
    cmd = [
        FFMPEG, "-v", "error", "-y", "-i", mp4_path,
        "-vf", f"select='{expr}'",
        "-fps_mode", "passthrough",
        "-frames:v", str(len(uniq_indices)),
        str(dec_dir / "dec_%06d.png"),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    produced = sorted(dec_dir.glob("dec_*.png"))
    if res.returncode == 0 and len(produced) == len(uniq_indices):
        for fi, fp in zip(uniq_indices, produced):
            stable = dec_dir / f"f_{fi:06d}.png"
            fp.replace(stable)
            mapping[fi] = stable
        return mapping

    # Fallback: per-frame accurate seek (never silently skip a frame)
    r_frac = Fraction(meta["fps_num"], meta["fps_den"])
    for fi in uniq_indices:
        ts = vfr_pts[fi] if (vfr_pts and fi < len(vfr_pts)) else float(Fraction(fi, 1) / r_frac)
        out_p = dec_dir / f"fb_{fi:06d}.png"
        subprocess.run(
            [FFMPEG, "-v", "error", "-y", "-i", mp4_path, "-ss", f"{ts:.6f}", "-frames:v", "1", str(out_p)],
            check=True, timeout=30,
        )
        mapping[fi] = out_p
    return mapping


_PRESET_WIDTHS = {
    "source": None,
    "1080p": 1080,
    "720p": 720,
    "480p": 480,
    "360p": 360,
}


def _resolve_max_width(preview_resolution: str | None = None, max_width: int | None = None) -> int | None:
    if max_width is not None:
        mw = int(max_width)
        return max(160, min(2160, mw))
    if preview_resolution is None:
        return None
    key = str(preview_resolution).strip().lower()
    if key not in _PRESET_WIDTHS:
        raise ValueError(f"INVALID_PREVIEW_RESOLUTION: {preview_resolution!r} (expected source|1080p|720p|480p|360p)")
    return _PRESET_WIDTHS[key]


def _scale_png_if_needed(img_path: Path, max_w: int | None) -> tuple[int, int]:
    im = Image.open(img_path)
    src_w, src_h = im.size
    if max_w is not None and src_w > max_w:
        new_w = max(2, int(max_w))
        new_h = max(2, int(round(src_h * (new_w / float(src_w)))))
        im = im.convert("RGB").resize((new_w, new_h), Image.Resampling.LANCZOS)
        im.save(img_path, "PNG", optimize=True)
        return new_w, new_h
    return src_w, src_h


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _compute_tile_layout(
    num_tiles: int,
    src_w: int,
    src_h: int,
    max_sheet_w: int = 1920,
    max_sheet_h: int = 2160,
    forced_cols: int | None = None,
) -> tuple[int, int, int, int, int]:
    """Return (cols, rows, tile_w, tile_h, label_bar_h) preserving exact aspect ratio with zero crop."""
    cols = max(1, int(forced_cols)) if forced_cols else max(1, int(math.ceil(math.sqrt(num_tiles))))
    rows = max(1, int(math.ceil(num_tiles / float(cols))))
    pad = 10
    label_bar_h = 32 if cols <= 4 else 28
    max_sheet_w = max(240, min(2160, int(max_sheet_w)))
    max_sheet_h = max(240, min(2160, int(max_sheet_h)))
    max_tw = max(120, (max_sheet_w - (cols + 1) * pad) // cols)
    max_th = max(100, (max_sheet_h - (rows + 1) * pad - rows * label_bar_h) // rows)
    aspect = src_w / float(max(1, src_h))
    # Start from crisp preferred tile width and clamp to fit sheet bounds without cropping
    pref_tw = 480 if aspect >= 1.0 else 360
    tw = min(pref_tw, max_tw, src_w if src_w >= 240 else pref_tw)
    th = int(round(tw / aspect))
    if th > max_th:
        th = max_th
        tw = max(80, int(round(th * aspect)))
    # Ensure even >= 2 dimensions
    tw = max(2, tw)
    th = max(2, th)
    return cols, rows, tw, th, label_bar_h


def _build_contact_sheet_png(
    indices: list[int],
    frame_paths: dict[int, Path],
    ts_list: list[float],
    tc_list: list[str],
    out_png: Path,
    src_w: int,
    src_h: int,
    max_sheet_w: int = 1920,
    max_sheet_h: int = 2160,
    forced_cols: int | None = None,
) -> dict[str, Any]:
    cols, rows, tw, th, bar_h = _compute_tile_layout(
        len(indices), src_w, src_h, max_sheet_w=max_sheet_w, max_sheet_h=max_sheet_h, forced_cols=forced_cols
    )
    pad = 10
    sheet_w = cols * tw + (cols + 1) * pad
    sheet_h = rows * (th + bar_h) + (rows + 1) * pad
    sheet = Image.new("RGB", (sheet_w, sheet_h), (8, 15, 26))
    draw = ImageDraw.Draw(sheet)
    font_size = 16 if tw >= 300 else (13 if tw >= 210 else 11)
    font = _load_label_font(font_size)

    for pos, fi in enumerate(indices):
        r, c = divmod(pos, cols)
        ox = pad + c * (tw + pad)
        oy = pad + r * (th + bar_h + pad)
        im = Image.open(frame_paths[fi]).convert("RGB")
        # Strictly preserve aspect ratio with zero cropping
        if im.size != (tw, th):
            im = im.resize((tw, th), Image.Resampling.LANCZOS)
        sheet.paste(im, (ox, oy))
        # Dedicated label footer OUTSIDE video frame (zero occlusion of video pixels)
        draw.rectangle((ox, oy + th, ox + tw, oy + th + bar_h), fill=(12, 24, 42))
        label = f"F{fi:05d}  {tc_list[pos]}"
        draw.text((ox + 8, oy + th + max(4, (bar_h - font_size) // 2 - 1)), label, font=font, fill=(94, 240, 210))

    sheet.save(out_png, "PNG", optimize=True)
    return {
        "path": str(out_png),
        "width": sheet_w,
        "height": sheet_h,
        "grid": {
            "cols": cols,
            "rows": rows,
            "tile_width": tw,
            "tile_height": th,
            "label_bar_height": bar_h,
        },
        "frame_indices": indices,
        "timestamps": tc_list,
        "timestamp_seconds": [round(t, 6) for t in ts_list],
    }


def extract_frame(
    mp4_path: str,
    out_png: str,
    frame: int | None = None,
    timestamp_seconds: float | None = None,
    preview_resolution: str | None = None,
    max_width: int | None = None,
) -> dict[str, Any]:
    meta = _probe_media(mp4_path)
    r_frac = Fraction(meta["fps_num"], meta["fps_den"])
    vfr_pts = _read_vfr_pts(mp4_path) if meta["is_vfr"] else None
    nb = len(vfr_pts) if vfr_pts else meta["nb_frames"]
    if frame is not None:
        idx = max(0, min(max(0, nb - 1), int(frame)))
        ts = vfr_pts[idx] if vfr_pts else float(Fraction(idx, 1) / r_frac)
    else:
        req_ts = max(0.0, min(max(0.0, meta["video_duration_s"]), float(timestamp_seconds or 0.0)))
        if vfr_pts:
            idx = min(range(len(vfr_pts)), key=lambda i: abs(vfr_pts[i] - req_ts))
            ts = vfr_pts[idx]
        else:
            idx = max(0, min(max(0, nb - 1), int(round(req_ts * float(r_frac)))))
            ts = float(Fraction(idx, 1) / r_frac)

    out_p = Path(out_png)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    if vfr_pts:
        mapping = _extract_unique_frames_ffmpeg(mp4_path, [idx], out_p.parent, meta, vfr_pts)
        Path(mapping[idx]).replace(out_p)
    else:
        subprocess.run(
            [FFMPEG, "-v", "error", "-y", "-ss", f"{ts:.6f}", "-i", mp4_path, "-frames:v", "1", str(out_p)],
            check=True, timeout=20,
        )
    target_mw = _resolve_max_width(preview_resolution, max_width)
    out_w, out_h = _scale_png_if_needed(out_p, target_mw)
    fm = _frame_metrics(out_p)
    return {
        "frame": idx,
        "timestamp_seconds": round(ts, 4),
        "timecode": _format_ts_ms(ts),
        "width": out_w,
        "height": out_h,
        "output_path": str(out_p),
        "media": meta,
        "metrics": fm,
    }


def _nearest_frame_for_sec(target_s: float, meta: dict[str, Any], vfr_pts: list[float] | None, nb: int) -> int:
    if vfr_pts:
        return min(range(len(vfr_pts)), key=lambda i: abs(vfr_pts[i] - target_s))
    r_frac = Fraction(meta["fps_num"], meta["fps_den"])
    return max(0, min(max(0, nb - 1), int(round(target_s * float(r_frac)))))


def extract_frame_range(
    mp4_path: str,
    out_dir: str,
    start_frame: int | None = None,
    end_frame: int | None = None,
    step: int | None = None,
    include_clip: bool = False,
    contact_sheet: bool | None = None,
    sample_count: int | None = None,
    start_seconds: float | None = None,
    end_seconds: float | None = None,
    frames: list[int] | None = None,
    include_audio: bool | None = None,
    preview_resolution: str | None = None,
    max_width: int | None = None,
    clip_duration_seconds: float | None = None,
    highlight_frames: list[int] | None = None,
    transition_frames: list[int] | None = None,
) -> dict[str, Any]:
    meta = _probe_media(mp4_path)
    r_frac = Fraction(meta["fps_num"], meta["fps_den"])
    vfr_pts = _read_vfr_pts(mp4_path) if meta["is_vfr"] else None
    nb = len(vfr_pts) if vfr_pts else meta["nb_frames"]
    if vfr_pts:
        meta["nb_frames"] = nb
    max_frame_idx = max(0, nb - 1)
    vid_dur = float(vfr_pts[-1]) if (vfr_pts and len(vfr_pts) > 0) else float(meta["video_duration_s"])

    # Resolve selection mode & reject conflicting combinations
    has_frames = frames is not None
    has_frame_range = (start_frame is not None) or (end_frame is not None)
    has_sec_range = (start_seconds is not None) or (end_seconds is not None)
    if sum([has_frames, has_frame_range, has_sec_range]) > 1:
        raise ValueError("CONFLICTING_SELECTION_MODE: supply at most one of frames, start_frame/end_frame, or start_seconds/end_seconds")
    if has_frames and (step is not None or sample_count is not None):
        raise ValueError("CONFLICTING_SELECTION_MODE: frames cannot be combined with step or sample_count")
    if step is not None and sample_count is not None:
        raise ValueError("CONFLICTING_SELECTION_MODE: step cannot be combined with sample_count")

    if sample_count is not None:
        sc_int = int(sample_count)
        if isinstance(sample_count, bool) or sc_int != sample_count or sc_int < 1 or sc_int > MAX_SAMPLES:
            raise ValueError(f"INVALID_SAMPLE_COUNT: sample_count must be an integer between 1 and {MAX_SAMPLES}")
    else:
        sc_int = None

    want_sheet = True if contact_sheet is None else bool(contact_sheet)
    od = Path(out_dir)
    od.mkdir(parents=True, exist_ok=True)

    clip_t0: float | None = None
    clip_t1: float | None = None

    if has_frames:
        if not isinstance(frames, list) or len(frames) < 1 or len(frames) > MAX_SAMPLES:
            raise ValueError(f"INVALID_FRAMES: frames must contain 1..{MAX_SAMPLES} integer indices")
        indices: list[int] = []
        for fval in frames:
            if isinstance(fval, bool) or not isinstance(fval, int):
                raise ValueError(f"INVALID_FRAMES: frame index must be an integer (got {fval!r})")
            if fval < 0 or fval > max_frame_idx:
                raise ValueError(f"FRAME_OUT_OF_RANGE: frame {fval} outside [0, {max_frame_idx}]")
            indices.append(fval)
        sf, ef = min(indices), max(indices)
    elif has_sec_range:
        s0 = 0.0 if start_seconds is None else float(start_seconds)
        s1 = vid_dur if end_seconds is None else float(end_seconds)
        if s0 < 0 or s1 < s0 or s0 > vid_dur + 0.05:
            raise ValueError(f"INVALID_SECONDS_RANGE: [{s0}, {s1}] outside [0, {vid_dur:.3f}]")
        s1 = min(s1, vid_dur)
        sf = _nearest_frame_for_sec(s0, meta, vfr_pts, nb)
        ef = max(sf, _nearest_frame_for_sec(s1, meta, vfr_pts, nb))
        clip_t0, clip_t1 = s0, s1
        if step is not None:
            st = max(1, int(step))
            indices = list(range(sf, ef + 1, st))[:MAX_SAMPLES]
        else:
            n = min(sc_int if sc_int is not None else DEFAULT_SAMPLES, ef - sf + 1)
            indices = [sf] if (n <= 1 or sf == ef) else [int(round(sf + i * (ef - sf) / float(n - 1))) for i in range(n)]
    elif has_frame_range:
        sf_raw = 0 if start_frame is None else int(start_frame)
        ef_raw = max_frame_idx if end_frame is None else int(end_frame)
        if sf_raw < 0 or ef_raw < sf_raw or sf_raw > max_frame_idx:
            raise ValueError(f"INVALID_FRAME_RANGE: [{sf_raw}, {ef_raw}] outside [0, {max_frame_idx}]")
        sf = sf_raw
        ef = min(ef_raw, max_frame_idx)
        if step is not None:
            st = int(step)
            if st < 1:
                raise ValueError("INVALID_STEP: step must be >= 1")
            indices = list(range(sf, ef + 1, st))[:MAX_SAMPLES]
        else:
            n = min(sc_int if sc_int is not None else DEFAULT_SAMPLES, ef - sf + 1)
            indices = [sf] if (n <= 1 or sf == ef) else [int(round(sf + i * (ef - sf) / float(n - 1))) for i in range(n)]
    else:
        # No range/frames supplied: full-video sampling when contact_sheet=true
        sf, ef = 0, max_frame_idx
        if step is not None:
            st = max(1, int(step))
            indices = list(range(sf, ef + 1, st))[:MAX_SAMPLES]
        else:
            n = min(sc_int if sc_int is not None else DEFAULT_SAMPLES, ef - sf + 1)
            indices = [sf] if (n <= 1 or sf == ef) else [int(round(sf + i * (ef - sf) / float(n - 1))) for i in range(n)]

    if not indices:
        indices = [sf]

    # Single-pass frame-exact decode of unique indices; preserve requested ordering!
    uniq_indices = sorted(set(indices))
    decoded_map = _extract_unique_frames_ffmpeg(mp4_path, uniq_indices, od, meta, vfr_pts)

    ts_list: list[float] = []
    tc_list: list[str] = []
    frames_info: list[dict[str, Any]] = []
    prev_arr = None
    for fi in indices:
        ts_val = vfr_pts[fi] if (vfr_pts and fi < len(vfr_pts)) else float(Fraction(fi, 1) / r_frac)
        tc = _format_ts_ms(ts_val)
        ts_list.append(ts_val)
        tc_list.append(tc)
        fp = decoded_map[fi]
        fm = _frame_metrics(fp)
        im = Image.open(fp).convert("RGB")
        arr = np.asarray(im.resize((160, 90)), dtype=np.float32)
        delta = round(float(np.abs(arr - prev_arr).mean()), 2) if prev_arr is not None else 0.0
        prev_arr = arr
        fm["frame_delta"] = delta
        frames_info.append({
            "frame": fi,
            "timestamp_seconds": round(ts_val, 6),
            "timecode": tc,
            "metrics": fm,
        })

    target_mw = _resolve_max_width(preview_resolution, max_width)
    sheet_max_w = target_mw if target_mw is not None else 1920
    sheet_max_h = 2160 if sheet_max_w >= 1200 else max(720, int(round(sheet_max_w * 1.6)))

    sheet_path: str | None = None
    contact_sheet_meta: dict[str, Any] | None = None
    if want_sheet:
        out_png = od / "contact_sheet.png"
        contact_sheet_meta = _build_contact_sheet_png(
            indices, decoded_map, ts_list, tc_list, out_png, meta["width"], meta["height"],
            max_sheet_w=sheet_max_w, max_sheet_h=sheet_max_h,
        )
        contact_sheet_meta["fps"] = {
            "rational": meta["fps_rational"],
            "value": meta["fps"],
            "is_vfr": meta["is_vfr"],
            "timestamp_source": meta["timestamp_source"],
        }
        sheet_path = str(out_png)

    # Optional highlight keyframes (standalone scaled PNGs)
    highlight_paths: list[dict[str, Any]] = []
    if highlight_frames:
        hf_indices = [max(0, min(max_frame_idx, int(x))) for x in highlight_frames[:4]]
        hf_uniq = []
        for x in hf_indices:
            if x not in hf_uniq:
                hf_uniq.append(x)
        missing_hf = [x for x in hf_uniq if x not in decoded_map]
        if missing_hf:
            extra_map = _extract_unique_frames_ffmpeg(mp4_path, missing_hf, od, meta, vfr_pts)
            decoded_map.update(extra_map)
        hl_mw = target_mw if target_mw is not None else 720
        for fi in hf_uniq:
            src_p = decoded_map[fi]
            hl_p = od / f"highlight_{fi:05d}.png"
            im = Image.open(src_p).convert("RGB")
            if im.width > hl_mw:
                nw = max(2, int(hl_mw))
                nh = max(2, int(round(im.height * (nw / float(im.width)))))
                im = im.resize((nw, nh), Image.Resampling.LANCZOS)
            im.save(hl_p, "PNG", optimize=True)
            ts_val = vfr_pts[fi] if (vfr_pts and fi < len(vfr_pts)) else float(Fraction(fi, 1) / r_frac)
            highlight_paths.append({
                "frame": fi,
                "timestamp_seconds": round(ts_val, 6),
                "timecode": _format_ts_ms(ts_val),
                "path": str(hl_p),
                "width": im.width,
                "height": im.height,
                "bytes": hl_p.stat().st_size,
                "sha256": _sha256_file(hl_p),
            })

    # Optional transition motion-sequence strip around scene boundaries
    transition_strip_path: str | None = None
    transition_strip_meta: dict[str, Any] | None = None
    if transition_frames:
        offsets = (-6, -3, -1, 0, 1, 3, 6)
        t_indices: list[int] = []
        for center in transition_frames[:3]:
            c_idx = max(0, min(max_frame_idx, int(center)))
            for off in offsets:
                cand = max(0, min(max_frame_idx, c_idx + off))
                if cand not in t_indices:
                    t_indices.append(cand)
                if len(t_indices) >= 12:
                    break
            if len(t_indices) >= 12:
                break
        t_indices.sort()
        missing_tr = [x for x in t_indices if x not in decoded_map]
        if missing_tr:
            extra_tr = _extract_unique_frames_ffmpeg(mp4_path, missing_tr, od, meta, vfr_pts)
            decoded_map.update(extra_tr)
        t_ts = [vfr_pts[fi] if (vfr_pts and fi < len(vfr_pts)) else float(Fraction(fi, 1) / r_frac) for fi in t_indices]
        t_tc = [_format_ts_ms(tv) for tv in t_ts]
        tr_png = od / "transition_strip.png"
        tr_cols = min(6, max(1, len(t_indices)))
        transition_strip_meta = _build_contact_sheet_png(
            t_indices, decoded_map, t_ts, t_tc, tr_png, meta["width"], meta["height"],
            max_sheet_w=min(sheet_max_w, 1800), max_sheet_h=1200, forced_cols=tr_cols,
        )
        transition_strip_meta["fps"] = {
            "rational": meta["fps_rational"],
            "value": meta["fps"],
            "is_vfr": meta["is_vfr"],
            "timestamp_source": meta["timestamp_source"],
        }
        transition_strip_meta["center_frames"] = [max(0, min(max_frame_idx, int(c))) for c in transition_frames[:3]]
        transition_strip_path = str(tr_png)

    clip_path: str | None = None
    clip_meta: dict[str, Any] | None = None
    if include_clip:
        max_clip = max(0.2, min(10.0, float(clip_duration_seconds))) if clip_duration_seconds is not None else 5.0
        if clip_t0 is None or clip_t1 is None:
            t0 = vfr_pts[sf] if (vfr_pts and sf < len(vfr_pts)) else float(Fraction(sf, 1) / r_frac)
            t1_end = vfr_pts[ef] if (vfr_pts and ef < len(vfr_pts)) else float(Fraction(ef + 1, 1) / r_frac)
            dur = max(0.2, min(max_clip, max(0.2, t1_end - t0)))
        else:
            t0 = max(0.0, clip_t0)
            dur = max(0.2, min(max_clip, max(0.2, clip_t1 - t0)))
        want_audio = meta["has_audio"] if include_audio is None else (bool(include_audio) and meta["has_audio"])
        cp = od / "range_clip.mp4"
        cmd = [FFMPEG, "-v", "error", "-y", "-ss", f"{t0:.6f}", "-i", mp4_path, "-t", f"{dur:.6f}", "-map", "0:v:0"]
        if want_audio:
            cmd += ["-map", "0:a:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-movflags", "+faststart", str(cp)]
        else:
            cmd += ["-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(cp)]
        subprocess.run(cmd, check=True, timeout=30)
        clip_path = str(cp)
        clip_meta = {
            "path": str(cp),
            "include_audio": bool(want_audio),
            "has_audio": bool(want_audio),
            "start_seconds": round(t0, 4),
            "duration_seconds": round(dur, 4),
        }

    return {
        "sheet_path": sheet_path,
        "clip_path": clip_path,
        "highlight_paths": highlight_paths,
        "transition_strip_path": transition_strip_path,
        "contact_sheet_meta": contact_sheet_meta,
        "transition_strip_meta": transition_strip_meta,
        "clip_meta": clip_meta,
        "start_frame": sf,
        "end_frame": ef,
        "sampled_count": len(frames_info),
        "frames": frames_info,
        "media": meta,
    }


def extract_audio_preview(
    mp4_or_wav: str,
    out_mp3: str,
    start_seconds: float = 0.0,
    duration_seconds: float = 5.0,
    audio_format: str = "mp3",
) -> dict[str, Any]:
    meta = _probe_media(mp4_or_wav)
    fmt = str(audio_format or "mp3").strip().lower()
    if fmt not in ("mp3", "wav"):
        raise ValueError(f"INVALID_AUDIO_FORMAT: {audio_format!r} (expected mp3|wav)")
    mime = "audio/wav" if fmt == "wav" else "audio/mpeg"
    if not meta["has_audio"]:
        return {"has_audio": False, "format": fmt, "mime_type": mime, "av_sync_drift_ms": None, "output_path": None}
    st = max(0.0, float(start_seconds))
    dur = max(0.2, min(15.0, float(duration_seconds)))
    op = Path(out_mp3)
    op.parent.mkdir(parents=True, exist_ok=True)
    codec_args = (
        ["-c:a", "pcm_s16le", "-ac", "1", "-ar", "24000"]
        if fmt == "wav"
        else ["-c:a", "libmp3lame", "-b:a", "96k"]
    )
    subprocess.run(
        [FFMPEG, "-v", "error", "-y", "-ss", f"{st:.3f}", "-t", f"{dur:.3f}", "-i", mp4_or_wav,
         "-vn", *codec_args, str(op)],
        check=True, timeout=20,
    )
    vd = subprocess.run(
        [FFMPEG, "-hide_banner", "-i", str(op), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True, text=True, timeout=15,
    )
    mean_db, max_db = None, None
    for line in (vd.stderr or "").splitlines():
        if "mean_volume:" in line:
            mean_db = float(line.split("mean_volume:")[1].split("dB")[0].strip())
        if "max_volume:" in line:
            max_db = float(line.split("max_volume:")[1].split("dB")[0].strip())
    return {
        "has_audio": True,
        "format": fmt,
        "mime_type": mime,
        "output_path": str(op),
        "start_seconds": st,
        "duration_seconds": dur,
        "mean_volume_db": mean_db,
        "max_volume_db": max_db,
        "clipping_detected": (max_db is not None and max_db >= -0.1),
        "av_sync_drift_ms": meta["av_sync_drift_ms"],
        "media": meta,
    }


def main() -> int:
    cmd = sys.argv[1]
    if cmd == "frame":
        args = json.loads(sys.argv[2])
        print(json.dumps(extract_frame(
            args["input"], args["output"], args.get("frame"), args.get("timestamp_seconds"),
            preview_resolution=args.get("preview_resolution"), max_width=args.get("max_width"),
        )))
    elif cmd == "range":
        args = json.loads(sys.argv[2])
        print(json.dumps(extract_frame_range(
            args["input"],
            args["out_dir"],
            start_frame=args.get("start_frame"),
            end_frame=args.get("end_frame"),
            step=args.get("step"),
            include_clip=bool(args.get("include_clip", False)),
            contact_sheet=args.get("contact_sheet"),
            sample_count=args.get("sample_count"),
            start_seconds=args.get("start_seconds"),
            end_seconds=args.get("end_seconds"),
            frames=args.get("frames"),
            include_audio=args.get("include_audio"),
            preview_resolution=args.get("preview_resolution"),
            max_width=args.get("max_width"),
            clip_duration_seconds=args.get("clip_duration_seconds"),
            highlight_frames=args.get("highlight_frames"),
            transition_frames=args.get("transition_frames"),
        )))
    elif cmd == "audio":
        args = json.loads(sys.argv[2])
        print(json.dumps(extract_audio_preview(
            args["input"], args["output"], args.get("start_seconds", 0.0), args.get("duration_seconds", 5.0),
            audio_format=args.get("audio_format", "mp3"),
        )))
    else:
        raise ValueError(f"Unknown cmd: {cmd}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
