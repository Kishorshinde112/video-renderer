"""Tests for read-only Studio V4 packaging and SHA-256 checksum verification."""

from __future__ import annotations

import json
import tarfile
from pathlib import Path

import pytest

from colab_render.packager import compute_sha256, package_v4_job, verify_sha256

V4_DIR = Path("/data/video-studio/v4")
BOARD_PATH = V4_DIR / "board.json"


def test_package_real_v4_board_read_only(tmp_path: Path):
    pkg = package_v4_job(
        job_id="test-job-001",
        board_path=BOARD_PATH,
        v4_dir=V4_DIR,
        staging_dir=tmp_path,
    )
    assert pkg.archive_path.is_file()
    assert pkg.sha256_path.is_file()
    assert pkg.manifest_path.is_file()
    assert pkg.total_frames > 0

    expected_sha = pkg.sha256_path.read_text(encoding="utf-8").strip().split()[0]
    assert expected_sha == pkg.archive_sha256
    verify_sha256(pkg.archive_path, expected_sha)

    with tarfile.open(pkg.archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    for required in (
        "board.json",
        "engine.py",
        "studio.py",
        "models.py",
        "run.py",
        "mix.py",
        "finish.sh",
        "steel.frag",
        "post.frag",
        "type/inter-latin-700-normal.ttf",
        "type/noto-sans-devanagari-devanagari-700-normal.ttf",
    ):
        assert required in names

    board = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
    for shot in board["shots"]:
        assert shot["voice"] in names

    # Checksum mismatch detection
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        verify_sha256(pkg.archive_path, "0" * 64)

    # Confirm compute_sha256 is deterministic
    assert compute_sha256(pkg.archive_path) == pkg.archive_sha256
