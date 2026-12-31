"""Phase 2.1 preflight tests: Jupyter shutdown order, 5s board, ephemeral auth, schemas, and metrics."""

from __future__ import annotations

import json
import shutil
import subprocess
import tarfile
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from colab_render.colab_api import ColabApiClient, ColabApiError, ColabRuntime, ConnectionInfo
from colab_render.config import ColabRenderConfig
from colab_render.credentials import (
    ADCTokenManager,
    CredentialError,
    inspect_auth_status,
    validate_ephemeral_token_file,
)
from colab_render.jupyter_client import ColabJupyterClient, ExecutionResult
from colab_render.orchestrator import ColabRenderOrchestrator
from colab_render.packager import compute_sha256, package_v4_job
from colab_render.remote_worker import build_remote_worker_script

V4_DIR = Path("/data/video-studio/v4")
SMOKE_BOARD = Path("/data/video-studio/colab_render/boards/smoke_t4_5s.json")


def test_smoke_board_packages_125_frames_720p25(tmp_path: Path):
    pkg = package_v4_job(
        job_id="smoke-check-1",
        board_path=SMOKE_BOARD,
        v4_dir=V4_DIR,
        staging_dir=tmp_path,
    )
    assert pkg.board_summary["size"] == [1280, 720]
    assert pkg.board_summary["fps"] == 25
    assert pkg.total_frames == 125
    with tarfile.open(pkg.archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "audio/smoke_4s.mp3" in names
    assert "board.json" in names


def test_ephemeral_token_auth_permissions_and_no_leak(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("COLAB_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("COLAB_ACCESS_TOKEN_FILE", raising=False)
    tok_file = tmp_path / "colab_access_token"
    tok_file.write_text("ya29.ephemeral_secret_token_value_123456\n", encoding="utf-8")

    tok_file.chmod(0o644)
    with pytest.raises(CredentialError, match="insecure permissions"):
        validate_ephemeral_token_file(tok_file)

    tok_file.chmod(0o600)
    meta = validate_ephemeral_token_file(tok_file)
    assert meta["auth_mode"] == "ephemeral_access_token"
    assert meta["has_refresh_token"] is False

    status = inspect_auth_status(access_token_file=tok_file)
    assert status["configured"] is True
    assert "ya29." not in json.dumps(status)

    mgr = ADCTokenManager(access_token_file=tok_file, quota_project_id="gen-lang-client-0494742047")
    assert mgr.get_access_token() == "ya29.ephemeral_secret_token_value_123456"
    assert mgr.auth_mode == "ephemeral_access_token"


def test_create_runtime_schema_request_id_and_no_retry():
    session = MagicMock()
    resp_500 = MagicMock(status_code=500, text='{"error":{"message":"boom"}}')
    resp_500.json.return_value = {"error": {"message": "boom"}}
    session.request.return_value = resp_500

    mgr = MagicMock()
    mgr.get_auth_headers.return_value = {"Authorization": "Bearer ya29.fake"}

    client = ColabApiClient(token_manager=mgr, session=session)
    with pytest.raises(ColabApiError):
        client.create_runtime(
            {"variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"},
            allow_retry=False,
        )
    assert session.request.call_count == 1
    call_kw = session.request.call_args.kwargs
    assert "requestId=" in call_kw["url"]
    assert call_kw["json"] == {
        "runtimeSpec": {"variant": "VARIANT_GPU", "accelerator": "T4", "shape": "SHAPE_STANDARD"}
    }


def test_jupyter_client_creates_parent_directory_before_upload(tmp_path: Path):
    calls: list[tuple[str, str, dict | None]] = []

    class FakeResp:
        def __init__(self, status_code: int = 200, data: dict | None = None) -> None:
            self.status_code = status_code
            self._data = data or {}
            self.text = json.dumps(self._data)

        def json(self) -> dict:
            return self._data

    class FakeSession:
        def request(self, method: str, url: str, json=None, **_kw):
            calls.append((method, url, json))
            return FakeResp(200, {})

    local = tmp_path / "inputs.tar.gz"
    local.write_bytes(b"abc")
    jup = ColabJupyterClient(
        connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"),
        session=FakeSession(),  # type: ignore[arg-type]
    )
    jup.upload_file(local, "v4_job_123/inputs.tar.gz")
    assert calls[0][0] == "PUT"
    assert calls[0][1].endswith("/api/contents/v4_job_123")
    assert calls[0][2] == {"type": "directory"}
    assert calls[1][0] == "PUT"
    assert calls[1][1].endswith("/api/contents/v4_job_123/inputs.tar.gz")


def test_remote_worker_jupyter_defers_unassign_and_arms_emergency_watchdog():
    script_jup = build_remote_worker_script(
        job_id="jup-1",
        transfer_mode="jupyter",
        expected_frames=125,
        max_job_seconds=600,
        retrieval_timeout_s=120,
    )
    compile(script_jup, "<worker_jup>", "exec")
    assert "if not render_succeeded or JOB_CFG[\"transfer_mode\"] == \"drive\":" in script_jup
    assert "retrieval_timeout_unassign" in script_jup
    assert "threading.Timer(JOB_CFG[\"retrieval_timeout_s\"], retrieval_timeout_unassign)" in script_jup
    assert "resolve_job_base()" in script_jup


def test_jupyter_mode_downloads_and_verifies_before_delete_runtime(tmp_path: Path):
    events: list[str] = []

    class FakeMgr:
        def get_access_token(self, force_refresh: bool = False) -> str:
            return "ya29.fake"

    class FakeApi:
        def __init__(self) -> None:
            self.live: dict[str, ColabRuntime] = {}

        def list_runtimes(self):
            return list(self.live.values())

        def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False):
            events.append("create_runtime")
            rt = ColabRuntime(
                name="runtimes/mock-t4",
                runtime_spec=runtime_spec,
                connection_info=ConnectionInfo(url="https://mock.colab.dev", token="ptok"),
            )
            self.live[rt.name] = rt
            return rt

        def get_runtime(self, name: str):
            return self.live[name]

        def delete_runtime(self, name: str, timeout_s: int = 60) -> bool:
            events.append("delete_runtime")
            self.live.pop(name, None)
            return True

    payload_mp4 = b"real-smoke-mp4-bytes"
    tmp_mp4 = tmp_path / "expected.mp4"
    tmp_mp4.write_bytes(payload_mp4)
    expected_sha = compute_sha256(tmp_mp4)

    class FakeJupyter:
        def upload_file(self, local_path: Path, remote_path: str) -> None:
            events.append(f"upload:{remote_path}")

        def create_kernel(self, name: str = "python3") -> str:
            events.append("create_kernel")
            return "k-t4"

        def execute(self, kernel_id: str, code: str, timeout_s: int = 600, **_kw):
            events.append("execute_done")
            result_obj = {
                "job_id": "x",
                "status": "completed",
                "setup_time_s": 4.2,
                "render_time_s": 3.1,
                "render_fps": 40.323,
                "mix_mux_time_s": 0.8,
                "qc_time_s": 0.3,
                "hardware": {
                    "gpu_name": "Tesla T4",
                    "gl_vendor": "NVIDIA Corporation",
                    "gl_renderer": "Tesla T4/PCIe/SSE2",
                    "gl_version": "4.6.0 NVIDIA",
                    "hardware_accelerated": True,
                },
                "output_verification": {
                    "width": 1280,
                    "height": 720,
                    "codec_video": "h264",
                    "codec_audio": "aac",
                    "frame_count": 125,
                    "expected_frames": 125,
                    "duration_s": 5.0,
                    "master_mp4_bytes": len(payload_mp4),
                    "decode_check_passed": True,
                    "output_sha256": expected_sha,
                },
            }
            return ExecutionResult(
                stdout=f"COLAB_RESULT_JSON:{json.dumps(result_obj)}\n",
                stderr="",
                status="ok",
            )

        def download_file(self, remote_path: str, local_path: Path) -> None:
            local_path.parent.mkdir(parents=True, exist_ok=True)
            name = Path(remote_path).name
            if name == "master.mp4":
                events.append("download_master_mp4")
                local_path.write_bytes(payload_mp4)
            elif name == "output.sha256":
                events.append("download_output_sha256")
                local_path.write_text(f"{expected_sha}  master.mp4\n", encoding="utf-8")
            elif name == "status.json":
                local_path.write_text("{}", encoding="utf-8")
            elif name == "probe.json":
                local_path.write_text("{}", encoding="utf-8")
            elif name == "captions.srt":
                local_path.write_text("1\n", encoding="utf-8")

        def delete_kernel(self, kernel_id: str) -> None:
            events.append("delete_kernel")

    cfg = ColabRenderConfig(
        v4_dir=V4_DIR,
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
    )
    jup = FakeJupyter()
    api = FakeApi()
    orch = ColabRenderOrchestrator(
        config=cfg,
        token_manager=FakeMgr(),  # type: ignore[arg-type]
        colab_api=api,  # type: ignore[arg-type]
        jupyter_factory=lambda _rt, _api: jup,  # type: ignore[return-value]
    )

    res = orch.run_job(
        board_path=SMOKE_BOARD,
        gpu="T4",
        transfer_mode="jupyter",
        timeout_s=600,
        retrieval_timeout_s=120,
        t4_only=True,
        no_retry=True,
        no_gpu_upgrade=True,
    )
    assert res.job.status == "COMPLETED"
    assert events.index("download_master_mp4") > events.index("execute_done")
    assert events.index("delete_kernel") > events.index("download_master_mp4")
    assert events.index("delete_runtime") > events.index("delete_kernel")

    perf_path = Path(res.job.output_path).parent / "performance_report.json"
    perf = json.loads(perf_path.read_text(encoding="utf-8"))
    assert perf["gpu_name"] == "Tesla T4"
    assert perf["egl_renderer"] == "Tesla T4/PCIe/SSE2"
    assert perf["render_fps"] == 40.323
    assert perf["setup_time_s"] == 4.2
    assert perf["render_time_s"] == 3.1
    assert perf["output_verification"]["local_sha256_verified"] is True
    assert perf["output_verification"]["runtime_deleted_verified"] is True


def test_t4_only_policy_rejects_upgrades_and_overbudget(tmp_path: Path):
    cfg = ColabRenderConfig(
        v4_dir=V4_DIR,
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
    )
    orch = ColabRenderOrchestrator(config=cfg)
    with pytest.raises(ValueError, match="no GPU upgrades"):
        orch.dry_run(board_path=SMOKE_BOARD, gpu="L4", t4_only=True)
    with pytest.raises(ValueError, match="no GPU upgrades"):
        orch.dry_run(board_path=SMOKE_BOARD, gpu="T4", high_mem=True, t4_only=True)
    with pytest.raises(ValueError, match="timeout_s <= 600"):
        orch.dry_run(board_path=SMOKE_BOARD, gpu="T4", timeout_s=601, t4_only=True)


def test_smoke_script_dry_run_command():
    proc = subprocess.run(
        ["/data/video-studio/colab_render/run-t4-smoke-test.sh", "--dry-run"],
        capture_output=True,
        text=True,
        check=True,
    )
    data = json.loads(proc.stdout)
    try:
        assert data["dry_run"] is True
        assert data["live_api_calls"] == 0
        assert data["transfer_mode"] == "jupyter"
        assert data["policy"]["t4_only"] is True
        assert data["policy"]["no_retry"] is True
        assert data["policy"]["no_gpu_upgrade"] is True
        assert data["policy"]["max_runtime_budget_s"] == 600
        assert data["board_summary"]["size"] == [1280, 720]
        assert data["board_summary"]["fps"] == 25
        assert data["board_summary"]["total_frames"] == 125
    finally:
        shutil.rmtree(Path(data["staging"]["archive_path"]).parent, ignore_errors=True)


def test_overall_600s_deadline_spans_provisioning_render_and_retrieval(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Verify provisioning + rendering + retrieval share one single wall-clock deadline."""
    fake_now = [1000.0]
    monkeypatch.setattr("colab_render.orchestrator.time.monotonic", lambda: fake_now[0])

    seen_exec_timeouts: list[int] = []

    class FakeMgr:
        def get_access_token(self, force_refresh: bool = False) -> str:
            return "ya29.fake"

    class FakeApi:
        def __init__(self) -> None:
            self.live: dict[str, ColabRuntime] = {}

        def list_runtimes(self):
            return list(self.live.values())

        def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False):
            # Simulate provisioning consuming 400s of the 600s overall budget
            fake_now[0] += 400.0
            rt = ColabRuntime(
                name="runtimes/mock-budget",
                runtime_spec=runtime_spec,
                connection_info=ConnectionInfo(url="https://mock.colab.dev", token="ptok"),
            )
            self.live[rt.name] = rt
            return rt

        def get_runtime(self, name: str):
            return self.live[name]

        def delete_runtime(self, name: str, timeout_s: int = 60) -> bool:
            self.live.pop(name, None)
            return True

    class FakeJupyter:
        def upload_file(self, local_path: Path, remote_path: str) -> None:
            pass

        def create_kernel(self, name: str = "python3") -> str:
            return "k-1"

        def execute(self, kernel_id: str, code: str, timeout_s: int = 600, **_kw):
            seen_exec_timeouts.append(timeout_s)
            # Simulate rendering + retrieval exceeding remaining 200s -> total 650s > 600s
            fake_now[0] += 150.0
            return ExecutionResult(stdout="COLAB_RESULT_JSON:{}\n", stderr="", status="ok")

        def download_file(self, remote_path: str, local_path: Path) -> None:
            if Path(remote_path).name == "master.mp4":
                fake_now[0] += 100.0  # Now total elapsed = 650s > 600s!
            local_path.parent.mkdir(parents=True, exist_ok=True)
            if Path(remote_path).name == "output.sha256":
                local_path.write_text(
                    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  master.mp4\n",
                    encoding="utf-8",
                )
            else:
                local_path.write_bytes(b"")

        def delete_kernel(self, kernel_id: str) -> None:
            pass

    cfg = ColabRenderConfig(
        v4_dir=V4_DIR,
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
    )
    api = FakeApi()
    orch = ColabRenderOrchestrator(
        config=cfg,
        token_manager=FakeMgr(),  # type: ignore[arg-type]
        colab_api=api,  # type: ignore[arg-type]
        jupyter_factory=lambda _rt, _api: FakeJupyter(),  # type: ignore[return-value]
    )

    with pytest.raises(TimeoutError, match="Overall runtime budget"):
        orch.run_job(
            board_path=SMOKE_BOARD,
            gpu="T4",
            transfer_mode="jupyter",
            timeout_s=600,
            t4_only=True,
            no_retry=True,
        )

    # Render received remaining 200s (not 600s) and runtime was still cleaned up on overall timeout
    assert seen_exec_timeouts == [200]
    assert api.live == {}
    assert orch.job_store.list_jobs()[0].status == "TIMED_OUT"


def test_wipe_ephemeral_token_runs_after_delete_on_success_and_failure(tmp_path: Path):
    events: list[str] = []

    for mode in ("ok", "error"):
        tok_file = tmp_path / f"tok_{mode}"
        tok_file.write_text("ya29.ephemeral_token_for_wipe_test_12345\n", encoding="utf-8")
        tok_file.chmod(0o600)

        payload_mp4 = b"mp4bytes"
        tmp_mp4 = tmp_path / f"ref_{mode}.mp4"
        tmp_mp4.write_bytes(payload_mp4)
        expected_sha = compute_sha256(tmp_mp4)

        class FakeApi:
            def __init__(self) -> None:
                self.live: dict[str, ColabRuntime] = {}

            def list_runtimes(self):
                return list(self.live.values())

            def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False):
                rt = ColabRuntime(
                    name="runtimes/mock-wipe",
                    runtime_spec=runtime_spec,
                    connection_info=ConnectionInfo(url="https://mock.colab.dev", token="ptok"),
                )
                self.live[rt.name] = rt
                return rt

            def get_runtime(self, name: str):
                return self.live[name]

            def delete_runtime(self, name: str, timeout_s: int = 60) -> bool:
                # Token file MUST still exist when delete_runtime authenticates
                assert tok_file.is_file()
                events.append(f"{mode}:delete_runtime")
                self.live.pop(name, None)
                return True

        class FakeJupyter:
            def upload_file(self, local_path: Path, remote_path: str) -> None:
                pass

            def create_kernel(self, name: str = "python3") -> str:
                return "k-wipe"

            def execute(self, kernel_id: str, code: str, timeout_s: int = 600, **_kw):
                if mode == "error":
                    return ExecutionResult(stdout="", stderr="err", status="error", error_name="Err", error_value="fail")
                return ExecutionResult(stdout="COLAB_RESULT_JSON:{}\n", stderr="", status="ok")

            def download_file(self, remote_path: str, local_path: Path) -> None:
                local_path.parent.mkdir(parents=True, exist_ok=True)
                if Path(remote_path).name == "master.mp4":
                    local_path.write_bytes(payload_mp4)
                elif Path(remote_path).name == "output.sha256":
                    local_path.write_text(f"{expected_sha}  master.mp4\n", encoding="utf-8")
                else:
                    local_path.write_text("{}", encoding="utf-8")

            def delete_kernel(self, kernel_id: str) -> None:
                pass

        cfg = ColabRenderConfig(
            v4_dir=V4_DIR,
            state_dir=tmp_path / f"state_{mode}",
            outputs_dir=tmp_path / f"outputs_{mode}",
            secrets_dir=tmp_path / f"secrets_{mode}",
            access_token_file=tok_file,
        )
        orch = ColabRenderOrchestrator(
            config=cfg,
            colab_api=FakeApi(),  # type: ignore[arg-type]
            jupyter_factory=lambda _rt, _api: FakeJupyter(),  # type: ignore[return-value]
        )

        if mode == "ok":
            res = orch.run_job(
                board_path=SMOKE_BOARD,
                gpu="T4",
                transfer_mode="jupyter",
                timeout_s=600,
                t4_only=True,
                no_retry=True,
                wipe_ephemeral_token=True,
            )
            assert res.job.metrics["ephemeral_token_wiped"] is True
        else:
            with pytest.raises(RuntimeError):
                orch.run_job(
                    board_path=SMOKE_BOARD,
                    gpu="T4",
                    transfer_mode="jupyter",
                    timeout_s=600,
                    t4_only=True,
                    no_retry=True,
                    wipe_ephemeral_token=True,
                )
            assert orch.job_store.list_jobs()[0].metrics["ephemeral_token_wiped"] is True

        assert not tok_file.exists()
