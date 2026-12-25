"""End-to-end mock benchmark suite test."""

from __future__ import annotations

from pathlib import Path

import pytest

from benchmarks.benchmark_suite import run_mock_benchmarks


@pytest.mark.asyncio
async def test_mock_benchmarks_all_pass(tmp_path: Path) -> None:
    out_file = tmp_path / "benchmark_report.json"
    rep = await run_mock_benchmarks(output_path=out_file)
    assert rep["gpu_credits_spent"] == 0.0
    assert len(rep["benchmarks"]) == 3
    for bm in rep["benchmarks"]:
        assert bm["sensenova_mock"]["status"] == "ready_for_review"
        assert bm["sensenova_mock"]["visual_inspections_count"] >= 1
        assert bm["sensenova_mock"]["tool_errors"] == 0
        if bm["mode"] == "revision":
            assert bm["sensenova_mock"]["unaffected_scenes_preserved"] is True
    assert out_file.is_file()
