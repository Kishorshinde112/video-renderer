"""Headless Jupyter Server REST & WebSocket client using Colab ConnectionInfo."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import json
import time
import urllib.parse
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import requests
import websockets
import websockets.exceptions

from colab_render.colab_api import ConnectionInfo
from colab_render.credentials import redact_text

DEFAULT_CLIENT_AGENT = "colab-cli"
KERNEL_GONE_STATES = frozenset({"dead", "restarting"})


class JupyterExecutionError(RuntimeError):
    """Raised when Jupyter API communication or remote code execution fails."""


@dataclass
class ExecutionResult:
    stdout: str
    stderr: str
    status: str
    error_name: str | None = None
    error_value: str | None = None
    traceback: list[str] | None = None
    iopub_msg_count: int = 0
    shell_msg_count: int = 0
    kernel_ready_verified: bool = False
    session_id: str | None = None
    msg_id: str | None = None
    ws_reconnect_count: int = 0


def build_jupyter_message(
    msg_type: str,
    content: dict[str, Any] | None,
    session_id: str,
    channel: str = "shell",
    username: str = "colab_render",
    msg_id: str | None = None,
) -> dict[str, Any]:
    """Construct a compliant Jupyter Messaging Protocol v5.3 message envelope."""
    ts_utc = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    return {
        "channel": channel,
        "header": {
            "msg_id": msg_id or uuid.uuid4().hex,
            "username": username,
            "session": session_id,
            "date": ts_utc,
            "msg_type": msg_type,
            "version": "5.3",
        },
        "parent_header": {},
        "metadata": {},
        "content": dict(content or {}),
        "buffers": [],
    }


def extract_msg_type(msg: dict[str, Any]) -> str | None:
    """Resolve msg_type from canonical header['msg_type'] with top-level fallback."""
    header = msg.get("header")
    if isinstance(header, dict) and header.get("msg_type"):
        return str(header["msg_type"])
    top = msg.get("msg_type")
    return str(top) if top else None


def deserialize_ws_message(raw: str | bytes | bytearray) -> dict[str, Any]:
    """Decode Jupyter WebSocket text JSON or binary default-subprotocol frames."""
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except Exception as exc:
            raise JupyterExecutionError(
                f"Malformed Jupyter WebSocket text frame: {redact_text(str(exc))}"
            ) from exc
        if not isinstance(parsed, dict):
            raise JupyterExecutionError("Jupyter WebSocket message must be a JSON object")
        return parsed

    if isinstance(raw, (bytes, bytearray)):
        buf = bytes(raw)
        if len(buf) >= 8:
            nbufs = int.from_bytes(buf[:4], byteorder="big")
            header_end = 4 * (nbufs + 1)
            if 2 <= nbufs <= 1024 and header_end <= len(buf):
                offsets = [
                    int.from_bytes(buf[4 * (i + 1) : 4 * (i + 2)], byteorder="big")
                    for i in range(nbufs)
                ]
                json_start = offsets[0]
                json_stop = offsets[1]
                if not (0 <= json_start <= json_stop <= len(buf)):
                    raise JupyterExecutionError("Invalid binary Jupyter WebSocket JSON offsets")
                try:
                    msg = json.loads(buf[json_start:json_stop].decode("utf-8"))
                except Exception as exc:
                    raise JupyterExecutionError(
                        f"Malformed binary Jupyter WebSocket JSON payload: {redact_text(str(exc))}"
                    ) from exc
                if not isinstance(msg, dict):
                    raise JupyterExecutionError("Binary Jupyter WebSocket JSON payload must be an object")
                extra_buffers: list[bytes] = []
                for i in range(1, nbufs):
                    start = offsets[i]
                    stop = offsets[i + 1] if (i + 1) < len(offsets) else len(buf)
                    if not (0 <= start <= stop <= len(buf)):
                        raise JupyterExecutionError(f"Invalid binary Jupyter buffer offsets at chunk {i}")
                    extra_buffers.append(buf[start:stop])
                msg["buffers"] = extra_buffers
                return msg
        try:
            parsed = json.loads(buf.decode("utf-8"))
        except Exception as exc:
            raise JupyterExecutionError(
                f"Malformed Jupyter WebSocket binary frame: {redact_text(str(exc))}"
            ) from exc
        if not isinstance(parsed, dict):
            raise JupyterExecutionError("Jupyter WebSocket message must be a JSON object")
        return parsed

    raise JupyterExecutionError(f"Unsupported Jupyter WebSocket frame type: {type(raw).__name__}")


def build_channels_ws_url(
    base_url: str,
    kernel_id: str,
    session_id: str,
    proxy_token: str | None = None,
) -> str:
    """Build /api/kernels/{id}/channels WebSocket URL matching Colab proxy & Jupyter server contracts."""
    ws_base = base_url.rstrip("/").replace("https://", "wss://").replace("http://", "ws://")
    params: dict[str, str] = {"session_id": session_id}
    if proxy_token:
        params["colab-runtime-proxy-token"] = proxy_token
    query = urllib.parse.urlencode(params)
    return f"{ws_base}/api/kernels/{urllib.parse.quote(kernel_id)}/channels?{query}"


class ColabJupyterClient:
    """Talks directly to a Colab runtime's Jupyter server using X-Colab-Runtime-Proxy-Token."""

    def __init__(
        self,
        connection: ConnectionInfo,
        refresh_connection_fn: Callable[[], ConnectionInfo] | None = None,
        session: requests.Session | None = None,
        client_agent: str = DEFAULT_CLIENT_AGENT,
    ) -> None:
        self.connection = connection
        self.refresh_connection_fn = refresh_connection_fn
        self.session = session or requests.Session()
        self.client_agent = client_agent

    def _headers(self) -> dict[str, str]:
        return {
            "X-Colab-Runtime-Proxy-Token": self.connection.token,
            "X-Colab-Client-Agent": self.client_agent,
            "Accept": "application/json",
        }

    def refresh_proxy_token(self) -> ConnectionInfo:
        if self.refresh_connection_fn is None:
            return self.connection
        self.connection = self.refresh_connection_fn()
        return self.connection

    def _request(
        self,
        method: str,
        path: str,
        json_body: dict[str, Any] | None = None,
        timeout_s: int = 30,
        allow_conflict: bool = False,
    ) -> dict[str, Any]:
        url = f"{self.connection.url}/{path.lstrip('/')}"
        for attempt in range(2):
            headers = self._headers()
            if json_body is not None:
                headers["Content-Type"] = "application/json"
            try:
                resp = self.session.request(
                    method=method,
                    url=url,
                    headers=headers,
                    json=json_body,
                    timeout=timeout_s,
                )
            except requests.Timeout as exc:
                stage = "kernel" if path.startswith("/api/kernels") else "contents"
                raise JupyterExecutionError(f"Jupyter {method} {stage} timed out after {timeout_s}s") from exc
            if resp.status_code in (401, 403) and attempt == 0 and self.refresh_connection_fn:
                self.refresh_proxy_token()
                continue
            if allow_conflict and resp.status_code == 409:
                return {}
            if resp.status_code >= 400:
                raise JupyterExecutionError(
                    f"Jupyter {method} {path} HTTP {resp.status_code}: {redact_text(resp.text[:400])}"
                )
            return resp.json() if resp.text.strip() else {}
        raise JupyterExecutionError(f"Jupyter {method} {path} failed authentication")

    def create_kernel(self, name: str = "python3") -> str:
        data = self._request("POST", "/api/kernels", json_body={"name": name}, timeout_s=90)
        kernel_id = data.get("id")
        if not kernel_id:
            raise JupyterExecutionError(f"Jupyter create_kernel returned no id: {data}")
        return str(kernel_id)

    def get_kernel(self, kernel_id: str, timeout_s: int = 30) -> dict[str, Any]:
        """Fetch live kernel metadata/execution_state via Jupyter REST API."""
        return self._request(
            "GET",
            f"/api/kernels/{urllib.parse.quote(kernel_id)}",
            timeout_s=timeout_s,
        )

    def delete_kernel(self, kernel_id: str) -> None:
        try:
            self._request("DELETE", f"/api/kernels/{urllib.parse.quote(kernel_id)}")
        except Exception:
            pass

    def ensure_directory(self, remote_dir: str) -> None:
        """Create parent directories sequentially via Jupyter Contents API."""
        parts = [p for p in remote_dir.strip("/").split("/") if p]
        current = ""
        for part in parts:
            current = f"{current}/{part}" if current else part
            encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in current.split("/"))
            self._request(
                "PUT",
                f"/api/contents/{encoded}",
                json_body={"type": "directory"},
                timeout_s=90, allow_conflict=True,
            )

    def upload_file(self, local_path: Path, remote_path: str) -> None:
        clean_remote = remote_path.lstrip("/")
        if "/" in clean_remote:
            parent_dir = clean_remote.rsplit("/", 1)[0]
            self.ensure_directory(parent_dir)
        raw = local_path.read_bytes()
        b64 = base64.b64encode(raw).decode("ascii")
        encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in clean_remote.split("/"))
        self._request(
            "PUT",
            f"/api/contents/{encoded}",
            json_body={
                "type": "file",
                "format": "base64",
                "content": b64,
            },
            timeout_s=120,
        )

    def download_file(self, remote_path: str, local_path: Path) -> None:
        clean_remote = remote_path.lstrip("/")
        encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in clean_remote.split("/"))
        data = self._request(
            "GET",
            f"/api/contents/{encoded}?content=1&format=base64",
            timeout_s=180,
        )
        content = data.get("content")
        if content is None:
            raise JupyterExecutionError(f"Remote file {remote_path} had no content")
        fmt = data.get("format")
        if fmt == "base64":
            raw = base64.b64decode(content)
        else:
            raw = str(content).encode("utf-8")
        local_path.parent.mkdir(parents=True, exist_ok=True)
        local_path.write_bytes(raw)

    def read_remote_text(self, remote_path: str, timeout_s: int = 30) -> str:
        """Read a UTF-8 text file via Jupyter Contents REST API without local disk side-effects."""
        clean_remote = remote_path.lstrip("/")
        encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in clean_remote.split("/"))
        data = self._request(
            "GET",
            f"/api/contents/{encoded}?content=1",
            timeout_s=timeout_s,
        )
        content = data.get("content")
        if content is None:
            raise JupyterExecutionError(f"Remote file {remote_path} had no content")
        fmt = data.get("format")
        if fmt == "base64":
            return base64.b64decode(content).decode("utf-8")
        if fmt == "json" and isinstance(content, (dict, list)):
            return json.dumps(content)
        return str(content)

    def read_remote_json(self, remote_path: str, timeout_s: int = 30) -> dict[str, Any]:
        """Read and parse a JSON object file via Jupyter Contents REST API."""
        clean_remote = remote_path.lstrip("/")
        encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in clean_remote.split("/"))
        data = self._request(
            "GET",
            f"/api/contents/{encoded}?content=1",
            timeout_s=timeout_s,
        )
        content = data.get("content")
        if content is None:
            raise JupyterExecutionError(f"Remote JSON file {remote_path} had no content")
        fmt = data.get("format")
        if fmt == "json" and isinstance(content, dict):
            return content
        if fmt == "base64":
            text = base64.b64decode(content).decode("utf-8")
        else:
            text = str(content)
        try:
            parsed = json.loads(text)
        except Exception as exc:
            raise JupyterExecutionError(
                f"Remote JSON file {remote_path} is invalid JSON: {redact_text(str(exc))}"
            ) from exc
        if not isinstance(parsed, dict):
            raise JupyterExecutionError(f"Remote JSON file {remote_path} must decode to a JSON object")
        return parsed

    def execute(
        self,
        kernel_id: str,
        code: str,
        timeout_s: int = 3600,
        on_stdout: Callable[[str], None] | None = None,
        on_stderr: Callable[[str], None] | None = None,
        recv_poll_s: float = 5.0,
        wait_for_ready: bool = True,
        ready_timeout_s: float = 15.0,
        ping_interval: float | None = 30.0,
        ping_timeout: float | None = 60.0,
        session_id: str | None = None,
        status_remote_path: str | None = None,
        max_ws_reconnects: int = 5,
    ) -> ExecutionResult:
        return asyncio.run(
            self._execute_async(
                kernel_id=kernel_id,
                code=code,
                timeout_s=timeout_s,
                on_stdout=on_stdout,
                on_stderr=on_stderr,
                recv_poll_s=recv_poll_s,
                wait_for_ready=wait_for_ready,
                ready_timeout_s=ready_timeout_s,
                ping_interval=ping_interval,
                ping_timeout=ping_timeout,
                session_id=session_id,
                status_remote_path=status_remote_path,
                max_ws_reconnects=max_ws_reconnects,
            )
        )

    async def _recv_next(
        self,
        ws: Any,
        deadline: float,
        poll_s: float,
        overall_timeout_s: int,
    ) -> str | bytes | None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"Jupyter execution exceeded overall budget ({overall_timeout_s}s)"
            )
        try:
            return await asyncio.wait_for(
                ws.recv(),
                timeout=min(remaining, poll_s),
            )
        except TimeoutError:
            if deadline - time.monotonic() <= 0:
                raise TimeoutError(
                    f"Jupyter execution exceeded overall budget ({overall_timeout_s}s)"
                )
            return None
        except (websockets.exceptions.WebSocketException, ConnectionError, OSError) as exc:
            raise JupyterExecutionError(
                f"Jupyter WebSocket connection failed: {redact_text(str(exc))}"
            ) from exc

    async def _wait_for_kernel_ready(
        self,
        ws: Any,
        session_id: str,
        deadline: float,
        ready_timeout_s: float,
        poll_s: float,
        overall_timeout_s: int,
    ) -> bool:
        info_msg = build_jupyter_message(
            msg_type="kernel_info_request",
            content={},
            session_id=session_id,
            channel="shell",
        )
        info_msg_id = info_msg["header"]["msg_id"]
        await ws.send(json.dumps(info_msg))

        ready_deadline = min(deadline, time.monotonic() + ready_timeout_s)
        while True:
            now = time.monotonic()
            if now >= deadline:
                raise TimeoutError(
                    f"Jupyter execution exceeded overall budget ({overall_timeout_s}s)"
                )
            if now >= ready_deadline:
                raise JupyterExecutionError(
                    f"Kernel did not respond to kernel_info_request within {ready_timeout_s}s"
                )
            slice_poll = min(poll_s, max(0.01, ready_deadline - now))
            raw = await self._recv_next(ws, deadline, slice_poll, overall_timeout_s)
            if raw is None:
                continue
            msg = deserialize_ws_message(raw)
            msg_type = extract_msg_type(msg)
            content = msg.get("content") or {}
            if msg_type == "status" and content.get("execution_state") in KERNEL_GONE_STATES:
                raise JupyterExecutionError(
                    f"Kernel became {content.get('execution_state')} during readiness handshake"
                )
            parent_id = (msg.get("parent_header") or {}).get("msg_id")
            if parent_id == info_msg_id and msg_type == "kernel_info_reply":
                return True

    def _probe_rest_completion(
        self,
        kernel_id: str,
        status_remote_path: str | None,
    ) -> tuple[str | None, str | None]:
        """Return (terminal_state, detail) if kernel is gone or remote worker_status is terminal."""
        k_state = None
        try:
            k_info = self.get_kernel(kernel_id, timeout_s=15)
            k_state = str(k_info.get("execution_state") or "").lower()
        except Exception as exc:
            msg = str(exc)
            if "HTTP 404" in msg or "404" in msg:
                return ("KERNEL_GONE", f"Kernel {kernel_id} disappeared (HTTP 404): {redact_text(msg)}")
        if k_state in KERNEL_GONE_STATES:
            return ("KERNEL_GONE", f"Kernel became {k_state}")
        if status_remote_path:
            try:
                ws_data = self.read_remote_json(status_remote_path, timeout_s=15)
                w_state = str(ws_data.get("state") or "").upper()
                detail = redact_text(str(ws_data.get("detail") or ""))
                if w_state == "COMPLETED" and (k_state in (None, "", "idle")):
                    return ("COMPLETED", detail or "Worker reported COMPLETED via REST")
                if w_state == "FAILED":
                    return ("FAILED", detail or "Worker reported FAILED via REST")
            except Exception:
                pass
        return (None, None)

    async def _execute_async(
        self,
        kernel_id: str,
        code: str,
        timeout_s: int,
        on_stdout: Callable[[str], None] | None,
        on_stderr: Callable[[str], None] | None,
        recv_poll_s: float = 5.0,
        wait_for_ready: bool = True,
        ready_timeout_s: float = 15.0,
        ping_interval: float | None = 30.0,
        ping_timeout: float | None = 60.0,
        session_id: str | None = None,
        status_remote_path: str | None = None,
        max_ws_reconnects: int = 5,
    ) -> ExecutionResult:
        eff_session_id = session_id or uuid.uuid4().hex
        ws_url = build_channels_ws_url(
            base_url=self.connection.url,
            kernel_id=kernel_id,
            session_id=eff_session_id,
            proxy_token=self.connection.token,
        )
        execute_request = build_jupyter_message(
            msg_type="execute_request",
            content={
                "code": code,
                "silent": False,
                "store_history": False,
                "user_expressions": {},
                "allow_stdin": False,
                "stop_on_error": True,
            },
            session_id=eff_session_id,
            channel="shell",
        )
        msg_id = execute_request["header"]["msg_id"]

        stdout_chunks: list[str] = []
        stderr_chunks: list[str] = []
        err_name: str | None = None
        err_val: str | None = None
        err_tb: list[str] | None = None
        reply_status = "ok"
        got_reply = False
        got_idle = False
        request_sent = False
        iopub_msg_count = 0
        shell_msg_count = 0
        kernel_ready_verified = False
        ws_reconnect_count = 0
        deadline = time.monotonic() + timeout_s
        last_rest_poll = time.monotonic()
        backoffs = (2.0, 4.0, 8.0, 10.0, 10.0)

        headers = {
            "X-Colab-Runtime-Proxy-Token": self.connection.token,
            "X-Colab-Client-Agent": self.client_agent,
        }

        while not (got_reply and got_idle):
            try:
                async with websockets.connect(
                    ws_url,
                    additional_headers=headers,
                    subprotocols=None,
                    max_size=16 * 1024 * 1024,
                    ping_interval=ping_interval,
                    ping_timeout=ping_timeout,
                ) as ws:
                    if not request_sent:
                        if wait_for_ready:
                            kernel_ready_verified = await self._wait_for_kernel_ready(
                                ws=ws,
                                session_id=eff_session_id,
                                deadline=deadline,
                                ready_timeout_s=ready_timeout_s,
                                poll_s=recv_poll_s,
                                overall_timeout_s=timeout_s,
                            )
                        await ws.send(json.dumps(execute_request))
                        request_sent = True

                    while not (got_reply and got_idle):
                        raw = await self._recv_next(ws, deadline, recv_poll_s, timeout_s)
                        if raw is None:
                            # Periodically verify completion via REST in case a WS reply was dropped across reconnects
                            if ws_reconnect_count > 0 and (time.monotonic() - last_rest_poll) >= 10.0:
                                last_rest_poll = time.monotonic()
                                term, detail = self._probe_rest_completion(kernel_id, status_remote_path)
                                if term == "COMPLETED":
                                    got_reply = True
                                    got_idle = True
                                    break
                                if term == "FAILED":
                                    reply_status = "error"
                                    err_name = err_name or "RemoteWorkerError"
                                    err_val = err_val or detail
                                    got_reply = True
                                    got_idle = True
                                    break
                                if term == "KERNEL_GONE":
                                    raise JupyterExecutionError(detail or "Kernel disappeared")
                            continue

                        msg = deserialize_ws_message(raw)
                        msg_type = extract_msg_type(msg)
                        channel = msg.get("channel")
                        content = msg.get("content") or {}

                        if msg_type == "status" and content.get("execution_state") in KERNEL_GONE_STATES:
                            raise JupyterExecutionError(
                                f"Kernel became {content.get('execution_state')} before execution finished"
                            )

                        parent_id = (msg.get("parent_header") or {}).get("msg_id")
                        if parent_id != msg_id:
                            continue

                        if channel == "shell" or (channel is None and msg_type == "execute_reply"):
                            shell_msg_count += 1
                        else:
                            iopub_msg_count += 1

                        if msg_type == "stream":
                            text = redact_text(str(content.get("text", "")))
                            if content.get("name") == "stderr":
                                stderr_chunks.append(text)
                                if on_stderr:
                                    on_stderr(text)
                            else:
                                stdout_chunks.append(text)
                                if on_stdout:
                                    on_stdout(text)
                        elif msg_type == "error":
                            reply_status = "error"
                            err_name = content.get("ename")
                            err_val = redact_text(str(content.get("evalue", "")))
                            err_tb = [
                                redact_text(str(line)) for line in (content.get("traceback") or [])
                            ]
                        elif msg_type == "execute_reply":
                            got_reply = True
                            if content.get("status") == "error":
                                reply_status = "error"
                                err_name = err_name or content.get("ename")
                                err_val = err_val or redact_text(str(content.get("evalue", "")))
                                err_tb = err_tb or [
                                    redact_text(str(line)) for line in (content.get("traceback") or [])
                                ]
                        elif msg_type == "status" and content.get("execution_state") == "idle":
                            got_idle = True
            except TimeoutError:
                raise
            except (JupyterExecutionError, websockets.exceptions.WebSocketException, ConnectionError, OSError) as exc:
                err_txt = str(exc)
                is_ws_drop = (
                    isinstance(exc, (websockets.exceptions.WebSocketException, ConnectionError, OSError))
                    or "Jupyter WebSocket connection failed" in err_txt
                    or "Jupyter WebSocket connection error" in err_txt
                )
                if not request_sent or not is_ws_drop:
                    if isinstance(exc, JupyterExecutionError):
                        raise
                    raise JupyterExecutionError(
                        f"Jupyter WebSocket connection error: {redact_text(err_txt)}"
                    ) from exc

                # Mid-execution WS drop: check REST kernel & worker_status before deciding to reconnect
                term, detail = self._probe_rest_completion(kernel_id, status_remote_path)
                if term == "COMPLETED":
                    got_reply = True
                    got_idle = True
                    break
                if term == "FAILED":
                    reply_status = "error"
                    err_name = err_name or "RemoteWorkerError"
                    err_val = err_val or detail
                    got_reply = True
                    got_idle = True
                    break
                if term == "KERNEL_GONE":
                    raise JupyterExecutionError(detail or f"Kernel gone after WebSocket drop: {redact_text(err_txt)}") from exc

                if ws_reconnect_count >= max_ws_reconnects or time.monotonic() >= deadline:
                    raise JupyterExecutionError(
                        f"Jupyter WebSocket connection failed after {ws_reconnect_count} reconnect(s): {redact_text(err_txt)}"
                    ) from exc

                delay = min(backoffs[min(ws_reconnect_count, len(backoffs) - 1)], max(0.1, deadline - time.monotonic()))
                ws_reconnect_count += 1
                last_rest_poll = time.monotonic()
                if on_stderr:
                    on_stderr(f"[jupyter_ws] WebSocket dropped ({redact_text(err_txt)}); reconnecting #{ws_reconnect_count}/{max_ws_reconnects} in {delay:.1f}s\n")
                await asyncio.sleep(delay)

        return ExecutionResult(
            stdout="".join(stdout_chunks),
            stderr="".join(stderr_chunks),
            status=reply_status,
            error_name=err_name,
            error_value=err_val,
            traceback=err_tb,
            iopub_msg_count=iopub_msg_count,
            shell_msg_count=shell_msg_count,
            kernel_ready_verified=kernel_ready_verified,
            session_id=eff_session_id,
            msg_id=msg_id,
            ws_reconnect_count=ws_reconnect_count,
        )
