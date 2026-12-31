#!/usr/bin/env python3
"""Video Studio V5 — Phase 11E: Reference Video Style & Pacing Analyzer.

Extracts non-destructive creative inspiration descriptors from a user-provided video:
- shot_boundaries, transition_timing, color_palette, motion_intensity curve & pacing_class
- typography_characteristics (explicitly marked heuristic: true)
- camera_movement_estimates (explicitly marked estimated: true)
- composition_and_pacing, audio_beats (via audio_mix.analyze_music_beats)

Does NOT reconstruct copyrighted or arbitrary videos (`reconstruction_supported: false`).
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audio_mix import analyze_music_beats  # noqa: E402

FFMPEG = "/data/video-studio/bin/ffmpeg"
FFPROBE = "/data/video-studio/bin/ffprobe"


def _probe(video_path: str) -> dict[str, Any]:
    p = subprocess.run(
        [FFPROBE, "-v", "error", "-show_format", "-show_streams", "-print_format", "json", video_path],
        capture_output=True, text=True, timeout=20,
    )
    if p.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {p.stderr[:240]}")
    data = json.loads(p.stdout)
    vs = next((s for s in (data.get("streams") or []) if s.get("codec_type") == "video"), None)
    if not vs:
        raise RuntimeError("No video stream found in reference file")
    has_audio = any(s.get("codec_type") == "audio" for s in (data.get("streams") or []))
    fps_raw = str(vs.get("r_frame_rate") or "30/1")
    if "/" in fps_raw:
        n, d = fps_raw.split("/", 1)
        fps = float(n) / max(1.0, float(d))
    else:
        fps = float(fps_raw)
    dur = float(data.get("format", {}).get("duration") or vs.get("duration") or 0.0)
    w, h = int(vs.get("width") or 0), int(vs.get("height") or 0)
    return {"width": w, "height": h, "fps": round(fps, 3), "duration_seconds": round(dur, 3), "has_audio": has_audio}


def _extract_sample_frames(video_path: str, out_dir: Path, sample_fps: float = 2.0, max_frames: int = 80) -> list[Path]:
    subprocess.run(
        [FFMPEG, "-v", "error", "-y", "-i", video_path,
         "-vf", f"fps={sample_fps},scale=160:-2",
         "-frames:v", str(max_frames),
         str(out_dir / "f_%04d.png")],
        check=True, timeout=35,
    )
    return sorted(out_dir.glob("f_*.png"))


def _palette_from_frames(frames: list[Path], n_colors: int = 6) -> tuple[list[str], str]:
    if not frames:
        return [], "unknown"
    samples = frames[::max(1, len(frames) // 8)][:8]
    strips = []
    lumas = []
    for fp in samples:
        im = Image.open(fp).convert("RGB").resize((64, 64))
        arr = np.asarray(im, dtype=np.float32)
        lumas.append(float((0.2126 * arr[:, :, 0] + 0.7152 * arr[:, :, 1] + 0.0722 * arr[:, :, 2]).mean()))
        strips.append(im)
    mosaic = Image.new("RGB", (64 * len(strips), 64))
    for i, im in enumerate(strips):
        mosaic.paste(im, (i * 64, 0))
    quant = mosaic.quantize(colors=n_colors, method=Image.Quantize.MEDIANCUT).convert("RGB")
    colors = quant.getcolors(maxcolors=n_colors * 4) or []
    colors.sort(key=lambda c: c[0], reverse=True)
    hexes = [f"#{r:02X}{g:02X}{b:02X}" for _, (r, g, b) in colors[:n_colors]]
    mean_luma = sum(lumas) / max(1, len(lumas))
    mood = "dark_moody" if mean_luma < 65 else ("bright_airy" if mean_luma > 175 else "balanced_contrast")
    return hexes, mood


def _estimate_camera_shift(prev_gray: np.ndarray, cur_gray: np.ndarray) -> str:
    """Coarse block-shift motion estimator (explicitly marked estimated: true)."""
    diff = float(np.abs(cur_gray - prev_gray).mean())
    if diff < 3.0:
        return "static"
    best_dx, best_dy, best_err = 0, 0, diff
    for dy in (-6, -3, 0, 3, 6):
        for dx in (-6, -3, 0, 3, 6):
            if dx == 0 and dy == 0:
                continue
            shifted = np.roll(np.roll(prev_gray, dy, axis=0), dx, axis=1)
            err = float(np.abs(cur_gray[8:-8, 8:-8] - shifted[8:-8, 8:-8]).mean())
            if err < best_err - 0.5:
                best_err, best_dx, best_dy = err, dx, dy
    if abs(best_dx) >= 3 and abs(best_dx) > abs(best_dy):
        return "pan_right" if best_dx > 0 else "pan_left"
    if abs(best_dy) >= 3:
        return "tilt_down" if best_dy > 0 else "tilt_up"
    return "dynamic_or_zoom"


def analyze_reference_video(video_path: str) -> dict[str, Any]:
    meta = _probe(video_path)
    sample_fps = 2.0 if meta["duration_seconds"] <= 30 else 1.0
    with tempfile.TemporaryDirectory(prefix="v5_ref_") as td:
        tdir = Path(td)
        frames = _extract_sample_frames(video_path, tdir, sample_fps=sample_fps)
        palette, mood = _palette_from_frames(frames)

        motion_curve: list[dict[str, Any]] = []
        shot_boundaries: list[dict[str, Any]] = [{"index": 0, "time_s": 0.0, "estimated_frame": 0, "kind": "start"}]
        transitions: list[dict[str, Any]] = []
        cam_votes: dict[str, int] = {}
        edge_densities: list[float] = []
        prev_gray = None
        for idx, fp in enumerate(frames):
            arr = np.asarray(Image.open(fp).convert("RGB"), dtype=np.float32)
            gray = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]
            gx = np.abs(np.diff(gray, axis=1))
            edge_densities.append(float((gx > 28.0).mean()))
            t_s = round(idx / sample_fps, 2)
            if prev_gray is not None:
                delta = float(np.abs(gray - prev_gray).mean())
                motion_curve.append({"time_s": t_s, "energy": round(delta, 2)})
                cm = _estimate_camera_shift(prev_gray, gray)
                cam_votes[cm] = cam_votes.get(cm, 0) + 1
                if delta >= 34.0:
                    kind = "hard_cut" if delta >= 50.0 else "dissolve_or_whip"
                    shot_boundaries.append({
                        "index": len(shot_boundaries),
                        "time_s": t_s,
                        "estimated_frame": int(round(t_s * meta["fps"])),
                        "kind": kind,
                        "delta": round(delta, 2),
                    })
                    transitions.append({"at_s": t_s, "type_est": kind, "strength": round(delta / 100.0, 3)})
            prev_gray = gray

        avg_e = sum(m["energy"] for m in motion_curve) / max(1, len(motion_curve))
        peak_e = max((m["energy"] for m in motion_curve), default=0.0)
        pacing = "calm" if avg_e < 6 else ("moderate" if avg_e < 16 else ("dynamic" if avg_e < 30 else "high_energy"))
        shot_count = max(1, len(shot_boundaries))
        avg_shot_s = round(meta["duration_seconds"] / shot_count, 2)
        cpm = round((max(0, shot_count - 1) / max(0.5, meta["duration_seconds"])) * 60.0, 1)
        mean_edge = sum(edge_densities) / max(1, len(edge_densities))

        audio_beats: dict[str, Any] = {"has_audio": meta["has_audio"], "estimated_bpm": None, "beat_frames": []}
        if meta["has_audio"]:
            wav_p = tdir / "ref_audio.wav"
            try:
                subprocess.run(
                    [FFMPEG, "-v", "error", "-y", "-i", video_path, "-vn", "-ac", "1", "-ar", "22050", "-t", "30", str(wav_p)],
                    check=True, timeout=20,
                )
                if wav_p.is_file() and wav_p.stat().st_size > 1000:
                    ab = analyze_music_beats(wav_p, meta["fps"])
                    audio_beats.update({
                        "estimated_bpm": ab.get("estimated_bpm"),
                        "bpm_confidence": ab.get("bpm_confidence"),
                        "beat_frames": (ab.get("beat_frames") or [])[:120],
                    })
            except Exception as exc:
                audio_beats["error"] = str(exc)[:120]

    w, h = meta["width"], meta["height"]
    ar = "9:16" if h > w * 1.3 else ("1:1" if abs(w - h) <= max(w, h) * 0.1 else "16:9")
    dominant_cam = max(cam_votes.items(), key=lambda kv: kv[1])[0] if cam_votes else "unknown"
    return {
        "reconstruction_supported": False,
        "usage_note": "Descriptors for original creative direction inspiration only; does not reconstruct copyrighted or arbitrary videos.",
        "composition_and_pacing": {
            **meta,
            "aspect_ratio_bucket": ar,
            "shot_count_est": shot_count,
            "avg_shot_seconds": avg_shot_s,
            "cuts_per_minute": cpm,
            "pacing_class": pacing,
        },
        "color_palette": {"dominant_hex": palette, "luminance_mood": mood},
        "motion_intensity": {"avg_energy": round(avg_e, 2), "peak_energy": round(peak_e, 2), "curve": motion_curve[:60]},
        "shot_boundaries": shot_boundaries[:40],
        "transition_timing": transitions[:40],
        "camera_movement_estimates": {"estimated": True, "dominant": dominant_cam, "distribution": cam_votes},
        "typography_characteristics": {
            "heuristic": True,
            "edge_density": round(mean_edge, 4),
            "likely_text_heavy": mean_edge >= 0.08,
            "note": "Estimated from horizontal high-contrast edge density; not OCR.",
        },
        "audio_beats": audio_beats,
    }


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: reference_analyzer.py <video_path>"}))
        return 2
    res = analyze_reference_video(sys.argv[1])
    print(json.dumps(res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
