"""Mocked GPU lifecycle tests (gpu_status, gpu_start, gpu_stop, model_status, model_restart, offline pause)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest

from editor.agent_harness import SenseNovaEditorHarness
from editor.colab_vllm import ColabGpuModeController, GpuModeSwitchError
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import DirectorBrief, GpuStartRequest, GpuStopRequest, ModelRestartRequest
from editor.skills import SkillLibrary
from tests.fakes import FakeV5McpClient


class FakeColabBridge:
    def __init__(self, *, runtimes: list[dict[str, Any]] | None = None, model_ready: bool = True):
        self.runtimes = list(runtimes or [])
        self.model_ready = model_ready
        self.created = 0
        self.deleted: list[str] = []
        self.exec_calls: list[str] = []

    async def list_runtimes(self) -> list[dict[str, Any]]:
        return list(self.runtimes)

    async def get_subscription(self) -> dict[str, Any]:
        return {"tier": "PRO_PLUS", "note": "mock"}

    async def create_g4_runtime(self, *, explicit_authorized: bool = False) -> dict[str, Any]:
        assert explicit_authorized is True
        self.created += 1
        rt = {"name": f"runtimes/mock_g4_{self.created}", "runtimeSpec": {"variant": "VARIANT_GPU", "accelerator": "G4"}}
        self.runtimes.append(rt)
        return rt

    async def delete_runtime(self, runtime_name: str, *, explicit_authorized: bool = False) -> dict[str, Any]:
        assert explicit_authorized is True
        self.deleted.append(runtime_name)
        self.runtimes = [r for r in self.runtimes if r.get("name") != runtime_name]
        return {"deleted": runtime_name}

    async def execute_code(self, runtime_name: str, code: str, *, timeout_s: float = 35.0, session_id: str | None = None) -> dict[str, Any]:
        self.exec_calls.append(code[:80])
        if "start_vllm.sh" in code and "stop_vllm.sh" in code:
            self.model_ready = True
            return {"stdout": json.dumps({"restarted": True, "ctx": 49152})}
        if "start_vllm.sh" in code:
            self.model_ready = True
            return {"stdout": json.dumps({"launched": True, "ctx": 49152})}
        if "stop_vllm.sh" in code:
            self.model_ready = False
            return {"stdout": "ok"}
        return {
            "stdout": json.dumps({
                "ready": self.model_ready,
                "models": [{"id": "sensenova/SenseNova-6.8-Code2Video", "max_model_len": 49152}] if self.model_ready else [],
                "vllm_pid": "12345" if self.model_ready else None,
                "vllm_status": "RUNNING" if self.model_ready else "STOPPED",
                "weights_present": True,
                "gpu_name": "NVIDIA RTX PRO 6000 Blackwell Server Edition",
                "vram_total_gb": 95.59,
                "vram_used_gb": 83.24 if self.model_ready else 0.01,
                "vram_free_gb": 12.35 if self.model_ready else 95.58,
                "freevideo_weights_preserved": True,
                "log_tail": "Application startup complete." if self.model_ready else "",
            })
        }


@pytest.mark.asyncio
async def test_gpu_lifecycle_start_reuse_restart_stop_and_expiry(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    os.environ["SENSENOVA_MODE"] = "colab_vllm"
    os.environ["COLAB_G4_CU_PER_HOUR"] = "4.0"
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    bridge = FakeColabBridge(runtimes=[], model_ready=False)
    ctrl = ColabGpuModeController(cfg, store, bridge=bridge)

    # 1. Offline status -> never auto-allocates
    st0 = await ctrl.gpu_status()
    assert st0["runtime_state"] == "offline"
    assert st0["auto_stop_enabled"] is False
    assert bridge.created == 0

    # 2. gpu_start guards
    with pytest.raises(GpuModeSwitchError) as e1:
        await ctrl.gpu_start(GpuStartRequest(explicit_user_approval=False))
    assert e1.value.code == "EXPLICIT_APPROVAL_REQUIRED"

    with pytest.raises(GpuModeSwitchError) as e2:
        await ctrl.gpu_start(GpuStartRequest(explicit_user_approval=True, allow_create_runtime=False))
    assert e2.value.code == "NO_ACTIVE_G4_RUNTIME"
    assert bridge.created == 0

    # 3. Explicitly authorized create + start
    started = await ctrl.gpu_start(GpuStartRequest(explicit_user_approval=True, allow_create_runtime=True, context_length=49152))
    assert started["created_new_runtime"] is True
    assert started["model_ready"] is True
    assert bridge.created == 1

    # 4. Active status reports VRAM, CU estimate & uptime
    st1 = await ctrl.gpu_status()
    assert st1["runtime_state"] == "active"
    assert st1["model_ready"] is True
    assert st1["estimated_compute_units"] is not None
    assert st1["freevideo_weights_preserved"] is True

    # 5. model_status & model_restart do NOT reallocate or delete runtime
    ms = await ctrl.model_status()
    assert ms["ready"] is True
    assert ms["weights_present"] is True
    mr = await ctrl.model_restart(ModelRestartRequest(explicit_user_approval=True, context_length=49152))
    assert mr["runtime_reallocated"] is False
    assert mr["model_ready"] is True
    assert bridge.created == 1
    assert bridge.deleted == []

    # 6. Simulate Colab terminating the runtime unexpectedly (owner did NOT call gpu_stop)
    bridge.runtimes = []
    st_exp = await ctrl.gpu_status()
    assert st_exp["runtime_state"] == "terminated_by_colab_or_expired"
    assert "no longer listed by Colab" in st_exp["last_error"]
    assert bridge.created == 1  # NEVER auto-restarts!

    # 7. Restore runtime, test gpu_stop guards & active job policy
    bridge.runtimes = [{"name": "runtimes/mock_g4_1", "runtimeSpec": {"variant": "VARIANT_GPU", "accelerator": "G4"}}]
    await ctrl.gpu_status()
    with pytest.raises(GpuModeSwitchError) as e3:
        await ctrl.gpu_stop(GpuStopRequest(explicit_user_approval=True, confirm_terminate_runtime=False))
    assert e3.value.code == "EXPLICIT_APPROVAL_REQUIRED"

    store.create_job(DirectorBrief(title="Active", objective="Hold", target_duration_s=5.0))
    with pytest.raises(GpuModeSwitchError) as e4:
        await ctrl.gpu_stop(GpuStopRequest(explicit_user_approval=True, confirm_terminate_runtime=True, active_job_policy="refuse"))
    assert e4.value.code == "ACTIVE_JOB_IN_PROGRESS"
    assert bridge.deleted == []

    # Cancel policy safely cancels active job & deletes ACTUAL runtime + verifies absence
    stopped = await ctrl.gpu_stop(GpuStopRequest(explicit_user_approval=True, confirm_terminate_runtime=True, active_job_policy="cancel"))
    assert stopped["ok"] is True
    assert stopped["terminated_verified"] is True
    assert stopped["remaining_runtimes_count"] == 0
    assert len(stopped["cancelled_jobs"]) == 1
    assert bridge.deleted == ["runtimes/mock_g4_1"]
    store.close()


@pytest.mark.asyncio
async def test_job_pauses_when_gpu_offline_and_preserves_state(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    v5 = FakeV5McpClient(backend_available=True)

    class _OfflineGpuLLM:
        async def chat_completion(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], temperature: float = 0.2) -> dict[str, Any]:
            raise RuntimeError("No active Colab runtime found for selected profile.")

    harness = SenseNovaEditorHarness(cfg, store, v5, SkillLibrary(cfg.skills_dir), llm=_OfflineGpuLLM())
    job, _ = store.create_job(DirectorBrief(title="OfflineGPU", objective="Pause cleanly", target_duration_s=5.0))
    res = await harness.run_job(job.job_id)
    assert res.status == "paused_gpu_offline"
    assert res.error["code"] == "GPU_OFFLINE"
    store.close()
