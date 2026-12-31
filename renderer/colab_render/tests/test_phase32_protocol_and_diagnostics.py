"""Phase 3.2 unit & mocked integration tests for Jupyter protocol, REST status tracking, and CPU diagnostics."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from colab_render import cli
from colab_render.colab_api import ColabRuntime, ConnectionInfo
from colab_render.config import ColabRenderConfig, build_cpu_runtime_spec
from colab_render.credentials import redact_text
from colab_render.diagnostics import DIAGNOSTIC_PROBES, ColabDiagnosticRunner
from colab_render.jupyter_client import (
    ColabJupyterClient,
    ExecutionResult,
    JupyterExecutionError,
    build_channels_ws_url,
    build_jupyter_message,
    deserialize_ws_message,
)
from colab_render.orchestrator import ColabRenderOrchestrator
from colab_render.remote_worker import build_remote_worker_script

SMOKE_BOARD = Path("/data/video-studio/colab_render/boards/smoke_t4_5s.json")


def _encode_ws_default_binary(msg: dict[str, Any], buffers: list[bytes] | None = None) -> bytes:
    """Encode a Jupyter Default WebSocket Protocol binary frame with offsets."""
    extra = buffers or []
    parts = [json.dumps(msg).encode("utf-8"), *extra]
    nbufs = len(parts)
    offsets: list[int] = [4 * (nbufs + 1)]
    for part in parts[:-1]:
        offsets.append(offsets[-1] + len(part))
    total = offsets[-1] + len(parts[-1])
    out = bytearray(total)
    out[:4] = nbufs.to_bytes(4, byteorder="big")
    for idx, off in enumerate(offsets):
        out[4 * (idx + 1) : 4 * (idx + 2)] = off.to_bytes(4, byteorder="big")
    for idx, part in enumerate(parts):
        out[offsets[idx] : offsets[idx] + len(part)] = part
    return bytes(out)


def test_build_jupyter_message_and_ws_url_contract():
    msg = build_jupyter_message(
        msg_type="execute_request",
        content={"code": "print('hi')"},
        session_id="sess-123",
        channel="shell",
    )
    assert msg["channel"] == "shell"
    assert msg["header"]["msg_type"] == "execute_request"
    assert msg["header"]["version"] == "5.3"
    assert msg["header"]["session"] == "sess-123"
    assert msg["header"]["date"].endswith("Z")
    assert msg["parent_header"] == {}
    assert msg["metadata"] == {}
    assert msg["content"] == {"code": "print('hi')"}
    assert msg["buffers"] == []

    url = build_channels_ws_url(
        base_url="https://8080-example.prod.colab.dev/",
        kernel_id="k-abc",
        session_id="sess-123",
        proxy_token="secret_proxy_tok",
    )
    assert url.startswith("wss://8080-example.prod.colab.dev/api/kernels/k-abc/channels?")
    assert "session_id=sess-123" in url
    assert "colab-runtime-proxy-token=secret_proxy_tok" in url

    redacted = redact_text(f"connect failed at {url}&token=raw_tok_123")
    assert "secret_proxy_tok" not in redacted
    assert "raw_tok_123" not in redacted
    assert "<REDACTED>" in redacted


def test_canonical_header_msg_type_and_binary_frames_are_processed(monkeypatch: pytest.MonkeyPatch):
    """Regression: frames with msg_type ONLY inside header (no top-level msg_type) & binary frames must work."""
    sent: list[dict[str, Any]] = []
    responses: list[str | bytes] = []

    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, raw: str) -> None:
            pkt = json.loads(raw)
            sent.append(pkt)
            mid = pkt["header"]["msg_id"]
            if pkt["header"]["msg_type"] == "kernel_info_request":
                responses.append(
                    json.dumps({
                        "channel": "shell",
                        "header": {"msg_id": "ki-1", "msg_type": "kernel_info_reply", "version": "5.3"},
                        "parent_header": {"msg_id": mid},
                        "metadata": {},
                        "content": {"status": "ok"},
                    })
                )
            else:
                responses.append(
                    json.dumps({
                        "channel": "iopub",
                        "header": {"msg_id": "st-busy", "msg_type": "status", "version": "5.3"},
                        "parent_header": {"msg_id": mid},
                        "content": {"execution_state": "busy"},
                    })
                )
                # Binary default-protocol stream frame with NO top-level msg_type
                responses.append(
                    _encode_ws_default_binary(
                        {
                            "channel": "iopub",
                            "header": {"msg_id": "out-1", "msg_type": "stream", "version": "5.3"},
                            "parent_header": {"msg_id": mid},
                            "content": {"name": "stdout", "text": "HELLO_CANONICAL\n"},
                        },
                        buffers=[b"\x01\x02\x03\x04"],
                    )
                )
                responses.append(
                    json.dumps({
                        "channel": "iopub",
                        "header": {"msg_id": "err-1", "msg_type": "stream", "version": "5.3"},
                        "parent_header": {"msg_id": mid},
                        "content": {"name": "stderr", "text": "WARN_LINE\n"},
                    })
                )
                responses.append(
                    json.dumps({
                        "channel": "shell",
                        "header": {"msg_id": "rep-1", "msg_type": "execute_reply", "version": "5.3"},
                        "parent_header": {"msg_id": mid},
                        "content": {"status": "ok"},
                    })
                )
                responses.append(
                    json.dumps({
                        "channel": "iopub",
                        "header": {"msg_id": "st-idle", "msg_type": "status", "version": "5.3"},
                        "parent_header": {"msg_id": mid},
                        "content": {"execution_state": "idle"},
                    })
                )

        async def recv(self) -> str | bytes:
            return responses.pop(0)

    bin_sample = _encode_ws_default_binary(
        {"header": {"msg_type": "comm_msg"}, "content": {"ok": True}},
        buffers=[b"abc", b"defg"],
    )
    decoded_bin = deserialize_ws_message(bin_sample)
    assert decoded_bin["header"]["msg_type"] == "comm_msg"
    assert decoded_bin["buffers"] == [b"abc", b"defg"]

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", lambda *a, **kw: FakeWS())
    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    res = client.execute(kernel_id="k1", code="print('HELLO_CANONICAL')", timeout_s=60)
    assert res.status == "ok"
    assert res.kernel_ready_verified is True
    assert "HELLO_CANONICAL" in res.stdout
    assert "WARN_LINE" in res.stderr
    assert res.iopub_msg_count == 4
    assert res.shell_msg_count == 1


@pytest.mark.parametrize("bad_state", ["dead", "restarting"])
def test_unparented_kernel_dead_or_restarting_fails_immediately(
    monkeypatch: pytest.MonkeyPatch, bad_state: str
):
    sent: list[dict[str, Any]] = []
    responses: list[str] = []

    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, raw: str) -> None:
            pkt = json.loads(raw)
            sent.append(pkt)
            mid = pkt["header"]["msg_id"]
            if pkt["header"]["msg_type"] == "kernel_info_request":
                responses.append(
                    json.dumps({
                        "header": {"msg_type": "kernel_info_reply"},
                        "parent_header": {"msg_id": mid},
                        "content": {"status": "ok"},
                    })
                )
            else:
                responses.append(
                    json.dumps({
                        "channel": "iopub",
                        "header": {"msg_type": "status"},
                        "parent_header": {},
                        "content": {"execution_state": bad_state},
                    })
                )

        async def recv(self) -> str:
            return responses.pop(0)

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", lambda *a, **kw: FakeWS())
    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    with pytest.raises(JupyterExecutionError, match=bad_state):
        client.execute(kernel_id="k-dead", code="import time; time.sleep(10)", timeout_s=60)


def test_readiness_handshake_timeout_raises_jupyter_execution_error(monkeypatch: pytest.MonkeyPatch):
    fake_now = [100.0]
    monkeypatch.setattr("colab_render.jupyter_client.time.monotonic", lambda: fake_now[0])

    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, _raw: str) -> None:
            pass

        async def recv(self) -> str:
            fake_now[0] += 6.0
            raise TimeoutError("no kernel_info_reply")

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", lambda *a, **kw: FakeWS())
    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    with pytest.raises(JupyterExecutionError, match="kernel_info_request"):
        client.execute(kernel_id="k-hang", code="print(1)", timeout_s=120, ready_timeout_s=10.0)


def test_remote_worker_emits_worker_status_json_transitions():
    script = build_remote_worker_script(
        job_id="p32-status",
        transfer_mode="jupyter",
        expected_frames=125,
        max_job_seconds=600,
    )
    compile(script, "<p32_worker>", "exec")
    for snippet in (
        'WORKER_STATUS_PATH = OUT_STAGE / "worker_status.json"',
        'write_worker_status("STARTED", "INIT", "Worker initialized")',
        'write_worker_status("RUNNING", stage, clean_msg)',
        'write_worker_status("COMPLETED", "OUTPUT_TRANSFER",',
        'write_worker_status("FAILED", "CLEANUP",',
        "HEARTBEAT_COUNT += 1",
    ):
        assert snippet in script


def test_orchestrator_records_rest_diagnostic_on_websocket_failure(tmp_path: Path):
    class FakeMgr:
        def get_access_token(self, force_refresh: bool = False) -> str:
            return "ya29.fake"

    class FakeApi:
        def __init__(self) -> None:
            self.live = {"runtimes/r-t4-fail"}

        def list_runtimes(self):
            return [ColabRuntime(name=n, runtime_spec={}) for n in self.live]

        def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False):
            return ColabRuntime(
                name="runtimes/r-t4-fail",
                runtime_spec=runtime_spec,
                connection_info=ConnectionInfo(url="https://mock-t4.colab.dev", token="ptok"),
            )

        def delete_runtime(self, runtime_name: str, timeout_s: int = 60) -> bool:
            self.live.discard(runtime_name)
            return True

    class FakeFailingJupyter:
        def create_kernel(self, name: str = "python3") -> str:
            return "k-fail"

        def delete_kernel(self, kernel_id: str) -> None:
            pass

        def upload_file(self, _local: Path, _remote: str) -> None:
            pass

        def execute(self, **_kw):
            raise JupyterExecutionError("simulated ws drop")

        def read_remote_json(self, path: str, timeout_s: int = 30) -> dict[str, Any]:
            assert path.endswith("/out/worker_status.json")
            return {"state": "RUNNING", "stage": "DEPENDENCY_INSTALL", "heartbeat_count": 2}

        def get_kernel(self, kernel_id: str, timeout_s: int = 30) -> dict[str, Any]:
            return {"id": kernel_id, "execution_state": "busy"}

    cfg = ColabRenderConfig(
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
    )
    orch = ColabRenderOrchestrator(
        config=cfg,
        token_manager=FakeMgr(),  # type: ignore[arg-type]
        colab_api=FakeApi(),  # type: ignore[arg-type]
        jupyter_factory=lambda _rt, _api: FakeFailingJupyter(),  # type: ignore[return-value]
    )

    with pytest.raises(JupyterExecutionError, match="simulated ws drop"):
        orch.run_job(
            board_path=SMOKE_BOARD,
            gpu="T4",
            transfer_mode="jupyter",
            timeout_s=600,
            t4_only=True,
            no_retry=True,
        )

    jobs = orch.job_store.list_jobs()
    assert len(jobs) == 1
    job = jobs[0]
    assert job.status == "FAILED"
    diag = job.metrics["rest_diagnostic"]
    assert diag["worker_status"]["stage"] == "DEPENDENCY_INSTALL"
    assert diag["worker_status"]["heartbeat_count"] == 2
    assert diag["kernel_status"]["execution_state"] == "busy"
    assert job.metrics["runtime_cleaned"] is True


def test_cpu_diagnostic_runner_all_probes_and_ownership_protection(tmp_path: Path):
    preexisting_cpu = ColabRuntime(
        name="runtimes/Ord583okfUOp1IIDUAYanzFRNdXOOT9AzSce4hBGEiQ.",
        runtime_spec=build_cpu_runtime_spec(),
    )
    diag_runtime = ColabRuntime(
        name="runtimes/r-diag-cpu-1",
        runtime_spec=build_cpu_runtime_spec(),
        connection_info=ConnectionInfo(url="https://mock-cpu.colab.dev", token="ptok"),
    )

    tok_file = tmp_path / "colab_access_token"
    tok_file.write_text("ya29.ephemeral\n", encoding="utf-8")
    tok_file.chmod(0o600)

    class FakeMgr:
        def get_access_token(self, force_refresh: bool = False) -> str:
            return "ya29.ephemeral"

    class FakeApi:
        def __init__(self) -> None:
            self.created_specs: list[dict] = []
            self.deleted_names: list[str] = []
            self.live = {preexisting_cpu.name: preexisting_cpu}

        def list_runtimes(self):
            return list(self.live.values())

        def create_runtime(self, runtime_spec: dict, timeout_s: int = 300, allow_retry: bool = False):
            self.created_specs.append(runtime_spec)
            self.live[diag_runtime.name] = diag_runtime
            return diag_runtime

        def delete_runtime(self, runtime_name: str, timeout_s: int = 60) -> bool:
            self.deleted_names.append(runtime_name)
            self.live.pop(runtime_name, None)
            return True

    class FakeDiagJupyter:
        def __init__(self) -> None:
            self.remote_files: dict[str, str] = {}

        def create_kernel(self, name: str = "python3") -> str:
            return "k-cpu-diag"

        def delete_kernel(self, kernel_id: str) -> None:
            pass

        def execute(self, kernel_id: str, code: str, **_kw) -> ExecutionResult:
            # Execute the generated probe snippets cleanly inside an isolated tmp cwd namespace
            import io
            from contextlib import redirect_stdout
            import os

            buf = io.StringIO()
            old_cwd = os.getcwd()
            os.chdir(tmp_path)
            try:
                with redirect_stdout(buf):
                    exec(compile(code, "<diag_probe>", "exec"), {})
            finally:
                os.chdir(old_cwd)
            out = buf.getvalue()
            return ExecutionResult(
                stdout=out,
                stderr="",
                status="ok",
                iopub_msg_count=3,
                shell_msg_count=1,
                kernel_ready_verified=True,
            )

        def read_remote_text(self, remote_path: str, timeout_s: int = 30) -> str:
            return (tmp_path / remote_path).read_text(encoding="utf-8")

        def read_remote_json(self, remote_path: str, timeout_s: int = 30) -> dict[str, Any]:
            return json.loads((tmp_path / remote_path).read_text(encoding="utf-8"))

    fake_api = FakeApi()
    fake_jup = FakeDiagJupyter()
    cfg = ColabRenderConfig(
        state_dir=tmp_path / "state",
        outputs_dir=tmp_path / "outputs",
        secrets_dir=tmp_path / "secrets",
        access_token_file=tok_file,
    )
    runner = ColabDiagnosticRunner(
        config=cfg,
        token_manager=FakeMgr(),  # type: ignore[arg-type]
        colab_api=fake_api,  # type: ignore[arg-type]
        jupyter_factory=lambda _rt, _api: fake_jup,  # type: ignore[return-value]
    )

    report = runner.run(
        cpu_only=True,
        probes=list(DIAGNOSTIC_PROBES),
        timeout_s=120,
        heartbeat_seconds=1,
        heartbeat_interval=1,
        wipe_ephemeral_token=True,
    )
    assert report["status"] == "PASSED"
    assert report["cpu_only"] is True
    assert fake_api.created_specs == [{"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"}]
    assert fake_api.deleted_names == [diag_runtime.name]
    assert preexisting_cpu.name in fake_api.live
    assert report["runtime_deleted_verified"] is True
    assert report["ephemeral_token_wiped"] is True
    assert not tok_file.exists()
    for probe in DIAGNOSTIC_PROBES:
        assert report["probes"][probe]["passed"] is True


def test_cli_diagnose_dry_run(capsys: pytest.CaptureFixture[str]):
    rc = cli.main(["diagnose", "--dry-run"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["mode"] == "dry-run"
    assert payload["cpu_only"] is True
    assert payload["runtime_spec"] == {"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"}
    assert payload["live_api_calls"] == 0
    assert payload["probes"] == list(DIAGNOSTIC_PROBES)
