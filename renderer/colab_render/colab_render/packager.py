"""Read-only packager and SHA-256 checksum verifier for Studio V4."""

from __future__ import annotations

import hashlib
import io
import json
import tarfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

V4_CORE_SCRIPTS = (
    "engine.py",
    "studio.py",
    "models.py",
    "hatch.py",
    "pump.py",
    "run.py",
    "mix.py",
    "finish.sh",
    "speech.py",
)

V4_SHADERS = ("steel.frag", "post.frag")


@dataclass(frozen=True)
class PackagedJob:
    job_id: str
    archive_path: Path
    sha256_path: Path
    manifest_path: Path
    archive_sha256: str
    archive_bytes: int
    total_frames: int
    board_summary: dict[str, Any]


def compute_sha256(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def compute_md5(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.md5()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path: Path, expected_sha256: str) -> None:
    actual = compute_sha256(path)
    expected = expected_sha256.strip().split()[0].lower()
    if actual.lower() != expected:
        raise ValueError(
            f"SHA-256 mismatch for {path.name}: expected {expected}, got {actual}"
        )


def _safe_rel_path(allowed_roots: list[Path], raw_ref: str) -> tuple[Path, Path]:
    candidate = Path(raw_ref)
    for root in allowed_roots:
        root_res = root.resolve()
        resolved = candidate.resolve() if candidate.is_absolute() else (root_res / candidate).resolve()
        if root_res in resolved.parents or resolved == root_res:
            if resolved.is_file():
                return root_res, resolved
        elif candidate.is_absolute():
            continue
    # Check explicitly for path traversal attempts even if file doesn't exist
    for root in allowed_roots:
        root_res = root.resolve()
        resolved = candidate.resolve() if candidate.is_absolute() else (root_res / candidate).resolve()
        if root_res not in resolved.parents and resolved != root_res:
            raise ValueError(f"Asset reference escapes allowed directories: {raw_ref}")
    raise FileNotFoundError(f"Referenced V4 asset not found: {raw_ref}")


def validate_board(board_data: dict[str, Any]) -> dict[str, Any]:
    size = board_data.get("size")
    fps = board_data.get("fps")
    shots = board_data.get("shots")
    if (
        not isinstance(size, list)
        or len(size) != 2
        or any(not isinstance(x, int) or x <= 0 or x % 2 != 0 for x in size)
    ):
        raise ValueError(f"Invalid board size (expected two positive even ints): {size}")
    if not isinstance(fps, (int, float)) or fps <= 0:
        raise ValueError(f"Invalid board fps: {fps}")
    if not isinstance(shots, list) or not shots:
        raise ValueError("Board must contain a non-empty 'shots' list")

    total_frames = 0
    total_seconds = 0.0
    for idx, shot in enumerate(shots):
        if not isinstance(shot, dict):
            raise ValueError(f"Shot {idx} must be an object")
        sec = shot.get("seconds")
        if not isinstance(sec, (int, float)) or sec <= 0:
            raise ValueError(f"Shot {idx} has invalid seconds: {sec}")
        frames = round(float(fps) * float(sec))
        if frames <= 0:
            raise ValueError(f"Shot {idx} produces 0 frames")
        total_frames += frames
        total_seconds += float(sec)

    return {
        "size": size,
        "fps": fps,
        "shot_count": len(shots),
        "total_frames": total_frames,
        "total_seconds": round(total_seconds, 3),
    }


def package_v4_job(
    job_id: str,
    board_path: Path,
    v4_dir: Path,
    staging_dir: Path,
) -> PackagedJob:
    """Read-only package of V4 code, fonts, shaders, board.json, and referenced assets."""
    board_resolved = board_path.resolve()
    v4_resolved = v4_dir.resolve()
    if not board_resolved.is_file():
        raise FileNotFoundError(f"Board file not found: {board_resolved}")

    board_data = json.loads(board_resolved.read_text(encoding="utf-8"))
    summary = validate_board(board_data)

    board_for_colab = dict(board_data)
    board_for_colab["output"] = "render"

    allowed_roots = [board_resolved.parent, v4_resolved]

    files_to_pack: dict[str, Path] = {}
    for fname in (*V4_CORE_SCRIPTS, *V4_SHADERS):
        src = v4_resolved / fname
        if not src.is_file():
            raise FileNotFoundError(f"Required V4 engine file missing: {src}")
        files_to_pack[fname] = src

    type_dir = v4_resolved / "type"
    if not type_dir.is_dir():
        raise FileNotFoundError(f"Required V4 fonts directory missing: {type_dir}")
    for font_file in sorted(type_dir.glob("*.ttf")):
        files_to_pack[f"type/{font_file.name}"] = font_file

    for shot in board_for_colab["shots"]:
        voice = shot.get("voice")
        if voice:
            root_used, voice_src = _safe_rel_path(allowed_roots, str(voice))
            rel = voice_src.relative_to(root_used).as_posix()
            files_to_pack[rel] = voice_src
            shot["voice"] = rel

        scene = str(shot.get("scene", ""))
        if scene and scene not in {"ship", "deck", "out", "seal", "pivot", "lift", "wheel", "open", "pump"}:
            root_used, mesh_src = _safe_rel_path(allowed_roots, scene)
            rel = mesh_src.relative_to(root_used).as_posix()
            files_to_pack[rel] = mesh_src
            shot["scene"] = rel
            if mesh_src.suffix.lower() == ".gltf":
                try:
                    gltf = json.loads(mesh_src.read_text(encoding="utf-8"))
                    for buf in gltf.get("buffers", []):
                        uri = buf.get("uri")
                        if uri and not uri.startswith("data:"):
                            _, dep = _safe_rel_path([mesh_src.parent], uri)
                            files_to_pack[dep.relative_to(root_used).as_posix()] = dep
                    for img in gltf.get("images", []):
                        uri = img.get("uri")
                        if uri and not uri.startswith("data:"):
                            _, dep = _safe_rel_path([mesh_src.parent], uri)
                            files_to_pack[dep.relative_to(root_used).as_posix()] = dep
                except Exception:
                    pass

    if board_for_colab.get("engine") == "scene3d":
        engine = Path("/data/spikes/studio/engine3d")
        for part in ("scene.py","gl.py","geom.py","actors.py","kits.py","env/studio.hdr"):
            files_to_pack["e3d/"+part] = engine / part
        files_to_pack["run.py"] = Path(__file__).with_name("scene_batch.py")
        for shot in board_for_colab["shots"]:
            scene_data = shot["dynamic"]
            if scene_data["fps"] != 25 or scene_data["duration"] != shot["seconds"]:
                raise ValueError("Invalid scene3d timing")
            for obj in scene_data.get("objects", []):
                tex = obj.get("texture")
                if tex:
                    if not tex.startswith("textures/") or Path(tex).as_posix()!=tex or ".." in tex:
                        raise ValueError("Invalid texture")
                    _, src = _safe_rel_path([board_resolved.parent],tex)
                    files_to_pack[tex] = src

    if board_for_colab.get("engine") == "v5_unified":
        v5_dir = Path("/data/spikes/studio-v5-staging/renderer_v5")
        for fname in ("v5_colab_runner.py", "render_frames.py", "gpu_compositor.py", "audio_mix.py", "glyph_atlas.py", "phase9_fx.py", "phase11_fx.py"):
            src = v5_dir / fname
            if not src.is_file():
                raise FileNotFoundError(f"Required V5 renderer file missing: {src}")
            files_to_pack["run.py" if fname == "v5_colab_runner.py" else fname] = src
        if board_for_colab.get("scene3d_shots"):
            engine_v5 = v5_dir / "engine3d_v5"
            engine = engine_v5 if (engine_v5 / "scene.py").is_file() else Path("/data/spikes/studio/engine3d")
            for part in ("scene.py", "gl.py", "geom.py", "actors.py", "kits.py", "env/studio.hdr"):
                esrc = engine / part
                if esrc.is_file():
                    files_to_pack["e3d/" + part] = esrc
        v5_fonts = Path("/data/video-studio/fonts")
        if v5_fonts.is_dir():
            for ff in sorted(v5_fonts.glob("*.ttf")):
                low = ff.name.lower()
                if (
                    low.startswith("inter-latin-")
                    or low.startswith("noto-sans-devanagari-devanagari-")
                    or low.startswith("gelasio")
                    or low.startswith("noto-serif")
                    or low.startswith("dejavuserif")
                ):
                    files_to_pack["fonts/" + ff.name] = ff
        for sys_serif in (
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"),
        ):
            if sys_serif.is_file() and ("fonts/" + sys_serif.name) not in files_to_pack:
                files_to_pack["fonts/" + sys_serif.name] = sys_serif
        lib_dir = Path("/data/spikes/studio/library")
        for aref in board_for_colab.get("assets") or []:
            safe_name = Path(str(aref)).name
            if safe_name and ".." not in str(aref):
                asrc = lib_dir / safe_name
                if asrc.is_file():
                    files_to_pack["library/" + safe_name] = asrc
        # Phase 10: Pack host-side pre-synthesized portable TTS / audio assets
        raw_audio_bundle = board_for_colab.get("bundled_audio_files") or {}
        if isinstance(raw_audio_bundle, dict) and raw_audio_bundle:
            for arc_name, src_ref in raw_audio_bundle.items():
                safe_name = Path(str(arc_name)).name
                if not safe_name or ".." in str(arc_name):
                    continue
                sp = Path(str(src_ref))
                if not sp.is_absolute():
                    sp = (board_resolved.parent / sp).resolve()
                if not sp.is_file():
                    raise FileNotFoundError(f"Bundled portable audio file not found: {arc_name} -> {src_ref}")
                files_to_pack["library/" + safe_name] = sp
            board_for_colab["bundled_audio_files"] = {Path(str(k)).name: "library/" + Path(str(k)).name for k in raw_audio_bundle.keys()}
        # Phase 12: Pack owner-private registered V5 asset files (images, audio, LUTs, 3D models)
        raw_asset_bundle = board_for_colab.get("bundled_asset_files") or {}
        if isinstance(raw_asset_bundle, dict) and raw_asset_bundle:
            total_asset_bytes = 0
            max_single_bytes = 50 * 1024 * 1024
            max_total_bytes = 250 * 1024 * 1024
            packed_assets = {}
            for arc_name, src_ref in raw_asset_bundle.items():
                raw_k = str(arc_name)
                safe_name = Path(raw_k).name
                if not safe_name or safe_name != raw_k or ".." in raw_k or "/" in raw_k or "\\" in raw_k:
                    raise ValueError(f"Invalid bundled_asset_files key (must be safe basename): {raw_k}")
                sp = Path(str(src_ref))
                if not sp.is_absolute():
                    sp = (board_resolved.parent / sp).resolve()
                if not sp.is_file():
                    raise FileNotFoundError(f"Bundled V5 asset file not found: {safe_name} -> {src_ref}")
                sz = sp.stat().st_size
                if sz > max_single_bytes:
                    raise ValueError(f"Bundled asset exceeds 50 MB limit: {safe_name} ({sz} bytes)")
                total_asset_bytes += sz
                if total_asset_bytes > max_total_bytes:
                    raise ValueError(f"Total bundled assets exceed 250 MB limit ({total_asset_bytes} bytes)")
                files_to_pack["library/" + safe_name] = sp
                packed_assets[safe_name] = "library/" + safe_name
            board_for_colab["bundled_asset_files"] = packed_assets
        raw_plates = board_for_colab.get("pre_rendered_plates") or {}
        if isinstance(raw_plates, dict) and raw_plates:
            packed_plates = {}
            for sid, p_ref in raw_plates.items():
                p_cand = Path(str(p_ref))
                if not p_cand.is_absolute():
                    p_cand = (board_resolved.parent / p_cand).resolve()
                if not p_cand.is_file():
                    raise FileNotFoundError(f"Pre-rendered plate not found for {sid}: {p_ref}")
                arc = f"plates/{sid}.mp4"
                files_to_pack[arc] = p_cand
                packed_plates[sid] = arc
            board_for_colab["pre_rendered_plates"] = packed_plates
        raw_segs = board_for_colab.get("pre_rendered_segments_files") or {}
        if isinstance(raw_segs, dict) and raw_segs:
            for skey, s_mp4 in raw_segs.items():
                sp = Path(str(s_mp4))
                if not sp.is_absolute():
                    sp = (board_resolved.parent / sp).resolve()
                sj = sp.with_suffix(".json")
                if sp.is_file() and sj.is_file():
                    files_to_pack[f"segment_cache/{skey}.mp4"] = sp
                    files_to_pack[f"segment_cache/{skey}.json"] = sj

    job_staging = staging_dir / job_id
    job_staging.mkdir(parents=True, exist_ok=True)
    archive_path = job_staging / "inputs.tar.gz"
    sha_path = job_staging / "inputs.sha256"
    manifest_path = job_staging / "job_manifest.json"

    board_bytes = json.dumps(board_for_colab, indent=2).encode("utf-8")
    file_hashes: dict[str, str] = {}

    with tarfile.open(archive_path, "w:gz", compresslevel=6) as tf:
        board_info = tarfile.TarInfo(name="board.json")
        board_info.size = len(board_bytes)
        board_info.mode = 0o644
        board_info.mtime = 0
        tf.addfile(board_info, io.BytesIO(board_bytes))
        file_hashes["board.json"] = hashlib.sha256(board_bytes).hexdigest()

        for arcname in sorted(files_to_pack):
            src_path = files_to_pack[arcname]
            ti = tf.gettarinfo(str(src_path), arcname=arcname)
            ti.uid = 0
            ti.gid = 0
            ti.uname = ""
            ti.gname = ""
            ti.mtime = 0
            with src_path.open("rb") as f:
                tf.addfile(ti, f)
            file_hashes[arcname] = compute_sha256(src_path)

    archive_sha = compute_sha256(archive_path)
    sha_path.write_text(f"{archive_sha}  inputs.tar.gz\n", encoding="utf-8")
    manifest = {
        "job_id": job_id,
        "board_source": str(board_resolved),
        "board_summary": summary,
        "archive_sha256": archive_sha,
        "archive_bytes": archive_path.stat().st_size,
        "file_count": len(file_hashes),
        "file_sha256": file_hashes,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    return PackagedJob(
        job_id=job_id,
        archive_path=archive_path,
        sha256_path=sha_path,
        manifest_path=manifest_path,
        archive_sha256=archive_sha,
        archive_bytes=archive_path.stat().st_size,
        total_frames=int(summary["total_frames"]),
        board_summary=summary,
    )
