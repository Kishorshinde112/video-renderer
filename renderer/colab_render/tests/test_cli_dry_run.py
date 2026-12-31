"""End-to-end CLI --dry-run test invoking render-colab.sh with zero live API calls."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path


def test_cli_dry_run_command():
    cmd = [
        "/data/video-studio/colab_render/render-colab.sh",
        "--board",
        "/data/video-studio/v4/board.json",
        "--gpu",
        "T4",
        "--dry-run",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(proc.stdout)
    try:
        assert data["dry_run"] is True
        assert data["live_api_calls"] == 0
        assert data["runtimes_created"] == 0
        assert data["compute_units_consumed"] == 0
        assert data["runtime_spec"] == {
            "variant": "VARIANT_GPU",
            "accelerator": "T4",
            "shape": "SHAPE_STANDARD",
        }
        assert Path(data["staging"]["archive_path"]).is_file()
        assert data["board_summary"]["shot_count"] == 8
        assert data["board_summary"]["total_frames"] > 0
    finally:
        # Clean up test dry-run staging artifact
        staging_dir = Path(data["staging"]["archive_path"]).parent
        shutil.rmtree(staging_dir, ignore_errors=True)
