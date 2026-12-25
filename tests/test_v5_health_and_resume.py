"""Verify actual V5 backend health (not cached gateway), suspend pause, and safe resume."""

from __future__ import annotations

import os
from pathlib import Path

import httpx
import pytest

from editor.agent_harness import SenseNovaEditorHarness
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import DirectorBrief
from editor.skills import SkillLibrary
from editor.v5_mcp_client import V5McpClient
from tests.fakes import FakeV5McpClient


@pytest.mark.asyncio
async def test_gateway_200_with_backend_530_reports_unavailable(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    client = V5McpClient(cfg)

    async def fake_get(self, url, *args, **kwargs):
        if "studio-mcp.kishorlab.dev/health" in str(url):
            return httpx.Response(200, json={"ok": True, "cached_tool_count": 63})
        return httpx.Response(530, text="error code: 1033")

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    health = await client.check_backend_health()
    assert health["gateway"]["ok"] is True
    assert health["gateway"]["cached_tool_count"] == 63
    assert health["v5_backend"]["available"] is False
    assert health["v5_backend"]["status"] == "suspended_or_unreachable"
    assert health["available"] is False
    assert health["retry_after_seconds"] == 15


@pytest.mark.asyncio
async def test_job_pauses_on_suspended_backend_and_resumes_safely(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    skills = SkillLibrary(cfg.skills_dir)
    v5 = FakeV5McpClient(backend_available=False, backend_status_code=530)
    harness = SenseNovaEditorHarness(cfg, store, v5, skills)

    brief = DirectorBrief(
        title="Suspend Resume Check",
        objective="Pause cleanly when V5 is 530 and resume once back up.",
        target_duration_s=5.0,
        storyboard=[{"shot_id": "s1", "duration_s": 5.0, "visual_notes": "Deck"}],
    )
    job, _ = store.create_job(brief)

    paused = await harness.run_job(job.job_id)
    assert paused.status == "paused_backend_unavailable"
    assert paused.retry_after_seconds == 15
    assert paused.error["code"] == "STUDIO_SUSPENDED_OR_UNREACHABLE"
    assert len(v5.calls) == 0  # did not hammer suspended backend

    # Bring backend back online -> resume completes cleanly
    v5.backend_available = True
    resumed = await harness.run_job(job.job_id)
    assert resumed.status == "ready_for_review"
    assert resumed.project_id is not None
    assert resumed.preview_job_id is not None
    assert resumed.retry_after_seconds is None
    assert len(resumed.visual_inspections) >= 1
    store.close()
