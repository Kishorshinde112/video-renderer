import json, tarfile
from pathlib import Path
from colab_render.packager import package_v4_job

def test_v5_unified_packs_phase11_fx(tmp_path):
    board = tmp_path / "board.json"
    board.write_text(json.dumps({
        "engine": "v5_unified",
        "size": [1280, 720],
        "fps": 30,
        "shots": [{"seconds": 1.0, "scene": "out"}],
        "timeline": {"schema_version": "5.0.0", "title": "t", "width": 1280, "height": 720, "fps": 30, "scenes": [{"scene_id": "s1", "duration_frames": 30, "renderer": "2d", "layers": []}]},
        "scene3d_shots": [],
        "assets": [],
    }), encoding="utf-8")
    pkg = package_v4_job(
        job_id="test_p11_pack",
        board_path=board,
        v4_dir=Path("/data/video-studio/v4"),
        staging_dir=tmp_path / "staging",
    )
    with tarfile.open(pkg.archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "phase11_fx.py" in names
    assert "phase9_fx.py" in names
    assert "render_frames.py" in names
    assert "gpu_compositor.py" in names
    assert "audio_mix.py" in names


def test_v5_unified_packs_bundled_asset_files_and_blocks_traversal(tmp_path):
    import pytest
    img = tmp_path / "ast_img1.jpg"
    aud = tmp_path / "ast_aud1.mp3"
    img.write_bytes(b"\xff\xd8\xff\xe0fakejpeg")
    aud.write_bytes(b"ID3fakemp3")
    board = tmp_path / "board.json"
    board.write_text(json.dumps({
        "engine": "v5_unified",
        "size": [1080, 1920],
        "fps": 30,
        "shots": [{"seconds": 1.0, "scene": "out"}],
        "timeline": {
            "schema_version": "5.0.0", "title": "t", "width": 1080, "height": 1920, "fps": 30,
            "audio_tracks": [{"track_id": "a1", "kind": "music", "asset_src": "ast_aud1.mp3", "start_frame": 0, "end_frame": 30}],
            "scenes": [{"scene_id": "s1", "duration_frames": 30, "renderer": "2d", "layers": [{"layer_id": "i1", "type": "image", "asset_src": "ast_img1.jpg"}]}],
        },
        "scene3d_shots": [],
        "assets": [],
        "bundled_asset_files": {"ast_img1.jpg": str(img), "ast_aud1.mp3": str(aud)},
    }), encoding="utf-8")
    pkg = package_v4_job(
        job_id="test_p12_assets",
        board_path=board,
        v4_dir=Path("/data/video-studio/v4"),
        staging_dir=tmp_path / "staging",
    )
    with tarfile.open(pkg.archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "library/ast_img1.jpg" in names
    assert "library/ast_aud1.mp3" in names

    bad_board = tmp_path / "bad_board.json"
    bad_board.write_text(json.dumps({
        "engine": "v5_unified", "size": [640, 360], "fps": 30,
        "shots": [{"seconds": 1.0, "scene": "out"}],
        "timeline": {"schema_version": "5.0.0", "title": "t", "width": 640, "height": 360, "fps": 30, "scenes": []},
        "scene3d_shots": [], "assets": [],
        "bundled_asset_files": {"../evil.jpg": str(img)},
    }), encoding="utf-8")
    with pytest.raises(ValueError, match="safe basename"):
        package_v4_job(job_id="test_p12_bad", board_path=bad_board, v4_dir=Path("/data/video-studio/v4"), staging_dir=tmp_path / "staging2")
