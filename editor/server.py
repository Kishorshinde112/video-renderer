"""Authenticated FastAPI server exposing universal MCP (/mcp) and REST (/v1/*) on 127.0.0.1:8120."""

from __future__ import annotations

import hmac
import os
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from editor.agent_harness import LLMBackend, SenseNovaEditorHarness
from editor.colab_vllm import ColabGpuModeController, GpuModeSwitchError
from editor.config import EditorSettings, ensure_dirs_and_token
from editor.job_store import JobStore
from editor.mcp_server import EditorMcpHandler
from editor.models import (
    DirectorBrief,
    FinalApprovalRequest,
    GpuModeSwitchRequest,
    GpuStartRequest,
    GpuStopRequest,
    ModelRestartRequest,
    RevisionRequest,
)
from editor.oauth21 import OAuth21Store, build_oauth_router, _cors_headers
from editor.skills import SkillLibrary
from editor.v5_mcp_client import V5McpClient


def create_app(
    *,
    settings: EditorSettings | None = None,
    v5_client: V5McpClient | None = None,
    llm: LLMBackend | None = None,
    gpu_bridge: Any | None = None,
) -> FastAPI:
    cfg = settings or EditorSettings.from_env()
    token = ensure_dirs_and_token(cfg)
    public_url = cfg.public_mcp_url or f"http://{cfg.host}:{cfg.port}"
    oauth_store = OAuth21Store(data_dir=cfg.data_dir, owner_token=token, public_url=public_url)
    store = JobStore(cfg.jobs_db_path)
    skills = SkillLibrary(cfg.skills_dir)
    if v5_client is not None:
        v5 = v5_client
    elif os.environ.get("V5_MOCK_MODE", "0").strip().lower() in {"1", "true", "yes"}:
        from editor.mock_v5 import FakeV5McpClient

        v5 = FakeV5McpClient(backend_available=True)
    else:
        v5 = V5McpClient(cfg)
    gpu_ctrl = ColabGpuModeController(cfg, store, bridge=gpu_bridge)
    harness = SenseNovaEditorHarness(cfg, store, v5, skills, llm=llm)
    mcp_handler = EditorMcpHandler(
        settings=cfg,
        store=store,
        v5_client=v5,
        skills=skills,
        gpu_ctrl=gpu_ctrl,
        harness=harness,
    )

    app = FastAPI(title="SenseNova V5 AI Video Editor", version="0.2.0")
    app.state.settings = cfg
    app.state.store = store
    app.state.v5 = v5
    app.state.gpu_ctrl = gpu_ctrl
    app.state.harness = harness
    app.state.oauth_store = oauth_store
    app.include_router(build_oauth_router(oauth_store))

    def require_auth(
        request: Request,
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> None:
        candidate = ""
        if authorization and authorization.lower().startswith("bearer "):
            candidate = authorization[7:].strip()
            valid = oauth_store.verify_bearer(candidate)
        elif x_api_key:
            candidate = x_api_key.strip()
            valid = hmac.compare_digest(candidate.encode("utf-8"), token.encode("utf-8"))
        else:
            valid = False
        if not valid:
            raise HTTPException(
                status_code=401,
                detail={"error": {"code": "UNAUTHENTICATED", "message": "Valid OAuth 2.1 Bearer token or X-API-Key required."}},
                headers={
                    "WWW-Authenticate": f'Bearer resource_metadata="{public_url}/.well-known/oauth-protected-resource"',
                    **_cors_headers(request.headers.get("origin")),
                },
            )

    @app.get("/health")
    async def health() -> dict[str, Any]:
        # Minimal liveness check only — never exposes tokens, paths, or unauthenticated state.
        return {
            "ok": True,
            "service": "sensenova-v5-editor",
            "version": "0.1.0",
            "auth_required": True,
            "gpu_mode_policy": "option_a_explicit_switch_only",
        }

    @app.post("/mcp")
    async def mcp_endpoint(request: Request, response: Response, _auth: None = Depends(require_auth)) -> Response:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}, status_code=400)
        sid = request.headers.get("mcp-session-id")
        rpc_resp, out_sid = await mcp_handler.handle_rpc(body, session_id=sid)
        if rpc_resp is None:
            return Response(status_code=202, headers={"Mcp-Session-Id": out_sid})
        return JSONResponse(rpc_resp, headers={"Mcp-Session-Id": out_sid})

    @app.get("/v1/skills")
    async def list_skills(_auth: None = Depends(require_auth)) -> dict[str, Any]:
        return {"skills": skills.list_skills()}

    @app.get("/v1/runtime/status")
    async def runtime_status(_auth: None = Depends(require_auth)) -> dict[str, Any]:
        v5_health = await v5.check_backend_health()
        gpu_status = await gpu_ctrl.get_status()
        return {"v5_backend": v5_health, "gpu_mode": gpu_status}

    @app.post("/v1/runtime/mode-switch")
    async def mode_switch(req: GpuModeSwitchRequest, _auth: None = Depends(require_auth)) -> JSONResponse:
        try:
            res = await gpu_ctrl.request_mode_switch(req)
            return JSONResponse(res)
        except GpuModeSwitchError as exc:
            return JSONResponse({"error": {"code": exc.code, "message": str(exc)}}, status_code=exc.status_code)

    @app.get("/v1/gpu/status")
    async def api_gpu_status(_auth: None = Depends(require_auth)) -> dict[str, Any]:
        return await gpu_ctrl.gpu_status()

    @app.post("/v1/gpu/start")
    async def api_gpu_start(req: GpuStartRequest, _auth: None = Depends(require_auth)) -> JSONResponse:
        try:
            return JSONResponse(await gpu_ctrl.gpu_start(req))
        except GpuModeSwitchError as exc:
            return JSONResponse({"error": {"code": exc.code, "message": str(exc)}}, status_code=exc.status_code)

    @app.post("/v1/gpu/stop")
    async def api_gpu_stop(req: GpuStopRequest, _auth: None = Depends(require_auth)) -> JSONResponse:
        try:
            return JSONResponse(await gpu_ctrl.gpu_stop(req))
        except GpuModeSwitchError as exc:
            return JSONResponse({"error": {"code": exc.code, "message": str(exc)}}, status_code=exc.status_code)

    @app.get("/v1/model/status")
    async def api_model_status(_auth: None = Depends(require_auth)) -> dict[str, Any]:
        return await gpu_ctrl.model_status()

    @app.post("/v1/model/restart")
    async def api_model_restart(req: ModelRestartRequest, _auth: None = Depends(require_auth)) -> JSONResponse:
        try:
            return JSONResponse(await gpu_ctrl.model_restart(req))
        except GpuModeSwitchError as exc:
            return JSONResponse({"error": {"code": exc.code, "message": str(exc)}}, status_code=exc.status_code)

    @app.post("/v1/jobs")
    async def submit_job(brief: DirectorBrief, _auth: None = Depends(require_auth)) -> JSONResponse:
        summary, reused = store.create_job(brief)
        if reused:
            return JSONResponse(summary.model_dump(mode="json"), status_code=200)
        final_summary = await harness.run_job(summary.job_id)
        code = 202 if final_summary.status == "paused_backend_unavailable" else 200
        return JSONResponse(final_summary.model_dump(mode="json"), status_code=code)

    @app.get("/v1/jobs")
    async def list_jobs(_auth: None = Depends(require_auth)) -> dict[str, Any]:
        return {"jobs": [j.model_dump(mode="json") for j in store.list_jobs()]}

    @app.get("/v1/jobs/{job_id}")
    async def get_job(job_id: str, _auth: None = Depends(require_auth)) -> dict[str, Any]:
        job = store.get_job(job_id)
        if not job:
            raise HTTPException(status_code=404, detail={"error": {"code": "JOB_NOT_FOUND", "message": "Job not found"}})
        data = job.model_dump(mode="json")
        data["revisions"] = store.list_revisions(job_id)
        return data

    @app.post("/v1/jobs/{job_id}/resume")
    async def resume_job(job_id: str, _auth: None = Depends(require_auth)) -> JSONResponse:
        if not store.get_job(job_id):
            raise HTTPException(status_code=404, detail={"error": {"code": "JOB_NOT_FOUND", "message": "Job not found"}})
        resumed = await harness.run_job(job_id)
        code = 202 if resumed.status == "paused_backend_unavailable" else 200
        return JSONResponse(resumed.model_dump(mode="json"), status_code=code)

    @app.post("/v1/jobs/{job_id}/revisions")
    async def request_revision(job_id: str, body: dict[str, Any], _auth: None = Depends(require_auth)) -> JSONResponse:
        rev = RevisionRequest.model_validate({**body, "job_id": job_id})
        if not store.get_job(job_id):
            raise HTTPException(status_code=404, detail={"error": {"code": "JOB_NOT_FOUND", "message": "Job not found"}})
        updated = await harness.run_job(job_id, revision_request=rev)
        code = 202 if updated.status == "paused_backend_unavailable" else 200
        return JSONResponse(updated.model_dump(mode="json"), status_code=code)

    @app.post("/v1/jobs/{job_id}/approve-final")
    async def approve_final(job_id: str, body: dict[str, Any], _auth: None = Depends(require_auth)) -> JSONResponse:
        apr = FinalApprovalRequest.model_validate({**body, "job_id": job_id})
        job = store.get_job(job_id)
        if not job:
            raise HTTPException(status_code=404, detail={"error": {"code": "JOB_NOT_FOUND", "message": "Job not found"}})
        if not apr.confirm_final_render:
            raise HTTPException(status_code=400, detail={"error": {"code": "APPROVAL_CONFIRMATION_REQUIRED", "message": "confirm_final_render=true required"}})
        if job.revision and job.revision != apr.expected_revision:
            raise HTTPException(status_code=409, detail={"error": {"code": "REVISION_CONFLICT", "message": f"Expected {apr.expected_revision}, got {job.revision}"}})
        rec = store.record_final_approval(
            job_id,
            approved_by=apr.approved_by,
            expected_revision=apr.expected_revision,
            notes=apr.notes,
        )
        return JSONResponse({"ok": True, "approval": rec, "job": store.get_job(job_id).model_dump(mode="json")})  # type: ignore[union-attr]

    @app.post("/v1/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str, _auth: None = Depends(require_auth)) -> dict[str, Any]:
        summary = store.request_cancel(job_id)
        if not summary:
            raise HTTPException(status_code=404, detail={"error": {"code": "JOB_NOT_FOUND", "message": "Job not found"}})
        return summary.model_dump(mode="json")

    return app


app = create_app()
