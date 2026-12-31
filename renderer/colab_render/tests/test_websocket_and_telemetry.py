"""Regression tests for 90s+ WebSocket silence, connection errors, heartbeats, and GPU telemetry."""

from __future__ import annotations

import json
import urllib.parse

import pytest
import websockets.exceptions
from websockets.frames import Close

from colab_render.colab_api import ConnectionInfo
from colab_render.jupyter_client import ColabJupyterClient, JupyterExecutionError
from colab_render.remote_worker import (
    build_remote_worker_script,
    parse_nvidia_smi_telemetry_line,
    summarize_gpu_telemetry,
)


def test_websocket_survives_120s_silence_within_600s_budget(monkeypatch: pytest.MonkeyPatch):
    """Simulate 4x30s=120s (>90s) of WebSocket silence before remote job completes without manual ping."""
    fake_now = [1000.0]
    monkeypatch.setattr("colab_render.jupyter_client.time.monotonic", lambda: fake_now[0])

    sent_msgs: list[dict] = []
    connect_calls: list[tuple[str, dict]] = []
    recv_calls = [0]
    streamed: list[str] = []

    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, raw: str) -> None:
            sent_msgs.append(json.loads(raw))

        async def ping(self):
            raise AssertionError("manual ws.ping() must not be called")

        async def recv(self) -> str:
            last = sent_msgs[-1]
            if last["header"]["msg_type"] == "kernel_info_request":
                return json.dumps({
                    "channel": "shell",
                    "header": {"msg_id": "ki-rep", "msg_type": "kernel_info_reply", "version": "5.3"},
                    "parent_header": {"msg_id": last["header"]["msg_id"]},
                    "metadata": {},
                    "content": {"status": "ok", "protocol_version": "5.3"},
                })

            recv_calls[0] += 1
            idx = recv_calls[0]
            if idx <= 4:
                # 4 cycles of 30s silence = 120s (>90s)
                fake_now[0] += 30.0
                raise TimeoutError("simulated recv silence")
            mid = last["header"]["msg_id"]
            if idx == 5:
                return json.dumps({
                    "channel": "iopub",
                    "header": {"msg_id": "s1", "msg_type": "stream", "version": "5.3"},
                    "parent_header": {"msg_id": mid},
                    "content": {"name": "stdout", "text": "render ok token=ya29.secret123\n"},
                })
            if idx == 6:
                return json.dumps({
                    "channel": "shell",
                    "header": {"msg_id": "r1", "msg_type": "execute_reply", "version": "5.3"},
                    "parent_header": {"msg_id": mid},
                    "content": {"status": "ok"},
                })
            return json.dumps({
                "channel": "iopub",
                "header": {"msg_id": "st1", "msg_type": "status", "version": "5.3"},
                "parent_header": {"msg_id": mid},
                "content": {"execution_state": "idle"},
            })

    def fake_connect(url, **kw):
        connect_calls.append((url, kw))
        return FakeWS()

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", fake_connect)

    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    res = client.execute(
        kernel_id="k-silence",
        code="print('hi')",
        timeout_s=600,
        recv_poll_s=15.0,
        on_stdout=streamed.append,
    )
    assert res.status == "ok"
    assert res.kernel_ready_verified is True
    assert res.iopub_msg_count == 2
    assert res.shell_msg_count == 1
    assert "ya29." not in res.stdout
    assert "<REDACTED>" in res.stdout
    assert len(streamed) == 1

    # Verify wire contract parameters on websockets.connect & execute_request
    ws_url, ws_kw = connect_calls[0]
    parsed = urllib.parse.urlparse(ws_url)
    qs = urllib.parse.parse_qs(parsed.query)
    assert ws_kw["subprotocols"] is None
    assert ws_kw["ping_interval"] == 30.0
    assert ws_kw["ping_timeout"] == 60.0
    assert ws_kw["additional_headers"]["X-Colab-Runtime-Proxy-Token"] == "ptok"
    assert ws_kw["additional_headers"]["X-Colab-Client-Agent"] == "colab-cli"
    assert qs["colab-runtime-proxy-token"] == ["ptok"]
    assert qs["session_id"][0] == sent_msgs[1]["header"]["session"]


