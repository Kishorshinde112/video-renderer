"""Option A explicit FreeVideo / SenseNova GPU mode switch safety tests."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from editor.colab_vllm import ColabGpuModeController, GpuModeSwitchError
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import DirectorBrief, GpuModeSwitchRequest


@pytest.mark.asyncio
async def test_gpu_mode_switch_guards(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    os.environ["SENSENOVA_ALLOW_LIVE_GPU_SWITCH"] = "0"
    cfg = EditorSettings.from_env()
    store = JobStore(cfg.jobs_db_path)
    ctrl = ColabGpuModeController(cfg, store)

    # 1. Refuses without explicit_user_approval & confirm_stop_other_model
    with pytest.raises(GpuModeSwitchError) as exc1:
        await ctrl.request_mode_switch(GpuModeSwitchRequest(target_mode="sensenova"))
    assert exc1.value.code == "EXPLICIT_APPROVAL_REQUIRED"

    # 2. Enforces 32K-64K initial context cap
    with pytest.raises(GpuModeSwitchError) as exc2:
        await ctrl.request_mode_switch(
            GpuModeSwitchRequest(
                target_mode="sensenova",
                explicit_user_approval=True,
                confirm_stop_other_model=True,
                context_length=131072,
            )
        )
    assert exc2.value.code == "CONTEXT_EXCEEDS_INITIAL_64K_GUARD"

    # 3. Refuses while an editor job is active
    store.create_job(DirectorBrief(title="Active", objective="Keep alive", target_duration_s=5.0))
    with pytest.raises(GpuModeSwitchError) as exc3:
        await ctrl.request_mode_switch(
            GpuModeSwitchRequest(
                target_mode="sensenova",
                explicit_user_approval=True,
                confirm_stop_other_model=True,
                context_length=49152,
            )
        )
    assert exc3.value.code == "ACTIVE_JOB_IN_PROGRESS"

    # 4. Valid dry-run plan succeeds and preserves FreeVideo
    j = store.list_jobs()[0]
    store.request_cancel(j.job_id)
    plan = await ctrl.request_mode_switch(
        GpuModeSwitchRequest(
            target_mode="sensenova",
            explicit_user_approval=True,
            confirm_stop_other_model=True,
            context_length=49152,
        )
    )
    assert plan["executed"] is False
    assert plan["dry_run"] is True
    assert plan["freevideo_weights_preserved"] is True
    assert "--max-model-len 49152" in plan["launch_command"]
    assert "/content/FreeVideo" in plan["launch_command"]
    store.close()
