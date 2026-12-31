#!/usr/bin/env python3
"""Unified V5 Colab GPU Runner (`run.py board.json` when `engine == 'v5_unified'`).

Runs ENTIRELY IN-PROCESS inside Colab's verified NVIDIA EGL context so both
`e3d/scene.py` AND `gpu_compositor.ModernGLCompositor` inherit `egl_select.install_hook`:
1. Reuses any `pre_rendered_plates` packed under `plates/<scene_id>.mp4` (skipping 3D render).
2. Renders uncached `3d_moderngl` scene shots in-process via `e3d/scene.py` (3 args).
3. Runs `render_frames.run_bundle(bundle)` in-process with `STUDIO_FONT_DIR`/`STUDIO_FFMPEG`.
4. Copies outputs to `render/` (`master.mp4`, `storyboard.jpg`, `plate_3d.mp4`,
   `frame_hashes.json`, `qc_report.json`, `segment_manifest.json`, `audio_qc.json`, `tracks.json`).
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Any


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: v5_colab_runner.py <board.json>", file=sys.stderr)
        return 2
    board_path = Path(sys.argv[1]).resolve()
    work_dir = board_path.parent
    board = json.loads(board_path.read_text(encoding="utf-8"))
    timeline = board["timeline"]
    render_dir = work_dir / (board.get("output") or "render")
    render_dir.mkdir(parents=True, exist_ok=True)

    # Configure portable env in-process before importing render_frames
    os.environ["STUDIO_FONT_DIR"] = str(work_dir / "fonts")
    ff = shutil.which("ffmpeg")
    fp = shutil.which("ffprobe")
    if ff:
        os.environ["STUDIO_FFMPEG"] = ff
    if fp:
        os.environ["STUDIO_FFPROBE"] = fp

    sys.path.insert(0, str(work_dir))

    t0 = time.monotonic()
    plate_paths: dict[str, str] = {}
    plate_tracks: dict[str, dict[str, Any]] = {}
    plate_results: list[dict[str, Any]] = []
    first_rendered_plate: Path | None = None

    # 1. Reuse any pre-rendered cached 3D plates (skipping e3d/scene.py completely!)
    for sid, rel_plate in (board.get("pre_rendered_plates") or {}).items():
        pp = (work_dir / rel_plate).resolve()
        if not pp.is_file() or work_dir not in pp.parents:
            raise RuntimeError(f"PRE_RENDERED_PLATE_MISSING ({sid}): {rel_plate}")
        plate_paths[str(sid)] = str(pp)
        plate_results.append({
            "scene_id": str(sid),
            "mp4": str(pp),
            "plate_reused": True,
            "render_seconds": 0.0,
            "bytes": pp.stat().st_size,
        })
        print(f"[v5_unified] Reusing pre-rendered 3D plate for {sid} ({pp.stat().st_size} bytes)", flush=True)

    with tempfile.TemporaryDirectory(prefix="v5_unified_3d_") as td:
        tdir = Path(td)
        # 2. Render any uncached 3D shots in-process so egl_select.install_hook applies
        shots_3d = board.get("scene3d_shots") or []
        if shots_3d:
            e3d_dir = work_dir / "e3d"
            if not (e3d_dir / "scene.py").is_file():
                raise RuntimeError("STRICT_RENDERER_ERROR: e3d/scene.py missing inside Colab v5_unified bundle")
            sys.path.insert(0, str(e3d_dir.resolve()))
            import gl  # type: ignore
            import scene as e3d_scene  # type: ignore
            if ff:
                gl.FF = ff
            for idx, shot in enumerate(shots_3d):
                sid = str(shot.get("scene_id") or f"shot_{idx}")
                if sid in plate_paths:
                    continue
                dyn = shot["dynamic"]
                shot_dir = tdir / f"shot_{idx:02d}_{sid}"
                shot_dir.mkdir(parents=True, exist_ok=True)
                spec_path = shot_dir / "scene_spec.json"
                spec_path.write_text(json.dumps(dyn), encoding="utf-8")
                out_mp4 = shot_dir / "plate.mp4"
                track_path = shot_dir / "track.json"
                ts0 = time.monotonic()
                print(f"[v5_unified] Rendering 3D plate {idx+1}/{len(shots_3d)} ({sid}) in-process on NVIDIA EGL...", flush=True)
                e3d_scene.main(str(spec_path), str(out_mp4), str(track_path))
                if not out_mp4.is_file() or out_mp4.stat().st_size == 0:
                    raise RuntimeError(f"E3D_SCENE_FAILED ({sid}): empty plate.mp4")
                plate_paths[sid] = str(out_mp4)
                if track_path.is_file():
                    try:
                        plate_tracks[sid] = json.loads(track_path.read_text(encoding="utf-8"))
                    except Exception:
                        pass
                if first_rendered_plate is None:
                    first_rendered_plate = out_mp4
                plate_results.append({
                    "scene_id": sid,
                    "mp4": str(out_mp4),
                    "plate_reused": False,
                    "render_seconds": round(time.monotonic() - ts0, 3),
                    "bytes": out_mp4.stat().st_size,
                })

        # Persist first newly rendered 3D plate into render_dir so InstaBox can cache & reuse it
        if first_rendered_plate is not None:
            shutil.copy2(first_rendered_plate, render_dir / "plate_3d.mp4")

        v5_out = work_dir / "_v5_out"
        if v5_out.exists():
            shutil.rmtree(v5_out)
        v5_out.mkdir(parents=True, exist_ok=True)

        bundle: dict[str, Any] = {
            "timeline": timeline,
            "output_dir": str(v5_out),
            "plate_paths": plate_paths,
            "plate_tracks": plate_tracks,
            "library_dir": str(work_dir / "library"),
            "use_gpu_compositor": bool(board.get("use_gpu_compositor", True)),
            "require_gpu": bool(board.get("require_gpu", True)),
            "prefer_nvenc": bool(board.get("prefer_nvenc", True)),
            "segment_frames": int(board.get("segment_frames") or timeline.get("segment_frames") or 60),
            "progress_file": str(render_dir / "progress.json"),
            "segment_cache_dir": str(work_dir / "segment_cache"),
        }
        if board.get("start_frame") is not None:
            bundle["start_frame"] = int(board["start_frame"])
        if board.get("end_frame") is not None:
            bundle["end_frame"] = int(board["end_frame"])

        # 3. Run render_frames.run_bundle() in-process so ModernGLCompositor inherits egl_select.install_hook
        import render_frames  # type: ignore
        print("[v5_unified] Running render_frames.run_bundle() in-process...", flush=True)
        render_frames.run_bundle(bundle)

    rendered_mp4 = v5_out / "render.mp4"
    if not rendered_mp4.is_file() or rendered_mp4.stat().st_size == 0:
        raise RuntimeError("V5_UNIFIED_NO_MP4: render_frames.run_bundle produced no render.mp4")

    shutil.copy2(rendered_mp4, render_dir / "master.mp4")
    for fname in ("storyboard.jpg", "frame_hashes.json", "qc_report.json", "segment_manifest.json", "audio_qc.json"):
        src = v5_out / fname
        if src.is_file():
            shutil.copy2(src, render_dir / fname)

    qc = json.loads((render_dir / "qc_report.json").read_text(encoding="utf-8")) if (render_dir / "qc_report.json").is_file() else {}
    tracks = {
        "engine": "v5_unified",
        "elapsed_seconds": round(time.monotonic() - t0, 3),
        "plate_results": plate_results,
        "qc_summary": {
            "actual_renderer": qc.get("actual_renderer"),
            "acceleration_backend": qc.get("acceleration_backend"),
            "video_encoder": qc.get("video_encoder"),
            "gpu_compositor": qc.get("gpu_compositor"),
            "nvenc_probe": qc.get("nvenc_probe"),
            "has_audio": bool((qc.get("audio_qc") or {}).get("has_audio", False)),
            "frame_count": qc.get("frame_count"),
            "frame_count_audit": qc.get("frame_count_audit"),
            "segment_count": qc.get("segment_count"),
            "render_seconds": qc.get("render_seconds"),
            "render_fps": qc.get("render_fps"),
            "png_frames_written": qc.get("png_frames_written"),
            "segment_reuse": qc.get("segment_reuse"),
            "layer_cache_stats": qc.get("layer_cache_stats"),
            "renderer_version": qc.get("renderer_version"),
            "gpu_transfer_stats": qc.get("gpu_transfer_stats"),
            "glyph_atlas_stats": qc.get("glyph_atlas_stats"),
            "anchor_memo": qc.get("anchor_memo"),
            "audio_cache_hit": (qc.get("audio_qc") or {}).get("audio_cache_hit"),
            "pil_raqm": (lambda: __import__("PIL.features", fromlist=["check"]).check("raqm"))(),
            "profile": qc.get("profile"),
        },
    }
    # Pack segment_cache into uncompressed segments_cache.tar so InstaBox can reuse segments on next edit
    seg_cache = work_dir / "segment_cache"
    if seg_cache.is_dir():
        seg_files = sorted(p for p in seg_cache.iterdir() if p.is_file() and p.name.startswith("seg_") and p.suffix in (".mp4", ".json"))
        if seg_files:
            tar_path = render_dir / "segments_cache.tar"
            with tarfile.open(tar_path, "w") as tf:
                for sf in seg_files:
                    tf.add(sf, arcname=sf.name)
            tracks["segments_cache_tar_bytes"] = tar_path.stat().st_size
            tracks["segments_cache_file_count"] = len(seg_files)
    (render_dir / "tracks.json").write_text(json.dumps(tracks, indent=2), encoding="utf-8")
    print(json.dumps({"status": "ok", "engine": "v5_unified", "master_mp4": str(render_dir / "master.mp4"), "tracks": tracks}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