def test_websocket_raises_timeout_when_overall_deadline_exceeded(monkeypatch: pytest.MonkeyPatch):
    fake_now = [1000.0]
    monkeypatch.setattr("colab_render.jupyter_client.time.monotonic", lambda: fake_now[0])
    sent_msgs: list[dict] = []

    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, raw: str) -> None:
            sent_msgs.append(json.loads(raw))

        async def ping(self):
            raise AssertionError("manual ws.ping() must not be called")

        async def recv(self) -> str:
            last = sent_msgs[-1]
            if last["header"]["msg_type"] == "kernel_info_request":
                return json.dumps({
                    "header": {"msg_type": "kernel_info_reply"},
                    "parent_header": {"msg_id": last["header"]["msg_id"]},
                    "content": {"status": "ok"},
                })
            fake_now[0] += 350.0
            raise TimeoutError("silence past 600s deadline")

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", lambda *a, **kw: FakeWS())
    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    with pytest.raises(TimeoutError, match="overall budget"):
        client.execute(kernel_id="k-exp", code="pass", timeout_s=600, recv_poll_s=15.0)


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: websockets.exceptions.ConnectionClosedError(Close(1006, "abnormal closure"), None),
        lambda: ConnectionResetError("Connection reset by peer"),
    ],
)
def test_genuine_connection_failures_raise_jupyter_execution_error(monkeypatch: pytest.MonkeyPatch, exc_factory):
    class FakeWS:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def send(self, _raw: str) -> None:
            pass

        async def recv(self) -> str:
            raise exc_factory()

    monkeypatch.setattr("colab_render.jupyter_client.websockets.connect", lambda *a, **kw: FakeWS())
    client = ColabJupyterClient(connection=ConnectionInfo(url="https://mock.colab.dev", token="ptok"))
    with pytest.raises(JupyterExecutionError, match="WebSocket connection"):
        client.execute(kernel_id="k-drop", code="pass", timeout_s=600)


def test_gpu_telemetry_parsing_and_summary():
    s1 = parse_nvidia_smi_telemetry_line("40, 18, 1024, 15360, 52")
    s2 = parse_nvidia_smi_telemetry_line("80, 32, 2048, 15360, 60")
    s_na = parse_nvidia_smi_telemetry_line("50, [N/A], 1500, 15360, 55")
    assert s1 is not None and s2 is not None and s_na is not None
    assert "mem_util_pct" not in s_na

    summary = summarize_gpu_telemetry([s1, s2, s_na])
    assert summary["sample_count"] == 3
    assert summary["gpu_util_pct_avg"] == round((40 + 80 + 50) / 3, 2)
    assert summary["gpu_util_pct_max"] == 80.0
    assert summary["vram_used_mib_max"] == 2048.0
    assert summary["vram_total_mib"] == 15360.0
    assert summary["gpu_temp_c_max"] == 60.0
    assert summarize_gpu_telemetry([]) == {"sample_count": 0}


def test_remote_worker_contains_heartbeat_streaming_markers_and_watchdogs():
    script = build_remote_worker_script(
        job_id="p31-test",
        transfer_mode="jupyter",
        expected_frames=125,
        max_job_seconds=580,
        retrieval_timeout_s=120,
        heartbeat_interval_s=10,
    )
    compile(script, "<p31_worker>", "exec")
    for required in (
        "heartbeat_loop",
        "[HEARTBEAT]",
        '"heartbeat_interval_s": 10',
        "worker_status.json",
        "write_worker_status",
        "DEPENDENCY_INSTALL",
        "EGL_INIT",
        "INPUT_TRANSFER",
        "RENDER",
        "ENCODE_MUX",
        "QC_VERIFY",
        "OUTPUT_TRANSFER",
        "CLEANUP",
        "sample_gpu_telemetry_once",
        "gpu_telemetry",
        "watchdog_timeout",
        "retrieval_timeout_unassign",
        "sanitize(",
    ):
        assert required in script
