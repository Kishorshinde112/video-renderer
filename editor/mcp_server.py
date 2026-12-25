"""Universal model-agnostic MCP Streamable HTTP handler for the SenseNova V5 Editor.

Any authorized MCP client (Claude, ChatGPT, Gemini, Antigravity, n8n, or another agent)
can submit editing briefs, track progress, request surgical revisions, inspect runtime
health, and explicitly approve final renders through these 8 standard tools.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from editor.agent_harness import SenseNovaEditorHarness
from editor.colab_vllm import ColabGpuModeController, GpuModeSwitchError
from editor.config import EditorSettings
from editor.job_store import JobStore
from editor.models import (
    DirectorBrief,
    FinalApprovalRequest,
    GpuModeSwitchRequest,
    GpuStartRequest,
    GpuStopRequest,
    ModelRestartRequest,
    RevisionRequest,
)
from editor.skills import SkillLibrary
from editor.v5_mcp_client import V5McpClient

MCP_INSTRUCTIONS = (
    "SenseNova V5 AI Video Editor MCP (model-agnostic director interface). "
    "ANY authorized MCP client (Claude, ChatGPT, Gemini, Antigravity, n8n) acts as creative director; "
    "SenseNova operates KishorLab Video Studio V5 MCP tools (63 verified tools, T4 GPU-only previews). "
    "WORKFLOW: editor_runtime_status() first (verifies ACTUAL V5 backend health, not cached gateway tools) -> "
    "editor_submit_job({ brief }) -> poll editor_get_job({ job_id }) -> "
    "editor_request_revision({ job_id, feedback, affected_ranges }) for surgical fixes (preserves unaffected shots) -> "
    "editor_approve_final({ job_id, approved_by, expected_revision, confirm_final_render: true }) ONLY when you explicitly want a final render. "
    "If status is paused_backend_unavailable, the V5 backend is suspended; wait retry_after_seconds and call editor_resume_job({ job_id }). "
    "GPU mode switching between FreeVideo and SenseNova is explicit Option A only (never automatic)."
)


def _json_schema_tools() -> list[dict[str, Any]]:
    return [
        {
            "name": "editor_submit_job",
            "description": "Submit a structured editing brief (storyboard, source assets, narration timestamps, style reference, skill profile, constraints) to SenseNova. Supports idempotency_key for duplicate-job prevention and existing_project_id for revision mode.",
            "inputSchema": DirectorBrief.model_json_schema(),
        },
        {
            "name": "editor_get_job",
            "description": "Get live status, stage, progress, project_id, revision, preview_job_id, assets_used, visual_inspections (exact timestamps/layer IDs), pending_issues, unaffected_scenes_preserved, and retry_after_seconds for an editor job.",
            "inputSchema": {
                "type": "object",
                "properties": {"job_id": {"type": "string"}},
                "required": ["job_id"],
            },
        },
        {
            "name": "editor_resume_job",
            "description": "Safely resume a job paused because the V5 backend was suspended/unreachable (status=paused_backend_unavailable). Preserves project_id, revision, and checkpoint.",
            "inputSchema": {
                "type": "object",
                "properties": {"job_id": {"type": "string"}},
                "required": ["job_id"],
            },
        },
        {
            "name": "editor_request_revision",
            "description": "Request targeted revisions on affected timestamps/scene_ids/layer_ids while preserving unaffected shots.",
            "inputSchema": RevisionRequest.model_json_schema(),
        },
        {
            "name": "editor_approve_final",
            "description": "Explicit director approval gate required before SenseNova may dispatch a mode='final' V5 render. Never triggered automatically.",
            "inputSchema": FinalApprovalRequest.model_json_schema(),
        },
        {
            "name": "editor_cancel_job",
            "description": "Cooperatively cancel a queued, paused, or running editor job.",
            "inputSchema": {
                "type": "object",
                "properties": {"job_id": {"type": "string"}},
                "required": ["job_id"],
            },
        },
        {
            "name": "editor_runtime_status",
            "description": "Read-only health check verifying ACTUAL V5 backend health (not cached gateway catalog!), SenseNova inference endpoint status, and Option A FreeVideo/SenseNova GPU mode status.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "editor_list_skills",
            "description": "List loaded editing skill packs (core, maritime documentary, technical explainer, SaaS motion graphics).",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "gpu_status",
            "description": "Read-only actual Colab GPU/runtime state, SenseNova model readiness, VRAM, uptime, active jobs, estimated compute usage (when configured/available), last error, and auto_stop_enabled=false.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "gpu_start",
            "description": "Explicitly authorized GPU startup (requires explicit_user_approval=true). Reuses existing G4 runtime where possible, starts SenseNova 27B vLLM (32K-64K initial ctx), and verifies health. Never silently allocates a GPU (pass allow_create_runtime=true only when explicitly authorized).",
            "inputSchema": GpuStartRequest.model_json_schema(),
        },
        {
            "name": "gpu_stop",
            "description": "EXPLICIT OWNER COMMAND ONLY (requires explicit_user_approval=true AND confirm_terminate_runtime=true). Handles active jobs per active_job_policy ('refuse'|'cancel'), saves state, stops vLLM, releases/deletes the ACTUAL Colab GPU runtime, and verifies termination. Never runs automatically.",
            "inputSchema": GpuStopRequest.model_json_schema(),
        },
        {
            "name": "model_status",
            "description": "Read-only inspection of SenseNova vLLM health, PID, context window, VRAM, weights presence, and log tail without touching GPU allocation.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "model_restart",
            "description": "Explicitly authorized SenseNova vLLM restart on the existing G4 runtime without reallocating or deleting the GPU (requires explicit_user_approval=true).",
            "inputSchema": ModelRestartRequest.model_json_schema(),
        },
    ]


class EditorMcpHandler:
    def __init__(
        self,
        *,
        settings: EditorSettings,
        store: JobStore,
        v5_client: V5McpClient,
        skills: SkillLibrary,
        gpu_ctrl: ColabGpuModeController,
        harness: SenseNovaEditorHarness,
    ):
        self.settings = settings
        self.store = store
        self.v5 = v5_client
        self.skills = skills
        self.gpu_ctrl = gpu_ctrl
        self.harness = harness

    def _ok(self, req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    def _err(self, req_id: Any, code: int, message: str) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}

    def _tool_out(self, payload: Any, *, is_error: bool = False) -> dict[str, Any]:
        return {
            "content": [{"type": "text", "text": json.dumps(payload, indent=2, ensure_ascii=False)}],
            "isError": is_error,
        }

    async def handle_rpc(self, body: dict[str, Any], *, session_id: str | None = None) -> tuple[dict[str, Any] | None, str]:
        sid = session_id or f"edmcp_{uuid.uuid4().hex[:16]}"
        method = str(body.get("method") or "")
        req_id = body.get("id")
        params = body.get("params") or {}

        # Notifications return no JSON-RPC body
        if method.startswith("notifications/"):
            return None, sid

        if method == "initialize":
            return (
                self._ok(
                    req_id,
                    {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {"tools": {}, "resources": {}},
                        "serverInfo": {"name": "sensenova-v5-editor", "version": "0.1.0"},
                        "instructions": MCP_INSTRUCTIONS,
                    },
                ),
                sid,
            )

        if method == "tools/list":
            return self._ok(req_id, {"tools": _json_schema_tools()}), sid

        if method == "resources/list":
            return self._ok(req_id, {"resources": self.skills.list_resources()}), sid

        if method == "resources/read":
            uri = str(params.get("uri") or "")
            try:
                mime, text = self.skills.read_by_uri(uri)
                return self._ok(req_id, {"contents": [{"uri": uri, "mimeType": mime, "text": text}]}), sid
            except Exception as exc:
                return self._err(req_id, -32602, str(exc)), sid

        if method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") or {}
            try:
                result = await self._call_tool(tname, targs)
                return self._ok(req_id, result), sid
            except GpuModeSwitchError as exc:
                return self._ok(req_id, self._tool_out({"error": {"code": exc.code, "message": str(exc)}}, is_error=True)), sid
            except Exception as exc:
                return self._ok(req_id, self._tool_out({"error": {"code": "INVALID_INPUT", "message": str(exc)}}, is_error=True)), sid

        return self._err(req_id, -32601, f"Unsupported MCP method '{method}'"), sid

    async def _call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "editor_list_skills":
            return self._tool_out({"skills": self.skills.list_skills()})

        if name == "gpu_status":
            return self._tool_out(await self.gpu_ctrl.gpu_status())

        if name == "gpu_start":
            req = GpuStartRequest.model_validate(args)
            return self._tool_out(await self.gpu_ctrl.gpu_start(req))

        if name == "gpu_stop":
            req = GpuStopRequest.model_validate(args)
            return self._tool_out(await self.gpu_ctrl.gpu_stop(req))

        if name == "model_status":
            return self._tool_out(await self.gpu_ctrl.model_status())

        if name == "model_restart":
            req = ModelRestartRequest.model_validate(args)
            return self._tool_out(await self.gpu_ctrl.model_restart(req))

        if name == "editor_runtime_status":
            v5_health = await self.v5.check_backend_health()
            gpu_status = await self.gpu_ctrl.get_status()
            return self._tool_out(
                {
                    "service": "sensenova-v5-editor",
                    "version": "0.1.0",
                    "v5_backend": v5_health,
                    "gpu_mode": gpu_status,
                }
            )

        if name == "editor_submit_job":
            # Accept either flat DirectorBrief fields or {"brief": {...}}
            raw_brief = args.get("brief") if isinstance(args.get("brief"), dict) else args
            brief = DirectorBrief.model_validate(raw_brief)
            summary, reused = self.store.create_job(brief)
            if reused:
                return self._tool_out(summary.model_dump(mode="json"))
            final_summary = await self.harness.run_job(summary.job_id)
            return self._tool_out(final_summary.model_dump(mode="json"))

        if name == "editor_get_job":
            job_id = str(args.get("job_id") or "")
            summary = self.store.get_job(job_id)
            if not summary:
                return self._tool_out({"error": {"code": "JOB_NOT_FOUND", "message": f"Job '{job_id}' not found"}}, is_error=True)
            data = summary.model_dump(mode="json")
            data["revisions"] = self.store.list_revisions(job_id)
            return self._tool_out(data)

        if name == "editor_resume_job":
            job_id = str(args.get("job_id") or "")
            if not self.store.get_job(job_id):
                return self._tool_out({"error": {"code": "JOB_NOT_FOUND", "message": f"Job '{job_id}' not found"}}, is_error=True)
            resumed = await self.harness.run_job(job_id)
            return self._tool_out(resumed.model_dump(mode="json"))

        if name == "editor_request_revision":
            rev = RevisionRequest.model_validate(args)
            if not self.store.get_job(rev.job_id):
                return self._tool_out({"error": {"code": "JOB_NOT_FOUND", "message": f"Job '{rev.job_id}' not found"}}, is_error=True)
            updated = await self.harness.run_job(rev.job_id, revision_request=rev)
            return self._tool_out(updated.model_dump(mode="json"))

        if name == "editor_approve_final":
            apr = FinalApprovalRequest.model_validate(args)
            job = self.store.get_job(apr.job_id)
            if not job:
                return self._tool_out({"error": {"code": "JOB_NOT_FOUND", "message": f"Job '{apr.job_id}' not found"}}, is_error=True)
            if not apr.confirm_final_render:
                return self._tool_out(
                    {"error": {"code": "APPROVAL_CONFIRMATION_REQUIRED", "message": "Set confirm_final_render=true to approve a final render."}},
                    is_error=True,
                )
            if job.revision and job.revision != apr.expected_revision:
                return self._tool_out(
                    {"error": {"code": "REVISION_CONFLICT", "message": f"Expected revision '{apr.expected_revision}', current is '{job.revision}'."}},
                    is_error=True,
                )
            rec = self.store.record_final_approval(
                apr.job_id,
                approved_by=apr.approved_by,
                expected_revision=apr.expected_revision,
                notes=apr.notes,
            )
            return self._tool_out({"ok": True, "approval": rec, "job": self.store.get_job(apr.job_id).model_dump(mode="json")})  # type: ignore[union-attr]

        if name == "editor_cancel_job":
            job_id = str(args.get("job_id") or "")
            summary = self.store.request_cancel(job_id)
            if not summary:
                return self._tool_out({"error": {"code": "JOB_NOT_FOUND", "message": f"Job '{job_id}' not found"}}, is_error=True)
            return self._tool_out(summary.model_dump(mode="json"))

        return self._tool_out({"error": {"code": "UNKNOWN_TOOL", "message": f"Unknown editor tool '{name}'"}}, is_error=True)
