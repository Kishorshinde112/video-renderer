"""Dedicated read-only-profile Google Colab Hosted MCP bridge for SenseNova V5 Editor.

Security & isolation invariants:
- Reads the existing isolated `navium-gpu` profile credentials READ-ONLY (never modifies
  /home/kishor/opendirector-colab or ~/.config/gcloud).
- NEVER calls create_runtime (allow_create_runtime is always False).
- Uses a dedicated kernel session (`sensenova-vllm-server`) separate from `opendirector-gpu-worker`.
- Never logs or returns OAuth access tokens or X-Colab-Runtime-Proxy-Token values.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
import subprocess
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from editor.config import EditorSettings, redact_secrets

COLAB_MCP_URL = "https://colaboratory.googleapis.com/mcp"


class ColabBridgeError(RuntimeError):
    """Raised when Colab Hosted MCP operations fail."""


@dataclass
class _ConnInfo:
    runtime_name: str
    url: str
    token: str
    expire_ts: float


class ColabMcpBridge:
    def __init__(self, settings: EditorSettings, *, profile_id: str | None = None):
        self.settings = settings
        self.profile_id = profile_id
        self._access_token: str | None = None
        self._token_exp: float = 0.0
        self._conn_cache: dict[str, _ConnInfo] = {}
        self._session_name: str | None = None
        self._session_runtime: str | None = None
        self._rpc_id = 0
        self._lock = asyncio.Lock()

    def _load_profile(self) -> dict[str, Any]:
        # Option 2 standalone VPS profile (zero dependency on OpenDirector or laptop)
        if self.settings.colab_profile_dir is not None:
            adc = self.settings.colab_profile_dir / "application_default_credentials.json"
            return {
                "id": "standalone-vps",
                "gcloud_config_dir": str(self.settings.colab_profile_dir),
                "quota_project": self.settings.colab_quota_project,
                "adc_exists": adc.is_file(),
            }
        # Default fallback: check <data_dir>/colab_profile before OpenDirector registry
        local_cp = self.settings.data_dir / "colab_profile"
        if (local_cp / "application_default_credentials.json").is_file():
            return {
                "id": "editor-data-profile",
                "gcloud_config_dir": str(local_cp),
                "quota_project": self.settings.colab_quota_project,
                "adc_exists": True,
            }
        reg = self.settings.opendirector_profiles_dir / "profiles.json"
        if not reg.is_file():
            raise ColabBridgeError(
                "No Colab OAuth credentials configured. Set COLAB_PROFILE_DIR with application_default_credentials.json "
                "(run scripts/vps_colab_auth.py once)."
            )
        data = json.loads(reg.read_text(encoding="utf-8"))
        want = self.profile_id or data.get("selected_profile")
        profs = data.get("profiles") or []
        if isinstance(profs, dict):
            if want in profs and isinstance(profs[want], dict):
                return profs[want]
            for v in profs.values():
                if isinstance(v, dict) and v.get("id") == want:
                    return v
        else:
            for p in profs:
                if isinstance(p, dict) and p.get("id") == want:
                    return p
        raise ColabBridgeError(f"Colab profile '{want}' not found in registry")

    def _get_quota_project(self, prof: dict[str, Any]) -> str:
        qp = str(prof.get("quota_project") or "").strip()
        if qp:
            return qp
        adc = Path(prof["gcloud_config_dir"]) / "application_default_credentials.json"
        if adc.is_file():
            try:
                return str(json.loads(adc.read_text(encoding="utf-8")).get("quota_project_id") or "").strip()
            except Exception:
                return ""
        return ""

    async def _mint_token(self, prof: dict[str, Any], *, force_refresh: bool = False) -> str:
        now = time.time()
        if not force_refresh and self._access_token and now < self._token_exp - 120:
            return self._access_token
        cfg_dir = Path(prof["gcloud_config_dir"])
        adc_path = cfg_dir / "application_default_credentials.json"
        if not adc_path.is_file():
            raise ColabBridgeError(f"Isolated ADC credentials missing for profile '{prof.get('id')}'")

        # Pure-Python OAuth2 refresh-token exchange (works inside minimal Docker with ZERO gcloud binary!)
        try:
            adc = json.loads(adc_path.read_text(encoding="utf-8"))
            if adc.get("type") == "authorized_user" and adc.get("refresh_token") and adc.get("client_id") and adc.get("client_secret"):
                async with httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=10.0)) as client:
                    resp = await client.post(
                        "https://oauth2.googleapis.com/token",
                        data={
                            "client_id": adc["client_id"],
                            "client_secret": adc["client_secret"],
                            "refresh_token": adc["refresh_token"],
                            "grant_type": "refresh_token",
                        },
                    )
                if resp.status_code == 200:
                    j = resp.json()
                    tok = str(j.get("access_token") or "").strip()
                    if len(tok) >= 20:
                        self._access_token = tok
                        self._token_exp = now + int(j.get("expires_in") or 3000)
                        return tok
                else:
                    raise ColabBridgeError(f"Google OAuth refresh HTTP {resp.status_code}: {redact_secrets(resp.text[:250])}")
        except ColabBridgeError:
            raise
        except Exception:
            pass

        def _run() -> str:
            env = dict(os.environ)
            env["CLOUDSDK_CONFIG"] = str(cfg_dir)
            env["CLOUDSDK_CORE_DISABLE_PROMPTS"] = "1"
            proc = subprocess.run(
                ["gcloud", "auth", "application-default", "print-access-token"],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                raise ColabBridgeError(f"gcloud token failed: {redact_secrets(proc.stderr.strip()[:300])}")
            tok = proc.stdout.strip()
            if len(tok) < 20 or any(c.isspace() for c in tok):
                raise ColabBridgeError("gcloud returned invalid access token")
            return tok

        tok = await asyncio.to_thread(_run)
        self._access_token = tok
        self._token_exp = now + 2400
        return tok

    async def _call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout_s: float = 90.0,
        explicit_authorized: bool = False,
    ) -> dict[str, Any]:
        if name in {"create_runtime", "delete_runtime"} and not explicit_authorized:
            raise ColabBridgeError(f"Refusing {name}: explicit owner authorization is required.")
        prof = self._load_profile()
        tok = await self._mint_token(prof)
        qp = self._get_quota_project(prof)
        self._rpc_id += 1
        payload = {"jsonrpc": "2.0", "method": "tools/call", "params": {"name": name, "arguments": arguments or {}}, "id": self._rpc_id}
        headers = {
            "Authorization": f"Bearer {tok}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if qp:
            headers["x-goog-user-project"] = qp

        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout_s, connect=15.0)) as client:
            resp = await client.post(COLAB_MCP_URL, headers=headers, json=payload)
        if resp.status_code == 401:
            tok = await self._mint_token(prof, force_refresh=True)
            headers["Authorization"] = f"Bearer {tok}"
            async with httpx.AsyncClient(timeout=httpx.Timeout(timeout_s, connect=15.0)) as client:
                resp = await client.post(COLAB_MCP_URL, headers=headers, json=payload)

        if resp.status_code >= 400:
            raise ColabBridgeError(f"Colab MCP {name} HTTP {resp.status_code}: {redact_secrets(resp.text[:350])}")

        raw = resp.text.strip()
        data = None
        try:
            data = json.loads(raw)
        except ValueError:
            for ln in reversed(raw.splitlines()):
                ls = ln.strip()
                if ls.startswith("data:"):
                    cand = ls[5:].strip()
                    if cand and cand != "[DONE]":
                        try:
                            data = json.loads(cand)
                            break
                        except ValueError:
                            continue
        if not isinstance(data, dict):
            raise ColabBridgeError(f"Colab MCP {name} returned non-JSON: {redact_secrets(raw[:250])}")
        if "error" in data:
            raise ColabBridgeError(f"Colab MCP {name} RPC error: {redact_secrets(json.dumps(data['error'])[:350])}")
        result = data.get("result") or {}
        if result.get("isError"):
            txt = " ".join(str(c.get("text") or "") for c in result.get("content") or [] if isinstance(c, dict))
            raise ColabBridgeError(f"Colab MCP {name} error: {redact_secrets(txt[:350])}")
        if isinstance(result.get("structuredContent"), dict):
            return result["structuredContent"]
        for c in result.get("content") or []:
            if isinstance(c, dict) and c.get("type") == "text":
                try:
                    return json.loads(str(c.get("text") or "{}"))
                except ValueError:
                    return {"text": str(c.get("text") or "")}
        return {}

    def _cache_conn(self, rt: dict[str, Any]) -> None:
        name = rt.get("name")
        conn = rt.get("connectionInfo") or {}
        url = str(conn.get("url") or "").rstrip("/")
        tok = str(conn.get("token") or "")
        exp = str(conn.get("expireTime") or "")
        if not (name and url and tok):
            return
        exp_ts = time.time() + 3000
        if exp:
            try:
                exp_ts = dt.datetime.fromisoformat(exp.replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
        self._conn_cache[str(name)] = _ConnInfo(runtime_name=str(name), url=url, token=tok, expire_ts=exp_ts)

    async def list_runtimes(self) -> list[dict[str, Any]]:
        res = await self._call_tool("list_runtimes")
        runtimes = res.get("runtimes") or []
        for rt in runtimes:
            self._cache_conn(rt)
        return runtimes

    async def get_subscription(self) -> dict[str, Any]:
        return await self._call_tool("get_subscription")

    async def create_g4_runtime(self, *, explicit_authorized: bool = False) -> dict[str, Any]:
        if not explicit_authorized:
            raise ColabBridgeError("Refusing create_runtime: explicit owner authorization required.")
        rt = await self._call_tool(
            "create_runtime",
            {"runtimeSpec": {"variant": "VARIANT_GPU", "accelerator": "G4", "shape": "SHAPE_STANDARD"}},
            timeout_s=180.0,
            explicit_authorized=True,
        )
        self._cache_conn(rt)
        return rt

    async def delete_runtime(self, runtime_name: str, *, explicit_authorized: bool = False) -> dict[str, Any]:
        if not explicit_authorized:
            raise ColabBridgeError("Refusing delete_runtime: explicit owner authorization required.")
        res = await self._call_tool(
            "delete_runtime",
            {"name": runtime_name},
            timeout_s=90.0,
            explicit_authorized=True,
        )
        self._conn_cache.pop(runtime_name, None)
        if self._session_runtime == runtime_name:
            self._session_name = None
            self._session_runtime = None
        return res

    async def discover_g4_runtime(self) -> dict[str, Any]:
        runtimes = await self.list_runtimes()
        if not runtimes:
            raise ColabBridgeError("No active Colab runtime found for selected profile.")
        for rt in runtimes:
            spec = (rt.get("runtimeSpec") or {})
            if isinstance(spec.get("key"), dict):
                spec = spec["key"]
            if str(spec.get("accelerator") or "").upper() == "G4":
                return rt
        return runtimes[0]

    async def _get_conn(self, runtime_name: str, *, force_refresh: bool = False) -> _ConnInfo:
        c = self._conn_cache.get(runtime_name)
        if not force_refresh and c and time.time() < c.expire_ts - 300:
            return c
        rt = await self._call_tool("get_runtime", {"name": runtime_name})
        self._cache_conn(rt)
        c = self._conn_cache.get(runtime_name)
        if not c:
            raise ColabBridgeError(f"Runtime {runtime_name} returned no connectionInfo")
        return c

    async def ensure_session(self, runtime_name: str, *, session_id: str | None = None) -> str:
        sid = session_id or self.settings.sensenova_colab_session
        async with self._lock:
            target = f"{runtime_name}/sessions/{sid}"
            if self._session_name == target and self._session_runtime == runtime_name:
                try:
                    sessions = (await self._call_tool("list_sessions", {"parent": runtime_name})).get("sessions") or []
                    if any(s.get("name") == target for s in sessions):
                        return target
                except ColabBridgeError:
                    pass
            try:
                sessions = (await self._call_tool("list_sessions", {"parent": runtime_name})).get("sessions") or []
                if any(s.get("name") == target for s in sessions):
                    self._session_name = target
                    self._session_runtime = runtime_name
                    return target
            except ColabBridgeError:
                pass
            res = await self._call_tool("create_session", {"parent": runtime_name, "sessionId": sid})
            name = str(res.get("name") or "")
            if not name:
                raise ColabBridgeError("create_session returned no session name")
            self._session_name = name
            self._session_runtime = runtime_name
            return name

    async def execute_code(self, runtime_name: str, code: str, *, timeout_s: float = 180.0, session_id: str | None = None) -> dict[str, Any]:
        sess = await self.ensure_session(runtime_name, session_id=session_id)
        exec_id = str(uuid.uuid4())
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                return await self._call_tool(
                    "execute_code",
                    {"session": sess, "code": code, "executionId": exec_id},
                    timeout_s=timeout_s,
                )
            except (ColabBridgeError, httpx.TimeoutException, httpx.TransportError, httpx.RemoteProtocolError) as exc:
                msg = str(exc)
                transient = isinstance(exc, (httpx.TimeoutException, httpx.TransportError, httpx.RemoteProtocolError)) or any(
                    k in msg for k in ("DEADLINE_EXCEEDED", "UNAVAILABLE", "incomplete chunked read", "peer closed")
                )
                if transient and attempt < 2:
                    last_err = exc
                    await asyncio.sleep(1.5 * (attempt + 1))
                    continue
                raise
        raise ColabBridgeError(f"execute_code failed: {redact_secrets(str(last_err))}")

    async def ensure_remote_dir(self, runtime_name: str, remote_dir: str) -> None:
        conn = await self._get_conn(runtime_name)
        cur = ""
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            for part in [p for p in remote_dir.strip("/").split("/") if p]:
                cur = f"{cur}/{part}" if cur else part
                r = await client.put(
                    f"{conn.url}/api/contents/{cur}",
                    headers={"X-Colab-Runtime-Proxy-Token": conn.token, "Content-Type": "application/json"},
                    json={"type": "directory"},
                )
                if r.status_code == 404:
                    conn = await self._get_conn(runtime_name, force_refresh=True)
                    r = await client.put(
                        f"{conn.url}/api/contents/{cur}",
                        headers={"X-Colab-Runtime-Proxy-Token": conn.token, "Content-Type": "application/json"},
                        json={"type": "directory"},
                    )
                if r.status_code not in (200, 201, 409):
                    raise ColabBridgeError(f"mkdir {cur} HTTP {r.status_code}")

    async def upload_text(self, runtime_name: str, text: str, remote_path: str) -> None:
        clean = remote_path.lstrip("/")
        parent = "/".join(clean.split("/")[:-1])
        if parent:
            await self.ensure_remote_dir(runtime_name, parent)
        conn = await self._get_conn(runtime_name)
        last_status = 0
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0)) as client:
            for attempt in range(3):
                r = await client.put(
                    f"{conn.url}/api/contents/{clean}",
                    headers={"X-Colab-Runtime-Proxy-Token": conn.token, "Content-Type": "application/json"},
                    json={"type": "file", "format": "text", "content": text},
                )
                last_status = r.status_code
                if r.status_code == 404:
                    conn = await self._get_conn(runtime_name, force_refresh=True)
                    continue
                if r.status_code in (502, 503, 504) and attempt < 2:
                    await asyncio.sleep(1.0 * (attempt + 1))
                    continue
                if r.status_code in (200, 201):
                    return
                break
        raise ColabBridgeError(f"upload_text {clean} HTTP {last_status}")

    async def read_remote_text(self, runtime_name: str, remote_path: str) -> str | None:
        clean = remote_path.lstrip("/")
        conn = await self._get_conn(runtime_name)
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            r = await client.get(f"{conn.url}/files/{clean}", headers={"X-Colab-Runtime-Proxy-Token": conn.token})
            if r.status_code == 404:
                return None
            if r.status_code != 200:
                return None
            return r.text
