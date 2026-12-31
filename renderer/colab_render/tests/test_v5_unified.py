"""Unit tests for v5_unified Colab engine packaging & remote worker integration."""
from __future__ import annotations

import json
import tarfile
from pathlib import Path

from colab_render.packager import package_v4_job
from colab_render.remote_worker import build_remote_worker_script


def test_package_v5_unified_includes_renderer_fonts_and_e3d(tmp_path: Path) -> None:
    board = {
        "engine": "v5_unified",
        "size": [1280, 720],
        "fps": 30,
        "shots": [{"seconds": 1.0, "scene": "out"}],
        "timeline": {
            "schema_version": "5.0.0",
            "title": "v5_pkg_test",
            "fps": 30,
            "width": 1280,
            "height": 720,
            "scenes": [{"scene_id": "s1", "duration_frames": 30, "renderer": "2d", "layers": []}],
        },
        "scene3d_shots": [
            {
                "scene_id": "s3d",
                "seconds": 1.0,
                "dynamic": {"width": 1280, "height": 720, "fps": 25, "duration": 1.0, "objects": []},
            }
        ],
    }
    board_path = tmp_path / "board.json"
    board_path.write_text(json.dumps(board), encoding="utf-8")

    pkg = package_v4_job(
        job_id="v5-unit-001",
        board_path=board_path,
        v4_dir=Path("/data/video-studio/v4"),
        staging_dir=tmp_path / "staging",
    )
    assert pkg.archive_path.is_file()
    with tarfile.open(pkg.archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "board.json" in names
    assert "run.py" in names
    assert "render_frames.py" in names
    assert "gpu_compositor.py" in names
    assert "audio_mix.py" in names
    assert "glyph_atlas.py" in names
    assert "phase9_fx.py" in names
    assert "e3d/scene.py" in names
    assert any(n.startswith("fonts/inter-latin-") for n in names)


def test_remote_worker_contains_v5_unified_branch_without_breaking_v4() -> None:
    script = build_remote_worker_script(
        job_id="v5-worker-001",
        transfer_mode="jupyter",
        expected_frames=30,
        max_job_seconds=120,
    )
    compile(script, "<remote_worker_v5>", "exec")
    assert 'v5_unified = board_engine == "v5_unified"' in script
    assert 'elif v5_unified:' in script
    assert 'probe[k_name]' in script
    assert 'mix.py' in script and 'finish.sh' in script
