"""Mocked lifecycle tests for success, failure, timeout, checksum error, and recovery."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from colab_render.colab_api import ColabRuntime, ConnectionInfo
from colab_render.config import ColabRenderConfig
from colab_render.credentials import ADCTokenManager
from colab_render.jupyter_client import ExecutionResult
from colab_render.orchestrator import ColabRenderOrchestrator
from colab_render.packager import compute_sha256
from colab_render.state import JobRecord

V4_DIR = Path("/data/video-studio/v4")
BOARD_PATH = V4_DIR / "board.json"


class FakeTokenManager(ADCTokenManager):
    def __init__(self) -> None:
        super().__init__()

    def get_access_token(self, force_refresh: bool = False) -> str:
        return "ya29.fake-token"


class FakeColabApi:
    def __init__(self, initial_runtimes: list[ColabRuntime] | None = None) -> None:
        self.runtimes: dict[str, ColabRuntime] = {
            r.name: r for r in (initial_runtimes or [])
        }
        self.created_specs: list[dict] = []
        self.deleted: list[str] = []

    def list_runtimes(self) -> list[ColabRuntime]:
        return list(self.runtimes.values())

    def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False) -> ColabRuntime:
        self.created_specs.append(runtime_spec)
        name = f"runtimes/mock-{len(self.created_specs)}"
        rt = ColabRuntime(
            name=name,
            runtime_spec=runtime_spec,
            connection_info=ConnectionInfo(url="https://mock.colab.dev", token="ptok_mock"),
        )
        self.runtimes[name] = rt
        return rt

    def get_runtime(self, runtime_name: str) -> ColabRuntime:
        return self.runtimes[runtime_name]

    def delete_runtime(self, runtime_name: str, timeout_s: int = 60) -> bool:
        self.deleted.append(runtime_name)
        self.runtimes.pop(runtime_name, None)
        return True


class FakeTransfer:
    mode = "drive"

    def __init__(self, remote_outputs: dict[str, bytes] | None = None, corrupt_checksum: bool = False) -> None:
        self.staged: dict[str, bytes] = {}
        self.remote_outputs = remote_outputs
        self.corrupt_checksum = corrupt_checksum

    def stage_inputs(self, job_id: str, archive_path: Path, sha256_path: Path) -> str:
        self.staged[job_id] = archive_path.read_bytes()
        assert sha256_path.is_file()
        return f"ColabVideoStudioV4/{job_id}"

    def probe_remote_outputs(self, job_id: str):
        if self.remote_outputs is not None:
            return {"files": self.remote_outputs}
        return None

    def retrieve_outputs(self, job_id: str, output_dir: Path, expected_files=()):
        output_dir.mkdir(parents=True, exist_ok=True)
        payload = b"fake-mp4-stream"
        mp4 = output_dir / "master.mp4"
        mp4.write_bytes(payload)
        sha = compute_sha256(mp4)
        if self.corrupt_checksum:
            raise ValueError("SHA-256 mismatch on master.mp4")
        (output_dir / "output.sha256").write_text(f"{sha}  master.mp4\n", encoding="utf-8")
        return {
            "files": {"master.mp4": str(mp4)},
            "master_mp4": str(mp4),
            "output_sha256": sha,
        }


class FakeJupyter:
    def __init__(self, mode: str = "ok") -> None:
        self.mode = mode
        self.created_kernels: list[str] = []
        self.deleted_kernels: list[str] = []
        self.executed_code: list[str] = []

    def create_kernel(self, name: str = "python3") -> str:
        kid = "k-123"
        self.created_kernels.append(kid)
        return kid

    def delete_kernel(self, kernel_id: str) -> None:
        self.deleted_kernels.append(kernel_id)

    def execute(self, kernel_id: str, code: str, timeout_s: int = 3600, **_kw) -> ExecutionResult:
        self.executed_code.append(code)
        if self.mode == "error":
            return ExecutionResult(
                stdout="",
                stderr="error",
                status="error",
                error_name="HardwareAccelerationError",
                error_value="Software fallback",
            )
        if self.mode == "timeout":
            raise TimeoutError(f"Timed out after {timeout_s}s")
        return ExecutionResult(stdout="COLAB_RESULT_JSON:{}\n", stderr="", status="ok")


def _make_orch(tmp_path: Path, api: FakeColabApi, transfer: FakeTransfer, jup: FakeJupyter) -> ColabRenderOrchestrator:
    cfg = ColabRenderConfig(
        v4_dir=V4_DIR,
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
    )
    return ColabRenderOrchestrator(
        config=cfg,
        token_manager=FakeTokenManager(),
        colab_api=api,  # type: ignore[arg-type]
        transfer_backend=transfer,
        jupyter_factory=lambda _rt, _api: jup,  # type: ignore[return-value]
    )


def test_full_lifecycle_success_t4_and_cleanup(tmp_path: Path):
    existing_cpu = ColabRuntime(
        name="runtimes/existing-cpu",
        runtime_spec={"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"},
    )
    api = FakeColabApi(initial_runtimes=[existing_cpu])
    transfer = FakeTransfer()
    jup = FakeJupyter(mode="ok")
    orch = _make_orch(tmp_path, api, transfer, jup)

    res = orch.run_job(board_path=BOARD_PATH, gpu="T4")
    assert res.job.status == "COMPLETED"
    assert Path(res.job.output_path).is_file()
    assert res.job.output_sha256 is not None
    assert api.created_specs == [{"variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"}]
    assert api.deleted == ["runtimes/mock-1"]
    assert "runtimes/existing-cpu" in api.runtimes
    assert jup.deleted_kernels == ["k-123"]
    assert not orch.owned_registry.is_owned("runtimes/mock-1")


def test_failure_still_cleans_up_runtime(tmp_path: Path):
    api = FakeColabApi()
    transfer = FakeTransfer()
    jup = FakeJupyter(mode="error")
    orch = _make_orch(tmp_path, api, transfer, jup)

    with pytest.raises(RuntimeError, match="HardwareAccelerationError"):
        orch.run_job(board_path=BOARD_PATH, gpu="L4")

    assert api.deleted == ["runtimes/mock-1"]
    jobs = orch.job_store.list_jobs()
    assert len(jobs) == 1
    assert jobs[0].status == "FAILED"
    assert jobs[0].metrics["runtime_cleaned"] is True


def test_timeout_still_cleans_up_runtime(tmp_path: Path):
    api = FakeColabApi()
    transfer = FakeTransfer()
    jup = FakeJupyter(mode="timeout")
    orch = _make_orch(tmp_path, api, transfer, jup)

    with pytest.raises(TimeoutError):
        orch.run_job(board_path=BOARD_PATH, gpu="A100", high_mem=True, timeout_s=10)

    assert api.created_specs == [{"variant": "VARIANT_GPU", "accelerator": "A100", "shape": "SHAPE_HIGHMEM"}]
    assert api.deleted == ["runtimes/mock-1"]
    jobs = orch.job_store.list_jobs()
    assert jobs[0].status == "TIMED_OUT"


def test_checksum_mismatch_marks_failed_and_cleans_runtime(tmp_path: Path):
    api = FakeColabApi()
    transfer = FakeTransfer(corrupt_checksum=True)
    jup = FakeJupyter(mode="ok")
    orch = _make_orch(tmp_path, api, transfer, jup)

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        orch.run_job(board_path=BOARD_PATH, gpu="H100")

    assert api.deleted == ["runtimes/mock-1"]
    assert orch.job_store.list_jobs()[0].status == "FAILED"


def test_recovery_after_instabox_autosuspend_preserves_unowned_cpu_runtime(tmp_path: Path):
    unowned_cpu = ColabRuntime(
        name="runtimes/Ord583okfUOp1IIDUAYanzFRNdXOOT9AzSce4hBGEiQ.",
        runtime_spec={"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"},
    )
    orphaned_gpu = ColabRuntime(
        name="runtimes/mock-orphan",
        runtime_spec={"variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"},
    )
    api = FakeColabApi(initial_runtimes=[unowned_cpu, orphaned_gpu])
    transfer = FakeTransfer(remote_outputs={"master.mp4": b"ok", "output.sha256": b"ok"})
    jup = FakeJupyter(mode="ok")
    orch = _make_orch(tmp_path, api, transfer, jup)

    orch.owned_registry.register("runtimes/mock-orphan", job_id="job-suspended-1", gpu="T4")
    orch.job_store.save(
        JobRecord(
            job_id="job-suspended-1",
            board_path=str(BOARD_PATH),
            gpu="T4",
            high_mem=False,
            transfer_mode="drive",
            status="RUNNING",
            runtime_name="runtimes/mock-orphan",
        )
    )

    report = orch.recover_jobs(reap_only=False)
    assert report["recovered_jobs"] == ["job-suspended-1"]
    assert "runtimes/mock-orphan" in report["cleaned_owned_runtimes"]
    assert unowned_cpu.name in report["unowned_live_runtimes_preserved"]
    assert unowned_cpu.name not in api.deleted
    assert unowned_cpu.name in api.runtimes
    recovered = orch.job_store.load("job-suspended-1")
    assert recovered is not None and recovered.status == "COMPLETED"
    assert Path(recovered.output_path).is_file()
