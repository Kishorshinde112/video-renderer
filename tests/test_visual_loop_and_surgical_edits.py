"""Closed visual-feedback loop, policy blocks, cancellation, and surgical edit preservation tests."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest

from editor.agent_harness import SenseNovaEditorHarness
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import DirectorBrief, RevisionRequest
from editor.skills import SkillLibrary
from editor.timing import narration_timestamps_to_captions
from editor.models import NarrationTimestamp
from tests.fakes import FakeV5McpClient


class _PrematureThenInspectLLM:
    """Attempts to finish without visual inspection, tries blocked tools, then inspects real PNG."""

    def __init__(self) -> None:
        self.saw_image_attachment = False
        self.step = 0

    async def chat_completion(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], temperature: float = 0.2) -> dict[str, Any]:
        for m in messages:
            if isinstance(m.get("content"), list) and any(p.get("type") == "image_url" for p in m["content"]):
                self.saw_image_attachment = True
        self.step += 1
        if self.step == 1:
            # Create project first
            tl = {"schema_version": "5.0.0", "title": "Gate Test", "width": 1920, "height": 1080, "fps": 30, "scenes": [{"scene_id": "s1", "duration_frames": 90, "renderer": "2d", "layers": [{"layer_id": "t1", "type": "text", "text": "Hi"}]}]}
            return _tc("c1", "create_project_v5", {"timeline": tl})
        if self.step == 2:
            # Try blocked publish tool
            return _tc("c2", "render_business_reel", {})
        if self.step == 3:
            # Try unapproved final render
            return _tc("c3", "render_project_v5", {"project_id": "prj_mock_0001", "mode": "final", "gpu": "T4"})
        if self.step == 4:
            # Try premature finish BEFORE visual inspection!
            return {"choices": [{"message": {"role": "assistant", "content": json.dumps({"summary": "Done without looking!"})}}]}
        if self.step == 5:
            # Forced to inspect real frame
            return _tc("c5", "render_still_v5", {"project_id": "prj_mock_0001", "scene_id": "s1", "frames": [0], "scale": 0.5})
        return {"choices": [{"message": {"role": "assistant", "content": json.dumps({"summary": "Inspected PNG and verified.", "pending_issues": []})}}]}


class _XmlToolCallLLM:
    """Emits raw SenseNova/Qwen3 XML <tool_call> blocks + <think> reasoning."""

    def __init__(self) -> None:
        self.step = 0

    async def chat_completion(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], temperature: float = 0.2) -> dict[str, Any]:
        self.step += 1
        if self.step == 1:
            tl = {"schema_version": "5.0.0", "title": "XML", "width": 1920, "height": 1080, "fps": 30, "scenes": [{"scene_id": "s1", "duration_frames": 60, "renderer": "2d", "layers": []}]}
            return {"choices": [{"message": {"role": "assistant", "content": f"<think>creating project</think><tool_call><function=create_project_v5><parameter=timeline>{json.dumps(tl)}</parameter></function></tool_call>"}}]}
        if self.step == 2:
            return {"choices": [{"message": {"role": "assistant", "content": "<tool_call><function=render_still_v5><parameter=project_id>prj_mock_0001</parameter><parameter=scene_id>s1</parameter><parameter=frames>[0]</parameter></function></tool_call>"}}]}
        return {"choices": [{"message": {"role": "assistant", "content": json.dumps({"summary": "XML loop OK", "pending_issues": []})}}]}


def _tc(cid: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
    return {"choices": [{"message": {"role": "assistant", "content": "", "tool_calls": [{"id": cid, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}}]}


@pytest.mark.asyncio
async def test_visual_gate_policy_blocks_and_image_feedback(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    v5 = FakeV5McpClient(backend_available=True)
    llm = _PrematureThenInspectLLM()
    harness = SenseNovaEditorHarness(cfg, store, v5, SkillLibrary(cfg.skills_dir), llm=llm)

    job, _ = store.create_job(DirectorBrief(title="Gate", objective="Test gates", target_duration_s=3.0))
    res = await harness.run_job(job.job_id)

    assert res.status == "ready_for_review"
    assert res.metrics["premature_finishes_blocked"] == 1
    assert llm.saw_image_attachment is True
    # Blocked tools must NEVER reach V5 client
    called_names = [c[0] for c in v5.calls]
    assert "render_business_reel" not in called_names
    assert "render_project_v5" not in called_names
    store.close()


@pytest.mark.asyncio
async def test_qwen3_xml_tool_calls_and_cancellation(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    v5 = FakeV5McpClient(backend_available=True)
    harness = SenseNovaEditorHarness(cfg, store, v5, SkillLibrary(cfg.skills_dir), llm=_XmlToolCallLLM())

    job, _ = store.create_job(DirectorBrief(title="XML", objective="XML tool calls", target_duration_s=2.0))
    res = await harness.run_job(job.job_id)
    assert res.status == "ready_for_review"
    assert len(res.visual_inspections) >= 1

    # Cooperative cancellation
    j2, _ = store.create_job(DirectorBrief(title="CancelMe", objective="Stop", target_duration_s=2.0))
    store.request_cancel(j2.job_id)
    c_res = await harness.run_job(j2.job_id)
    assert c_res.status == "cancelled"
    store.close()


def test_deterministic_caption_frame_mapping() -> None:
    scenes = [{"scene_id": "s1", "duration_frames": 150}, {"scene_id": "s2", "duration_frames": 150}]
    ts = [
        NarrationTimestamp(start_s=1.0, end_s=4.0, text="Inspect cross-joint seals"),
        NarrationTimestamp(start_s=6.0, end_s=9.0, text="Target <10% OHA"),
    ]
    caps = narration_timestamps_to_captions(ts, scenes, fps=30)
    assert caps["s1"][0]["start_frame"] == 30
    assert caps["s1"][0]["end_frame"] == 120
    assert caps["s2"][0]["start_frame"] == 30
    assert caps["s2"][0]["end_frame"] == 120
    assert caps["s2"][0]["text"] == "Target <10% OHA"


@pytest.mark.asyncio
async def test_surgical_revision_preserves_unaffected_scene(tmp_path: Path) -> None:
    from benchmarks.benchmark_suite import _SurgicalMockLLM

    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    v5 = FakeV5McpClient(backend_available=True)
    v5.seed_project(
        "prj_surg",
        {
            "schema_version": "5.0.0",
            "title": "Surgical",
            "width": 1920,
            "height": 1080,
            "fps": 30,
            "scenes": [
                {"scene_id": "s1", "duration_frames": 150, "renderer": "2d", "layers": [{"layer_id": "t1", "type": "text", "text": "Old"}]},
                {"scene_id": "s2", "duration_frames": 150, "renderer": "2d", "layers": [{"layer_id": "t2", "type": "text", "text": "Untouched"}]},
            ],
        },
    )
    brief = DirectorBrief(title="Surg", objective="Edit s1 only", target_duration_s=10.0, existing_project_id="prj_surg", target_scene_ids=["s1"])
    job, _ = store.create_job(brief)
    harness = SenseNovaEditorHarness(cfg, store, v5, SkillLibrary(cfg.skills_dir), llm=_SurgicalMockLLM("prj_surg", "s1", "New Exact Text"))
    rev = RevisionRequest(job_id=job.job_id, feedback="Fix s1 text", affected_ranges=[{"scene_id": "s1", "layer_id": "t1", "change": "text"}])
    res = await harness.run_job(job.job_id, revision_request=rev)

    assert res.status == "ready_for_review"
    assert res.unaffected_scenes_preserved is True
    assert v5.projects["prj_surg"]["spec"]["scenes"][0]["layers"][0]["text"] == "New Exact Text"
    assert v5.projects["prj_surg"]["spec"]["scenes"][1]["layers"][0]["text"] == "Untouched"
    store.close()


@pytest.mark.asyncio
async def test_string_pending_issues_normalized_to_dicts(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    v5 = FakeV5McpClient(backend_available=True)

    class _StrIssuesLLM:
        def __init__(self) -> None:
            self.step = 0

        async def chat_completion(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], temperature: float = 0.2) -> dict[str, Any]:
            self.step += 1
            if self.step == 1:
                tl = {"schema_version": "5.0.0", "title": "Norm", "width": 1920, "height": 1080, "fps": 30, "scenes": [{"scene_id": "s1", "duration_frames": 60, "renderer": "2d", "layers": []}]}
                return _tc("n1", "create_project_v5", {"timeline": tl})
            if self.step == 2:
                return _tc("n2", "render_still_v5", {"project_id": "prj_mock_0001", "scene_id": "s1", "frames": [0]})
            return {"choices": [{"message": {"role": "assistant", "content": json.dumps({"summary": "Done", "pending_issues": ["Mock placeholder only", "Final render skipped"]})}}]}

    harness = SenseNovaEditorHarness(cfg, store, v5, SkillLibrary(cfg.skills_dir), llm=_StrIssuesLLM())
    job, _ = store.create_job(DirectorBrief(title="Norm", objective="Normalize pending_issues", target_duration_s=2.0))
    res = await harness.run_job(job.job_id)
    assert res.status == "ready_for_review"
    assert len(res.pending_issues) == 2
    assert all(isinstance(x, dict) and x.get("code") == "MODEL_NOTE" for x in res.pending_issues)
    store.close()
