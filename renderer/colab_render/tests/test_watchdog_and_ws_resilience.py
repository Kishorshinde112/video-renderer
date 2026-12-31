"""Regression tests for watchdog host_pid preservation and Jupyter WS reconnect/REST fallback."""
from __future__ import annotations

import json
import os
from pathlib import Path
from unittest.mock import patch

import pytest
import websockets.exceptions

from types import SimpleNamespace
from colab_render.colab_api import ConnectionInfo
from colab_render.config import ColabRenderConfig
from colab_render.jupyter_client import ColabJupyterClient, JupyterExecutionError
from colab_render.orchestrator import ColabRenderOrchestrator, _is_colab_pid_alive
from colab_render.state import JobRecord, JobStore
from colab_render.colab_api import OwnedRuntimeRegistry


class _FakeApi:
    def __init__(self, live_names: list[str]) -> None:
        self._live = list(live_names)
        self.deleted: list[str] = []

    def list_runtimes(self) -> list[ColabRuntime]:
        return [
            SimpleNamespace(name=n)
            for n in self._live
        ]

    def delete_runtime(self, name: str, timeout_s: int = 60) -> bool:
        self.deleted.append(name)
        self._live = [x for x in self._live if x != name]
        return True


def test_recover_jobs_preserves_alive_host_pid_and_reaps_dead_orphan(tmp_path: Path) -> None:
    cfg = ColabRenderConfig(state_dir=tmp_path / "state", outputs_dir=tmp_path / "out", secrets_dir=tmp_path / "sec")
    cfg.ensure_dirs()
    api = _FakeApi(["runtimes/r-alive", "runtimes/r-dead"])
    store = JobStore(cfg.jobs_dir)
    reg = OwnedRuntimeRegistry(cfg.owned_runtimes_path)
    reg.register("runtimes/r-alive", "v4-alive", "T4")
    reg.register("runtimes/r-dead", "v4-dead", "T4")

    store.save(JobRecord(
        job_id="v4-alive", board_path="b.json", gpu="T4", high_mem=False, transfer_mode="jupyter",
        status="RUNNING", runtime_name="runtimes/r-alive", metrics={"host_pid": os.getpid()},
    ))
    store.save(JobRecord(
        job_id="v4-dead", board_path="b.json", gpu="T4", high_mem=False, transfer_mode="jupyter",
        status="RUNNING", runtime_name="runtimes/r-dead", metrics={"host_pid": 99999999},
    ))

    orch = ColabRenderOrchestrator(config=cfg, colab_api=api, token_manager=None)
    res = orch.recover_jobs(reap_only=False)

    assert "v4-alive" in res["active_jobs_preserved"]
    assert "runtimes/r-alive" not in api.deleted
    assert store.load("v4-alive").status == "RUNNING"
    assert "runtimes/r-dead" in api.deleted
    assert store.load("v4-dead").status == "FAILED"
    assert _is_colab_pid_alive(os.getpid()) is True
    assert _is_colab_pid_alive(99999999) is False


class _FakeWsDropOnce:
    def __init__(self, drop_first: bool, sent_ref: list[dict], msg_id_ref: list[str]) -> None:
        self.drop_first = drop_first
        self.sent_ref = sent_ref
        self.msg_id_ref = msg_id_ref
        self.step = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    async def send(self, raw: str) -> None:
        msg = json.loads(raw)
        self.sent_ref.append(msg)
        if msg["header"]["msg_type"] == "execute_request":
            self.msg_id_ref.append(msg["header"]["msg_id"])

    async def recv(self) -> str:
        self.step += 1
        if self.drop_first:
            if self.step == 1:
                raise websockets.exceptions.ConnectionClosedError(None, None)
        if not self.msg_id_ref:
            raise AssertionError("no execute_request msg_id")
        pid = self.msg_id_ref[0]
        if self.step == 1:
            return json.dumps({"channel": "iopub", "header": {"msg_type": "stream"}, "parent_header": {"msg_id": pid}, "content": {"name": "stdout", "text": "RESUMED_OK"}})
        if self.step == 2:
            return json.dumps({"channel": "shell", "header": {"msg_type": "execute_reply"}, "parent_header": {"msg_id": pid}, "content": {"status": "ok"}})
        return json.dumps({"channel": "iopub", "header": {"msg_type": "status"}, "parent_header": {"msg_id": pid}, "content": {"execution_state": "idle"}})


def test_ws_reconnect_without_resending_execute_request() -> None:
    conn = ConnectionInfo(url="https://example.colab.dev", token="tok")
    client = ColabJupyterClient(conn)
    sent: list[dict] = []
    msg_ids: list[str] = []
    calls = {"n": 0}

    def fake_connect(*_args, **_kwargs):
        calls["n"] += 1
        return _FakeWsDropOnce(drop_first=(calls["n"] == 1), sent_ref=sent, msg_id_ref=msg_ids)

    with patch("colab_render.jupyter_client.websockets.connect", side_effect=fake_connect),          patch.object(client, "get_kernel", return_value={"execution_state": "busy"}),          patch.object(client, "read_remote_json", return_value={"state": "RUNNING", "stage": "RENDER"}):
        res = client.execute("k1", "print(1)", timeout_s=30, wait_for_ready=False, status_remote_path="v4_job_x/out/worker_status.json")

    assert res.status == "ok"
    assert res.ws_reconnect_count == 1
    assert "RESUMED_OK" in res.stdout
    assert sum(1 for m in sent if m["header"]["msg_type"] == "execute_request") == 1


def test_ws_drop_with_404_kernel_fails_fast() -> None:
    conn = ConnectionInfo(url="https://example.colab.dev", token="tok")
    client = ColabJupyterClient(conn)
    sent: list[dict] = []
    msg_ids: list[str] = []

    def fake_connect(*_args, **_kwargs):
        return _FakeWsDropOnce(drop_first=True, sent_ref=sent, msg_id_ref=msg_ids)

    with patch("colab_render.jupyter_client.websockets.connect", side_effect=fake_connect),          patch.object(client, "get_kernel", side_effect=JupyterExecutionError("Jupyter GET /api/kernels/k1 HTTP 404: not found")):
        with pytest.raises(JupyterExecutionError, match="HTTP 404"):
            client.execute("k1", "print(1)", timeout_s=30, wait_for_ready=False)


def test_ws_drop_completes_via_rest_worker_status() -> None:
    conn = ConnectionInfo(url="https://example.colab.dev", token="tok")
    client = ColabJupyterClient(conn)
    sent: list[dict] = []
    msg_ids: list[str] = []

    def fake_connect(*_args, **_kwargs):
        return _FakeWsDropOnce(drop_first=True, sent_ref=sent, msg_id_ref=msg_ids)

    with patch("colab_render.jupyter_client.websockets.connect", side_effect=fake_connect),          patch.object(client, "get_kernel", return_value={"execution_state": "idle"}),          patch.object(client, "read_remote_json", return_value={"state": "COMPLETED", "detail": "done"}):
        res = client.execute("k1", "print(1)", timeout_s=30, wait_for_ready=False, status_remote_path="v4_job_x/out/worker_status.json")

    assert res.status == "ok"
    assert res.ws_reconnect_count == 0
