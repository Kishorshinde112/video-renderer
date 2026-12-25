"""Benchmarks anchored on real KishorLab Video Studio V5 projects (Phase 1 mock/read-only)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

# Allow running directly as a script
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from editor.agent_harness import DefaultMockLLM, SenseNovaEditorHarness
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import DirectorBrief, RevisionRequest
from editor.skills import SkillLibrary
from tests.fakes import FakeV5McpClient


def build_benchmark_briefs() -> list[dict[str, Any]]:
    """Return the 3 benchmark task specs grounded in real V5 projects (read-only fixtures)."""
    showcase_a_path = Path("/home/kishor/.gemini/antigravity/scratch/studio-v5-phase9/showcase_a_timeline.json")
    saas_scenes = [
        {"scene_id": "sa_s1_tilt_hero", "duration_frames": 180, "renderer": "2d", "layers": [{"layer_id": "hero_txt", "type": "text", "text": "Stop Copying Cold Leads", "color": "#F8FAFC"}]},
        {"scene_id": "sa_s2_personalized", "duration_frames": 180, "renderer": "2d", "layers": [{"layer_id": "cta_txt", "type": "text", "text": "Start Free Trial", "color": "#5EF0D2"}]},
    ]
    if showcase_a_path.is_file():
        raw = json.loads(showcase_a_path.read_text(encoding="utf-8"))
        tl = raw.get("timeline", raw)
        if tl.get("scenes"):
            saas_scenes = tl["scenes"]

    return [
        {
            "benchmark_id": "bm1_15s_maritime_explainer",
            "mode": "create",
            "claude_baseline": {
                "workflow": "Claude-only direct MCP",
                "tool_errors": 1,
                "unnecessary_rerenders": 1,
                "latency_s": 148.9,
                "visual_inspections": 1,
                "notes": "Baseline reflects Round 1/2 V5 explainer run (15s scaled from 30s prj_da9a46a58cea7995).",
            },
            "brief": {
                "title": "BM1: 15s Hatch Cover Ultrasonic Explainer",
                "objective": "Create a crisp 15-second maritime deck officer explainer with exact labels and synced captions.",
                "target_duration_s": 15.0,
                "width": 1920,
                "height": 1080,
                "fps": 30,
                "aspect_preset": "16:9",
                "skill_profile": "maritime_documentary",
                "director_client": "benchmark-runner",
                "storyboard": [
                    {"shot_id": "walk_check", "scene_id": "s1_walk", "duration_s": 7.5, "renderer": "2d", "visual_notes": "Deck visual walk-check photo with teal accent lower-third", "exact_copy": ["Step 1: Visual Walk-Check"]},
                    {"shot_id": "ultrasonic", "scene_id": "s2_ut", "duration_s": 7.5, "renderer": "2d", "visual_notes": "Ultrasonic tightness receiver test at cross-joint", "exact_copy": ["Target Reading: <10% OHA"]},
                ],
                "source_assets": [
                    {"filename": "HC_VO05-01_01_co-visual-walk-check.jpg", "kind": "image", "exact_labels": ["Step 1: Visual Walk-Check"]},
                    {"filename": "HC_VO05-01_02_co-ultrasonic-proof.jpg", "kind": "image", "exact_labels": ["<10% OHA"]},
                ],
                "narration_timestamps": [
                    {"start_s": 0.5, "end_s": 6.8, "text": "Begin with a visual walk-check along every hatch packing rubber.", "scene_id": "s1_walk"},
                    {"start_s": 8.0, "end_s": 14.2, "text": "Verify ultrasonic readings remain below 10% OHA.", "scene_id": "s2_ut"},
                ],
            },
        },
        {
            "benchmark_id": "bm2_text_timing_correction",
            "mode": "revision",
            "seed_project_id": "prj_da9a46a58cea7995_bm",
            "seed_spec": {
                "schema_version": "5.0.0",
                "title": "Hatch Cover Timing Fix Benchmark",
                "width": 1920,
                "height": 1080,
                "fps": 30,
                "scenes": [
                    {"scene_id": "s1_walk", "duration_frames": 300, "renderer": "2d", "layers": [{"layer_id": "headline_1", "type": "text", "text": "Old Headline", "start_frame": 0, "end_frame": 300, "color": "#F8FAFC"}]},
                    {"scene_id": "s2_ut", "duration_frames": 300, "renderer": "2d", "layers": [{"layer_id": "headline_2", "type": "text", "text": "Keep Untouched", "start_frame": 0, "end_frame": 300, "color": "#5EF0D2"}]},
                ],
            },
            "claude_baseline": {
                "workflow": "Claude-only direct MCP",
                "tool_errors": 0,
                "unnecessary_rerenders": 0,
                "latency_s": 69.2,
                "visual_inspections": 1,
                "notes": "Baseline reflects Round 2 isolated scene edit (replace_scene_v5 + T4 preview).",
            },
            "brief": {
                "title": "BM2: Text-Timing Correction (Preserve Shot 2)",
                "objective": "Fix headline_1 text and start_frame timing in s1_walk without altering s2_ut.",
                "target_duration_s": 20.0,
                "existing_project_id": "prj_da9a46a58cea7995_bm",
                "target_scene_ids": ["s1_walk"],
                "skill_profile": "maritime_documentary",
                "director_client": "benchmark-runner",
            },
            "revision": {
                "feedback": "Update headline_1 text to 'Verify Packing Rubbers First' and start at frame 15.",
                "affected_ranges": [{"scene_id": "s1_walk", "layer_id": "headline_1", "start_s": 0.5, "end_s": 10.0, "change": "Replace text and delay entry to frame 15"}],
                "preserve_unaffected_shots": True,
            },
        },
        {
            "benchmark_id": "bm3_saas_motion_revision",
            "mode": "revision",
            "seed_project_id": "prj_showcase_a_bm",
            "seed_spec": {
                "schema_version": "5.0.0",
                "title": "SaaS Motion Design Revision Benchmark",
                "width": 1080,
                "height": 1920,
                "fps": 30,
                "scenes": saas_scenes,
            },
            "claude_baseline": {
                "workflow": "Claude-only direct MCP",
                "tool_errors": 1,
                "unnecessary_rerenders": 1,
                "latency_s": 90.2,
                "visual_inspections": 1,
                "notes": "Anchored on local showcase_a_timeline.json (original file untouched).",
            },
            "brief": {
                "title": "BM3: SaaS Motion-Design Revision (Preserve Unaffected Scene)",
                "objective": "Tighten CTA readability in sa_s2_personalized without altering sa_s1_tilt_hero.",
                "target_duration_s": 12.0,
                "width": 1080,
                "height": 1920,
                "aspect_preset": "9:16",
                "existing_project_id": "prj_showcase_a_bm",
                "target_scene_ids": ["sa_s2_personalized"],
                "skill_profile": "saas_motion_graphics",
                "director_client": "benchmark-runner",
            },
            "revision": {
                "feedback": "Improve CTA readability in sa_s2_personalized and verify safe margins.",
                "affected_ranges": [{"scene_id": "sa_s2_personalized", "layer_id": "layer_0", "change": "Polish CTA contrast/spacing"}],
                "preserve_unaffected_shots": True,
            },
        },
    ]


class _SurgicalMockLLM:
    """Mock SenseNova LLM performing surgical propose_scene_edit + apply_scene_edit + visual inspect."""

    def __init__(self, project_id: str, scene_id: str, new_text: str):
        self.project_id = project_id
        self.scene_id = scene_id
        self.new_text = new_text

    async def chat_completion(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], temperature: float = 0.2) -> dict[str, Any]:
        step = len([m for m in messages if m.get("role") == "tool"])
        if step == 0:
            return _tc("p1", "propose_scene_edit", {
                "project_id": self.project_id,
                "scene_id": self.scene_id,
                "patch": [{"op": "replace", "path": "/layers/0/text", "value": self.new_text}],
            })
        if step == 1:
            last = json.loads(messages[-1]["content"])
            return _tc("p2", "apply_scene_edit", {
                "project_id": self.project_id,
                "proposal_token": last["proposal_token"],
            })
        if step == 2:
            return _tc("p3", "render_still_v5", {"project_id": self.project_id, "scene_id": self.scene_id, "frames": [15], "scale": 0.5})
        if step == 3:
            return _tc("p4", "render_project_v5", {"project_id": self.project_id, "scene_ids": [self.scene_id], "mode": "preview", "gpu": "T4"})
        if step == 4:
            last = json.loads(messages[-1]["content"])
            return _tc("p5", "inspect_frame", {"job_id": last["job_id"], "frame": 15})
        return {
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": json.dumps({
                        "summary": f"Surgical edit applied strictly to {self.scene_id}; unaffected scenes preserved.",
                        "visual_inspections": [{"pass_number": 1, "timestamp_s": 0.5, "frame": 15, "scene_id": self.scene_id, "severity": "ok", "issue": "Verified updated frame."}],
                        "pending_issues": [],
                    }),
                }
            }]
        }


def _tc(cid: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
    return {"choices": [{"message": {"role": "assistant", "content": "", "tool_calls": [{"id": cid, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}}]}


async def run_mock_benchmarks(output_path: Path | None = None) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        settings = EditorSettings.from_env()
        skills = SkillLibrary(ROOT / "skills")
        store = JobStore(tmp_dir / "bench.db")
        try:
            for item in build_benchmark_briefs():
                v5 = FakeV5McpClient(backend_available=True)
                brief = DirectorBrief.model_validate(item["brief"])
                summary, _ = store.create_job(brief)

                if item["mode"] == "revision":
                    v5.seed_project(item["seed_project_id"], item["seed_spec"])
                    target_sid = item["revision"]["affected_ranges"][0]["scene_id"]
                    new_txt = "Verify Packing Rubbers First" if "bm2" in item["benchmark_id"] else "Start Free Trial — Verified"
                    llm = _SurgicalMockLLM(item["seed_project_id"], target_sid, new_txt)
                    harness = SenseNovaEditorHarness(settings, store, v5, skills, llm=llm)
                    rev = RevisionRequest.model_validate({**item["revision"], "job_id": summary.job_id})
                    res = await harness.run_job(summary.job_id, revision_request=rev)
                else:
                    harness = SenseNovaEditorHarness(settings, store, v5, skills, llm=DefaultMockLLM())
                    res = await harness.run_job(summary.job_id)

                results.append(
                    {
                        "benchmark_id": item["benchmark_id"],
                        "mode": item["mode"],
                        "sensenova_mock": {
                            "status": res.status,
                            "project_id": res.project_id,
                            "revision": res.revision,
                            "unaffected_scenes_preserved": res.unaffected_scenes_preserved,
                            "visual_inspections_count": len(res.visual_inspections),
                            "pending_issues": len(res.pending_issues),
                            **res.metrics,
                        },
                        "claude_baseline": item["claude_baseline"],
                    }
                )
        finally:
            store.close()

    report = {
        "phase": "phase1_mock_validation",
        "generated_at": time.time(),
        "gpu_credits_spent": 0.0,
        "note": "Phase 1 mock harness validation — real SenseNova 27B latency/quality will be measured in Phase 3 after G4 deployment.",
        "benchmarks": results,
    }
    out = output_path or (ROOT / "data" / "benchmark_phase1_mock_report.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


if __name__ == "__main__":
    rep = asyncio.run(run_mock_benchmarks())
    print(json.dumps(rep, indent=2))
