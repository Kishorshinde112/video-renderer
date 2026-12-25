"""Async Streamable HTTP MCP client for KishorLab Video Studio V5 with real backend health verification."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

from editor.config import EditorSettings, load_v5_mcp_token, redact_secrets


class V5McpError(RuntimeError):
    """Generic V5 MCP error."""


class V5BackendUnavailableError(V5McpError):
    """Raised when the actual V5 backend (InstaBox) is suspended/unreachable (e.g. Cloudflare 530)."""

    def __init__(self, message: str, *, retry_after_seconds: int = 15, status_code: int | None = None):
        super().__init__(message)
        self.retry_after_seconds = retry_after_seconds
        self.status_code = status_code


@dataclass
class McpToolResult:
    tool_name: str
    is_error: bool
    text: str
    data: Any
    images: list[dict[str, str]] = field(default_factory=list)  # [{mimeType, data_b64}]
    resource_links: list[dict[str, Any]] = field(default_factory=list)


def _parse_mcp_body(raw_text: str) -> dict[str, Any]:
    s = (raw_text or "").strip()
    if not s:
        return {}
    if s.startswith("{"):
        return json.loads(s)
    last_obj: dict[str, Any] | None = None
    for line in s.splitlines():
        ls = line.strip()
        if ls.startswith("data:"):
            payload = ls[5:].strip()
            if payload and payload != "[DONE]":
                try:
                    parsed = json.loads(payload)
                    if isinstance(parsed, dict):
                        last_obj = parsed
                except ValueError:
                    continue
    return last_obj if last_obj is not None else {"raw": s[:500]}


def _looks_suspended(status_code: int | None, text: str) -> bool:
    if status_code in {502, 503, 504, 520, 521, 522, 523, 524, 530}:
        return True
    low = (text or "").lower()
    return any(
        needle in low
        for needle in (
            "studio_suspended_or_unreachable",
            "error code: 1033",
            "cloudflare tunnel error",
            "bad gateway",
            "service unavailable",
            "connection refused",
        )
    )


class V5McpClient:
    """Connects to the existing KishorLab Video Studio V5 MCP server (or a mock MCP in tests)."""

    def __init__(self, settings: EditorSettings, *, bearer_token: str | None = None):
        self.settings = settings
        self._bearer_token = bearer_token if bearer_token is not None else load_v5_mcp_token(settings)
        self._session_id: str | None = None
        self._rpc_id = 0
        self._cached_tools: list[dict[str, Any]] | None = None

    def _headers(self) -> dict[str, str]:
        h = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self._bearer_token:
            h["Authorization"] = f"Bearer {self._bearer_token}"
            h["X-API-Key"] = self._bearer_token
        if self._session_id:
            h["Mcp-Session-Id"] = self._session_id
        return h

    async def check_backend_health(self, *, timeout_s: float = 8.0) -> dict[str, Any]:
        """Verify BOTH gateway /health AND the actual V5 backend /v1/health.

        Never reports V5 available just because the gateway returned 200 OK with cached tools.
        """
        gw_info: dict[str, Any] = {"url": self.settings.v5_gateway_health_url, "ok": False}
        be_info: dict[str, Any] = {"url": self.settings.v5_backend_health_url, "available": False}
        checked_at = time.time()

        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout_s, connect=5.0)) as client:
            if self.settings.v5_gateway_health_url:
                try:
                    r = await client.get(self.settings.v5_gateway_health_url)
                    gw_info["status_code"] = r.status_code
                    if r.status_code == 200:
                        try:
                            j = r.json()
                            gw_info["ok"] = bool(j.get("ok", True))
                            gw_info["cached_tool_count"] = j.get("cached_tool_count")
                            gw_info["service"] = j.get("service")
                        except ValueError:
                            gw_info["ok"] = True
                    else:
                        gw_info["detail"] = redact_secrets(r.text[:200])
                except Exception as exc:
                    gw_info["detail"] = redact_secrets(str(exc)[:200])

            try:
                r = await client.get(self.settings.v5_backend_health_url)
                be_info["status_code"] = r.status_code
                body = r.text[:400]
                if r.status_code == 200:
                    try:
                        j = r.json()
                        ok = bool(j.get("ok", True)) and bool(j.get("v5_enabled", True))
                        be_info["available"] = ok
                        be_info["status"] = "healthy" if ok else "degraded"
                        be_info["schema_version"] = j.get("schema_version")
                        be_info["service"] = j.get("service")
                    except ValueError:
                        be_info["available"] = False
                        be_info["status"] = "invalid_health_payload"
                        be_info["detail"] = redact_secrets(body)
                elif _looks_suspended(r.status_code, body):
                    be_info["available"] = False
                    be_info["status"] = "suspended_or_unreachable"
                    be_info["retry_after_seconds"] = self.settings.v5_retry_after_seconds
                    be_info["detail"] = (
                        f"Actual V5 backend returned HTTP {r.status_code} "
                        f"({redact_secrets(body.strip()[:120])}). InstaBox may be suspended."
                    )
                else:
                    be_info["available"] = False
                    be_info["status"] = "unhealthy"
                    be_info["detail"] = redact_secrets(body.strip()[:200])
            except Exception as exc:
                be_info["available"] = False
                be_info["status"] = "suspended_or_unreachable"
                be_info["retry_after_seconds"] = self.settings.v5_retry_after_seconds
                be_info["detail"] = redact_secrets(str(exc)[:200])

        overall_available = bool(be_info.get("available"))
        return {
            "available": overall_available,
            "status": "healthy" if overall_available else be_info.get("status", "unavailable"),
            "retry_after_seconds": None if overall_available else self.settings.v5_retry_after_seconds,
            "gateway": gw_info,
            "v5_backend": be_info,
            "note": (
                "Both gateway and actual V5 backend are reachable."
                if overall_available
                else "Actual V5 backend is unavailable (gateway cached tool count does NOT mean V5 is awake)."
            ),
            "checked_at": checked_at,
        }

    async def _rpc(self, method: str, params: dict[str, Any] | None = None, *, timeout_s: float = 60.0) -> dict[str, Any]:
        self._rpc_id += 1
        payload = {
            "jsonrpc": "2.0",
            "id": self._rpc_id,
            "method": method,
            "params": params or {},
        }
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(timeout_s, connect=10.0)) as client:
                resp = await client.post(self.settings.v5_mcp_url, headers=self._headers(), json=payload)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.RemoteProtocolError) as exc:
            raise V5BackendUnavailableError(
                f"V5 MCP unreachable during {method}: {redact_secrets(str(exc)[:200])}",
                retry_after_seconds=self.settings.v5_retry_after_seconds,
            ) from exc

        sid = resp.headers.get("mcp-session-id")
        if sid:
            self._session_id = sid

        if _looks_suspended(resp.status_code, resp.text):
            raise V5BackendUnavailableError(
                f"V5 backend suspended or unreachable (HTTP {resp.status_code}): {redact_secrets(resp.text[:200])}",
                retry_after_seconds=self.settings.v5_retry_after_seconds,
                status_code=resp.status_code,
            )
        if resp.status_code >= 400:
            raise V5McpError(f"V5 MCP {method} HTTP {resp.status_code}: {redact_secrets(resp.text[:300])}")

        parsed = _parse_mcp_body(resp.text)
        if "error" in parsed and parsed["error"]:
            err_txt = json.dumps(parsed["error"])
            if _looks_suspended(None, err_txt):
                raise V5BackendUnavailableError(
                    f"V5 backend suspended during {method}: {redact_secrets(err_txt[:240])}",
                    retry_after_seconds=self.settings.v5_retry_after_seconds,
                )
            raise V5McpError(f"V5 MCP {method} RPC error: {redact_secrets(err_txt[:300])}")
        return parsed.get("result") or {}

    async def initialize(self) -> dict[str, Any]:
        res = await self._rpc(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "sensenova-v5-editor", "version": "0.1.0"},
            },
        )
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0)) as client:
                await client.post(
                    self.settings.v5_mcp_url,
                    headers=self._headers(),
                    json={"jsonrpc": "2.0", "method": "notifications/initialized"},
                )
        except Exception:
            pass
        return res

    async def list_tools(self, *, force_refresh: bool = False) -> list[dict[str, Any]]:
        if self._cached_tools is not None and not force_refresh:
            return self._cached_tools
        if not self._session_id:
            await self.initialize()
        res = await self._rpc("tools/list", {})
        tools = res.get("tools") or []
        self._cached_tools = tools
        return tools

    async def call_tool(self, name: str, arguments: dict[str, Any] | None = None, *, timeout_s: float = 90.0) -> McpToolResult:
        if not self._session_id:
            await self.initialize()
        res = await self._rpc("tools/call", {"name": name, "arguments": arguments or {}}, timeout_s=timeout_s)
        content = res.get("content") or []
        is_error = bool(res.get("isError", False))

        texts: list[str] = []
        images: list[dict[str, str]] = []
        links: list[dict[str, Any]] = []
        for blk in content:
            if not isinstance(blk, dict):
                continue
            btype = blk.get("type")
            if btype == "text":
                texts.append(str(blk.get("text") or ""))
            elif btype == "image" and blk.get("data"):
                images.append({"mimeType": str(blk.get("mimeType") or "image/png"), "data_b64": str(blk["data"])})
            elif btype == "resource_link":
                links.append(blk)

        joined = "\n".join(texts).strip()
        if is_error and _looks_suspended(None, joined):
            raise V5BackendUnavailableError(
                f"V5 backend unavailable during tool '{name}': {redact_secrets(joined[:240])}",
                retry_after_seconds=self.settings.v5_retry_after_seconds,
            )

        data: Any = None
        if joined:
            try:
                data = json.loads(joined)
            except ValueError:
                data = {"text": joined}
        elif isinstance(res.get("structuredContent"), dict):
            data = res["structuredContent"]
            joined = json.dumps(data)

        return McpToolResult(
            tool_name=name,
            is_error=is_error,
            text=joined,
            data=data,
            images=images,
            resource_links=links,
        )
