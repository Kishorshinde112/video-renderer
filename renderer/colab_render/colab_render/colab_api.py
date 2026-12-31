"""Official Google Colab REST API (colaboratory.googleapis.com) client."""

from __future__ import annotations

import json
import os
import time
import urllib.parse
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests

from colab_render.credentials import ADCTokenManager, redact_secrets, redact_text
from colab_render.state import utc_now_iso


class ColabApiError(RuntimeError):
    """Raised on non-recoverable Colab REST API errors."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(redact_text(message))
        self.status_code = status_code


@dataclass(frozen=True)
class ConnectionInfo:
    url: str
    token: str
    expire_time: str | None = None


@dataclass(frozen=True)
class ColabRuntime:
    name: str
    runtime_spec: dict[str, Any]
    connection_info: ConnectionInfo | None = None

    @classmethod
    def from_api(cls, payload: dict[str, Any]) -> ColabRuntime:
        conn_raw = payload.get("connectionInfo")
        conn = None
        if isinstance(conn_raw, dict) and conn_raw.get("url") and conn_raw.get("token"):
            conn = ConnectionInfo(
                url=str(conn_raw["url"]).rstrip("/"),
                token=str(conn_raw["token"]),
                expire_time=conn_raw.get("expireTime"),
            )
        return cls(
            name=str(payload["name"]),
            runtime_spec=dict(payload.get("runtimeSpec") or {}),
            connection_info=conn,
        )


class OwnedRuntimeRegistry:
    """Tracks ONLY runtimes created by this orchestrator so unowned runtimes are never touched."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def _read_all(self) -> dict[str, dict[str, Any]]:
        if not self.path.is_file():
            return {}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_all(self, data: dict[str, dict[str, Any]]) -> None:
        tmp = self.path.parent / f".{self.path.name}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    def register(self, runtime_name: str, job_id: str, gpu: str) -> None:
        data = self._read_all()
        data[runtime_name] = {
            "job_id": job_id,
            "gpu": gpu,
            "created_at": utc_now_iso(),
        }
        self._write_all(data)

    def unregister(self, runtime_name: str) -> None:
        data = self._read_all()
        if runtime_name in data:
            del data[runtime_name]
            self._write_all(data)

    def is_owned(self, runtime_name: str) -> bool:
        return runtime_name in self._read_all()

    def list_owned(self) -> dict[str, dict[str, Any]]:
        return self._read_all()


class ColabApiClient:
    """Client for https://colaboratory.googleapis.com v1beta/v1 REST endpoints."""

    def __init__(
        self,
        token_manager: ADCTokenManager,
        api_base: str = "https://colaboratory.googleapis.com",
        session: requests.Session | None = None,
    ) -> None:
        self.token_manager = token_manager
        self.api_base = api_base.rstrip("/")
        self.session = session or requests.Session()

    def _request(
        self,
        method: str,
        path: str,
        json_body: dict[str, Any] | None = None,
        params: dict[str, str] | None = None,
        timeout_s: int = 30,
        retries: int = 3,
    ) -> tuple[int, dict[str, Any]]:
        url = f"{self.api_base}/{path.lstrip('/')}"
        if params:
            url = f"{url}?{urllib.parse.urlencode(params)}"
        last_err: Exception | None = None
        for attempt in range(max(1, retries)):
            force_refresh = attempt > 0
            headers = self.token_manager.get_auth_headers(force_refresh=force_refresh)
            headers["Accept"] = "application/json"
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
            except requests.RequestException as exc:
                last_err = exc
                if attempt + 1 < retries:
                    time.sleep(min(2**attempt, 8))
                    continue
                raise ColabApiError(
                    f"Colab API {method} {path} request failed: {redact_text(str(exc))}"
                ) from exc

            if resp.status_code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(min(2**attempt, 8))
                continue

            if resp.status_code == 401 and attempt + 1 < retries:
                continue

            try:
                payload = resp.json() if resp.text.strip() else {}
            except Exception:
                payload = {"raw": resp.text[:500]}

            if resp.status_code >= 400:
                safe_body = json.dumps(redact_secrets(payload))
                raise ColabApiError(
                    f"Colab API {method} {path} HTTP {resp.status_code}: {safe_body}",
                    status_code=resp.status_code,
                )
            return resp.status_code, payload if isinstance(payload, dict) else {"data": payload}

        raise ColabApiError(f"Colab API {method} {path} failed: {last_err}")

    def list_runtimes(self) -> list[ColabRuntime]:
        _, payload = self._request("GET", "/v1beta/runtimes")
        return [ColabRuntime.from_api(r) for r in payload.get("runtimes", [])]

    def list_runtime_specs(self) -> list[dict[str, Any]]:
        _, payload = self._request("GET", "/v1beta/runtimespecs")
        return list(payload.get("runtimeSpecs", []))

    def get_subscription(self) -> dict[str, Any]:
        _, payload = self._request("GET", "/v1beta/subscription")
        return payload

    def get_runtime(self, runtime_name: str) -> ColabRuntime:
        norm = runtime_name if runtime_name.startswith("runtimes/") else f"runtimes/{runtime_name}"
        _, payload = self._request("GET", f"/v1beta/{norm}")
        return ColabRuntime.from_api(payload)

    def wait_operation(self, op_name: str, timeout_s: int = 300, poll_interval_s: float = 3.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        norm = op_name.lstrip("/")
        path = f"/{norm}" if norm.startswith("v1/") else f"/v1/{norm}"

        while True:
            _, op = self._request("GET", path, timeout_s=30)
            if op.get("done"):
                if "error" in op and op["error"]:
                    safe_err = json.dumps(redact_secrets(op["error"]))
                    raise ColabApiError(f"Colab operation {op_name} failed: {safe_err}")
                return dict(op.get("response") or {})
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timed out waiting for Colab operation {op_name} after {timeout_s}s")
            time.sleep(poll_interval_s)

    def create_runtime(
        self,
        runtime_spec: dict[str, str],
        timeout_s: int = 300,
        request_id: str | None = None,
        allow_retry: bool = False,
    ) -> ColabRuntime:
        req_id = request_id or str(uuid.uuid4())
        body = {"runtimeSpec": runtime_spec}
        _, payload = self._request(
            "POST",
            "/v1beta/runtimes",
            json_body=body,
            params={"requestId": req_id},
            timeout_s=60,
            retries=3 if allow_retry else 1,
        )
        if str(payload.get("name", "")).startswith("operations/"):
            resp_obj = self.wait_operation(payload["name"], timeout_s=timeout_s)
            if "name" not in resp_obj:
                raise ColabApiError(
                    f"Colab create_runtime operation completed without runtime payload: {redact_secrets(resp_obj)}"
                )
            runtime = ColabRuntime.from_api(resp_obj)
        else:
            runtime = ColabRuntime.from_api(payload)

        if runtime.connection_info is None:
            runtime = self.get_runtime(runtime.name)
        return runtime

    def delete_runtime(self, runtime_name: str, timeout_s: int = 60) -> bool:
        """Delete a runtime; returns True if deleted or already absent (404)."""
        norm = runtime_name if runtime_name.startswith("runtimes/") else f"runtimes/{runtime_name}"
        try:
            _, payload = self._request("DELETE", f"/v1beta/{norm}", timeout_s=timeout_s, retries=3)
        except ColabApiError as exc:
            if exc.status_code == 404:
                return True
            raise

        if str(payload.get("name", "")).startswith("operations/") and not payload.get("done"):
            self.wait_operation(payload["name"], timeout_s=timeout_s)
        return True
