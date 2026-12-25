"""In-memory mock V5 MCP client (used by pytest and explicit V5_MOCK_MODE=1 smoke testing only)."""

from __future__ import annotations

import base64
import copy
import io
import json
from typing import Any

from PIL import Image, ImageDraw

from editor.v5_mcp_client import McpToolResult, V5BackendUnavailableError


def make_test_png_b64(label: str = "FRAME", color: tuple[int, int, int] = (14, 34, 58)) -> str:
    img = Image.new("RGB", (640, 360), color)
    d = ImageDraw.Draw(img)
    d.rectangle([16, 16, 624, 344], outline=(94, 240, 210), width=3)
    d.text((36, 156), label, fill=(248, 250, 252))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class FakeV5McpClient:
    """In-memory mock of the real 63-tool KishorLab Video Studio V5 MCP server."""

    def __init__(self, *, backend_available: bool = True, backend_status_code: int = 200):
        self.backend_available = backend_available
        self.backend_status_code = backend_status_code
        self.projects: dict[str, dict[str, Any]] = {}
        self.jobs: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self._proj_seq = 0
        self._job_seq = 0
        self._rev_seq = 0

    def seed_project(self, project_id: str, spec: dict[str, Any], revision: str = "rev_0001_seed") -> None:
        self.projects[project_id] = {"project_id": project_id, "revision": revision, "spec": copy.deepcopy(spec)}

    async def check_backend_health(self, *, timeout_s: float = 8.0) -> dict[str, Any]:
        if not self.backend_available:
            return {
                "available": False,
                "status": "suspended_or_unreachable",
                "retry_after_seconds": 15,
                "gateway": {"ok": True, "status_code": 200, "cached_tool_count": 63},
                "v5_backend": {
                    "available": False,
                    "status": "suspended_or_unreachable",
                    "status_code": self.backend_status_code or 530,
                    "retry_after_seconds": 15,
                    "detail": "Actual V5 backend returned HTTP 530 (error code: 1033).",
                },
            }
        return {
            "available": True,
            "status": "healthy_mock",
            "mock_mode": True,
            "retry_after_seconds": None,
            "gateway": {"ok": True, "status_code": 200, "cached_tool_count": 63},
            "v5_backend": {"available": True, "status": "healthy_mock", "status_code": 200, "schema_version": "5.0.0"},
        }

    async def list_tools(self, *, force_refresh: bool = False) -> list[dict[str, Any]]:
        schemas = {
            "validate_timeline": {"type": "object", "properties": {"timeline": {"type": "object"}}, "required": ["timeline"]},
            "create_project_v5": {"type": "object", "properties": {"timeline": {"type": "object"}}, "required": ["timeline"]},
            "get_project": {"type": "object", "properties": {"project_id": {"type": "string"}}, "required": ["project_id"]},
            "replace_scene_v5": {"type": "object", "properties": {"project_id": {"type": "string"}, "scene_id": {"type": "string"}, "scene": {"type": "object"}}, "required": ["project_id", "scene_id", "scene"]},
            "propose_scene_edit": {"type": "object", "properties": {"project_id": {"type": "string"}, "scene_id": {"type": "string"}, "patch": {"type": "array"}}, "required": ["project_id", "scene_id", "patch"]},
            "apply_scene_edit": {"type": "object", "properties": {"project_id": {"type": "string"}, "proposal_token": {"type": "string"}}, "required": ["project_id", "proposal_token"]},
            "render_still_v5": {"type": "object", "properties": {"project_id": {"type": "string"}, "scene_id": {"type": "string"}, "frame": {"type": "integer"}, "frames": {"type": "array"}, "scale": {"type": "number"}}, "required": ["project_id", "scene_id"]},
            "render_project_v5": {"type": "object", "properties": {"project_id": {"type": "string"}, "mode": {"type": "string"}, "gpu": {"type": "string"}, "scene_ids": {"type": "array"}, "request_id": {"type": "string"}}, "required": ["project_id"]},
            "get_render_result": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]},
            "inspect_frame": {"type": "object", "properties": {"job_id": {"type": "string"}, "frame": {"type": "integer"}}, "required": ["job_id"]},
        }
        names = [
            "start_here", "get_timeline_schema", "get_recipes", "get_creative_capabilities",
            "get_asset_catalog", "list_projects", "get_project", "get_scene", "get_layer",
            "get_gpu_status", "get_worker_status", "validate_timeline", "render_still_v5",
            "render_project_v5", "get_render_result", "get_render_progress", "get_quality_report",
            "inspect_frame", "inspect_frame_range", "get_audio_preview", "issue_result_link",
            "create_project_v5", "replace_scene_v5", "propose_scene_edit", "apply_scene_edit",
            "append_scenes_v5", "concat_renders_v5", "render_business_reel",
        ]
        return [{"name": n, "description": f"Mock {n}", "inputSchema": schemas.get(n, {"type": "object", "properties": {}})} for n in names]

    def _bump_rev(self) -> str:
        self._rev_seq += 1
        return f"rev_{self._rev_seq:04d}_mock"

    async def call_tool(self, name: str, arguments: dict[str, Any] | None = None, *, timeout_s: float = 90.0) -> McpToolResult:
        args = arguments or {}
        self.calls.append((name, copy.deepcopy(args)))
        if not self.backend_available:
            raise V5BackendUnavailableError("V5 backend suspended (HTTP 530)", retry_after_seconds=15, status_code=530)

        if name == "validate_timeline":
            tl = args.get("timeline") or {}
            warnings = []
            tracks = tl.get("audio_tracks") or []
            if any(t.get("kind") == "voiceover" for t in tracks):
                for t in tracks:
                    if t.get("kind") == "music" and float(t.get("volume", 1.0)) > 0.12:
                        warnings.append({"code": "MUSIC_TOO_LOUD_UNDER_VO", "fix_hint": "Lower music volume <= 0.12"})
            payload = {"valid": True, "issues": [], "warnings": warnings, "total_scenes": len(tl.get("scenes") or [])}
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "create_project_v5":
            self._proj_seq += 1
            pid = f"prj_mock_{self._proj_seq:04d}"
            rev = self._bump_rev()
            tl = copy.deepcopy(args.get("timeline") or {})
            self.projects[pid] = {"project_id": pid, "revision": rev, "spec": tl}
            payload = {
                "project_id": pid,
                "revision": rev,
                "scene_ids": [s.get("scene_id") for s in tl.get("scenes") or []],
                "warnings": [],
                "asset_check": {"ok": True},
            }
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "get_project":
            pid = str(args.get("project_id") or "")
            if pid not in self.projects:
                err = {"error": {"code": "PROJECT_NOT_FOUND", "message": f"Missing {pid}"}}
                return McpToolResult(name, True, json.dumps(err), err)
            p = copy.deepcopy(self.projects[pid])
            return McpToolResult(name, False, json.dumps(p), p)

        if name == "replace_scene_v5":
            pid = str(args.get("project_id") or "")
            sid = str(args.get("scene_id") or "")
            sc = copy.deepcopy(args.get("scene") or {})
            proj = self.projects[pid]
            scenes = proj["spec"].setdefault("scenes", [])
            for i, existing in enumerate(scenes):
                if existing.get("scene_id") == sid:
                    scenes[i] = sc
                    break
            else:
                scenes.append(sc)
            proj["revision"] = self._bump_rev()
            payload = {"project_id": pid, "revision": proj["revision"], "scene_ids": [s.get("scene_id") for s in scenes]}
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "propose_scene_edit":
            pid = str(args.get("project_id") or "")
            sid = str(args.get("scene_id") or "")
            patch = args.get("patch") or []
            tok = f"prop_{pid}_{sid}_{len(self.calls)}"
            self.jobs[tok] = {"project_id": pid, "scene_id": sid, "patch": copy.deepcopy(patch)}
            payload = {"proposal_token": tok, "project_id": pid, "scene_id": sid, "diff_count": len(patch)}
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "apply_scene_edit":
            pid = str(args.get("project_id") or "")
            tok = str(args.get("proposal_token") or "")
            prop = self.jobs.get(tok)
            if not prop:
                err = {"error": {"code": "PROPOSAL_NOT_FOUND", "message": tok}}
                return McpToolResult(name, True, json.dumps(err), err)
            proj = self.projects[pid]
            sid = prop["scene_id"]
            for sc in proj["spec"].get("scenes") or []:
                if sc.get("scene_id") == sid:
                    for op in prop["patch"]:
                        if op.get("op") == "replace" and str(op.get("path", "")).startswith("/layers/"):
                            parts = op["path"].strip("/").split("/")
                            lidx = int(parts[1])
                            field = parts[2]
                            sc["layers"][lidx][field] = op["value"]
            proj["revision"] = self._bump_rev()
            payload = {"status": "applied", "project_id": pid, "scene_id": sid, "revision": proj["revision"]}
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "render_still_v5":
            pid = str(args.get("project_id") or "")
            sid = str(args.get("scene_id") or "")
            proj = self.projects.get(pid) or {}
            sc = next((s for s in (proj.get("spec") or {}).get("scenes") or [] if s.get("scene_id") == sid), {})
            if sc.get("renderer", "2d") != "2d":
                err = {"error": {"code": "RENDERER_UNAVAILABLE", "message": f"Scene '{sid}' uses true 3D.", "hint": "Use render_project_v5 preview on T4."}}
                return McpToolResult(name, True, json.dumps(err), err)
            label = f"STILL:{sid[:18]}"
            txt_layers = [l.get("text") for l in (sc.get("layers") or []) if isinstance(l, dict) and l.get("text")]
            if txt_layers:
                label += f" | {str(txt_layers[0])[:32]}"
            b64 = make_test_png_b64(label)
            payload = {"still_id": f"stl_{len(self.calls)}", "scene_id": sid, "width": 640, "height": 360}
            return McpToolResult(name, False, json.dumps(payload), payload, images=[{"mimeType": "image/png", "data_b64": b64}])

        if name == "render_project_v5":
            self._job_seq += 1
            jid = f"job_mock_{self._job_seq:04d}"
            pid = str(args.get("project_id") or "")
            self.jobs[jid] = {
                "job_id": jid,
                "project_id": pid,
                "status": "ready",
                "mode": args.get("mode", "preview"),
                "gpu": args.get("gpu", "T4"),
                "scene_ids": args.get("scene_ids") or [],
                "actual_renderer": "moderngl_glsl_egl_gpu_v4_h264_nvenc_mock",
                "artifacts": [{"artifact_id": f"art_{jid}", "kind": "video_mp4"}],
            }
            payload = {"job_id": jid, "status": "queued", "mode": args.get("mode", "preview"), "gpu": "T4"}
            return McpToolResult(name, False, json.dumps(payload), payload)

        if name == "get_render_result":
            jid = str(args.get("job_id") or "")
            j = self.jobs.get(jid) or {"job_id": jid, "status": "failed"}
            return McpToolResult(name, False, json.dumps(j), j)

        if name in {"inspect_frame", "inspect_frame_range"}:
            jid = str(args.get("job_id") or "")
            fr = args.get("frame", 0)
            b64 = make_test_png_b64(f"INSPECT:{jid[:12]} F{fr}", color=(18, 42, 68))
            payload = {"job_id": jid, "artifact_id": f"art_insp_{fr}", "frame": fr, "near_blank": False}
            return McpToolResult(name, False, json.dumps(payload), payload, images=[{"mimeType": "image/png", "data_b64": b64}])

        if name == "get_quality_report":
            payload = {"passed": True, "issue_count": 0, "empty_frames": 0, "decode_check_passed": True}
            return McpToolResult(name, False, json.dumps(payload), payload)

        payload = {"ok": True, "tool": name}
        return McpToolResult(name, False, json.dumps(payload), payload)
