"""SenseNova multimodal agent harness with closed visual-feedback loop, surgical edit guard,
bounded retries, backend-suspend pause/resume, and strict tool/final-approval enforcement.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx

from editor.config import EditorSettings, redact_secrets
from editor.job_store import JobStore
from editor.models import DirectorBrief, EditorJobSummary, RevisionRequest, VisualInspectionFinding
from editor.skills import SkillLibrary
from editor.timing import narration_timestamps_to_captions, verify_unaffected_scenes_preserved
from editor.v5_mcp_client import V5BackendUnavailableError, V5McpClient
from editor.v5_tool_catalog import (
    VISUAL_INSPECTION_TOOLS,
    build_openai_tools_from_mcp,
    check_tool_policy,
)

_THINK_RE = re.compile(r"<think>(.*?)</think>", re.DOTALL | re.IGNORECASE)
_TOOL_CALL_XML_RE = re.compile(r"<tool_call>\s*(.*?)\s*</tool_call>", re.DOTALL | re.IGNORECASE)
_FUNC_XML_RE = re.compile(r"<function=([^>\s]+)>\s*(.*?)\s*</function>", re.DOTALL | re.IGNORECASE)
_PARAM_XML_RE = re.compile(r"<parameter=([^>\s]+)>\s*(.*?)\s*</parameter>", re.DOTALL | re.IGNORECASE)


def parse_qwen3_xml_tool_calls(content: str) -> tuple[str, list[dict[str, Any]]]:
    """Parse SenseNova/Qwen3.5 XML <tool_call><function=...><parameter=...> blocks if emitted raw."""
    if not content or "<tool_call>" not in content:
        return content, []
    calls: list[dict[str, Any]] = []
    for idx, tc_body in enumerate(_TOOL_CALL_XML_RE.findall(content), start=1):
        fm = _FUNC_XML_RE.search(tc_body)
        if not fm:
            continue
        fname = fm.group(1).strip()
        params_raw = fm.group(2)
        args: dict[str, Any] = {}
        for pname, pval in _PARAM_XML_RE.findall(params_raw):
            pv = pval.strip()
            try:
                args[pname.strip()] = json.loads(pv)
            except ValueError:
                args[pname.strip()] = pv
        calls.append(
            {
                "id": f"xmlcall_{idx}",
                "type": "function",
                "function": {"name": fname, "arguments": json.dumps(args)},
            }
        )
    cleaned = _TOOL_CALL_XML_RE.sub("", content).strip()
    return cleaned, calls


def strip_think(content: str) -> tuple[str, str]:
    thoughts = _THINK_RE.findall(content or "")
    cleaned = _THINK_RE.sub("", content or "").strip()
    return cleaned, "\n".join(t.strip() for t in thoughts if t.strip())


def extract_json_object(text: str) -> dict[str, Any] | None:
    if not text:
        return None
    s = text.strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s, flags=re.IGNORECASE | re.DOTALL).strip()
    try:
        obj = json.loads(s)
        return obj if isinstance(obj, dict) else None
    except ValueError:
        m = re.search(r"\{.*\}", s, re.DOTALL)
        if not m:
            return None
        try:
            obj = json.loads(m.group(0))
            return obj if isinstance(obj, dict) else None
        except ValueError:
            return None


class LLMBackend(Protocol):
    async def chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> dict[str, Any]: ...


class OpenAICompatibleLLM:
    """Talks to SenseNova vLLM / SGLang (or any OpenAI-compatible multimodal endpoint)."""

    def __init__(self, settings: EditorSettings):
        self.settings = settings

    async def chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if self.settings.sensenova_api_key:
            headers["Authorization"] = f"Bearer {self.settings.sensenova_api_key}"
        payload = {
            "model": self.settings.sensenova_model,
            "messages": messages,
            "tools": tools,
            "tool_choice": "auto",
            "temperature": temperature,
            "max_tokens": 4096,
        }
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=15.0)) as client:
            r = await client.post(
                f"{self.settings.sensenova_base_url}/v1/chat/completions",
                headers=headers,
                json=payload,
            )
            if r.status_code >= 400:
                raise RuntimeError(f"SenseNova LLM HTTP {r.status_code}: {redact_secrets(r.text[:350])}")
            return r.json()


class ColabVllmLLM:
    """Forwards OpenAI-compatible multimodal tool-calling requests to SenseNova vLLM on Colab G4 via Google OAuth.

    Never exposes a public Colab port or prints /content/sensenova_setup/vllm.key.
    """

    def __init__(self, settings: EditorSettings):
        from editor.colab_mcp_bridge import ColabMcpBridge

        self.settings = settings
        self.bridge = ColabMcpBridge(settings)
        self._rt_name: str | None = None

    async def _runtime(self) -> str:
        if not self._rt_name:
            rt = await self.bridge.discover_g4_runtime()
            self._rt_name = str(rt["name"])
        return self._rt_name

    async def chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> dict[str, Any]:
        import uuid

        rt_name = await self._runtime()
        req_id = uuid.uuid4().hex[:12]
        remote_req = f"content/sensenova_setup/req_{req_id}.json"
        payload = {
            "model": self.settings.sensenova_model,
            "messages": messages,
            "tools": tools,
            "tool_choice": "auto",
            "temperature": temperature,
            "max_tokens": 2048,
        }
        await self.bridge.upload_text(rt_name, json.dumps(payload), remote_req)
        code = f"""
import json, httpx
from pathlib import Path
req_p = Path('/{remote_req}')
key = Path('/content/sensenova_setup/vllm.key').read_text().strip()
try:
    body = json.loads(req_p.read_text(encoding='utf-8'))
    r = httpx.post(
        'http://127.0.0.1:{self.settings.sensenova_vllm_port}/v1/chat/completions',
        headers={{'Authorization': f'Bearer {{key}}', 'Content-Type': 'application/json'}},
        json=body,
        timeout=180.0,
    )
    print(json.dumps({{'status_code': r.status_code, 'body': r.json() if r.status_code == 200 else r.text[:400]}}))
finally:
    req_p.unlink(missing_ok=True)
"""
        res = await self.bridge.execute_code(rt_name, code, timeout_s=210.0, session_id="sensenova-vllm-proxy")
        out_raw = (res.get("stdout") or "").strip().splitlines()
        if not out_raw:
            raise RuntimeError(f"ColabVllmLLM empty response: {redact_secrets(str(res.get('stderr') or '')[:250])}")
        wrapper = json.loads(out_raw[-1])
        if wrapper.get("status_code") != 200:
            raise RuntimeError(f"SenseNova Colab vLLM HTTP {wrapper.get('status_code')}: {redact_secrets(str(wrapper.get('body'))[:300])}")
        return wrapper["body"]


class DefaultMockLLM:
    """Deterministic Phase 1 zero-GPU mock SenseNova editor agent.

    Exercises real V5 MCP tool discovery, pre-computed caption alignment, validation,
    preview rendering, visual inspection, and surgical revisions without spending GPU credits.
    """

    def __init__(self) -> None:
        self._state: dict[str, int] = {}

    async def chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> dict[str, Any]:
        # Count tool responses received so far to advance deterministically
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        step = len(tool_msgs)
        last_user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
        user_text = str(last_user.get("content") or "")

        if "REVISION REQUEST" in user_text:
            return self._revision_step(messages, tool_msgs, step)
        return self._create_step(messages, tool_msgs, step)

    def _msg_tc(self, call_id: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": call_id,
                                "type": "function",
                                "function": {"name": name, "arguments": json.dumps(args)},
                            }
                        ],
                    }
                }
            ]
        }

    def _msg_final(self, payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": json.dumps(payload),
                    }
                }
            ]
        }

    def _create_step(self, messages: list[dict[str, Any]], tool_msgs: list[dict[str, Any]], step: int) -> dict[str, Any]:
        first_user = next((m for m in messages if m.get("role") == "user"), {})
        raw_ctx = extract_json_object(str(first_user.get("content") or "")) or {}
        brief = raw_ctx.get("brief") or {}
        auto_caps = raw_ctx.get("computed_captions") or {}
        title = brief.get("title") or "SenseNova Mock Project"
        w = int(brief.get("width") or 1920)
        h = int(brief.get("height") or 1080)
        fps = int(brief.get("fps") or 30)
        assets = [a.get("filename") for a in (brief.get("source_assets") or []) if a.get("filename")]
        shots = brief.get("storyboard") or [{"shot_id": "s1", "duration_s": 5.0, "renderer": "2d", "visual_notes": title, "exact_copy": [title]}]

        scenes = []
        for idx, sh in enumerate(shots):
            sid = sh.get("scene_id") or f"scn_{idx+1:02d}_{sh.get('shot_id', 'shot')}"
            dur_f = max(1, int(round(float(sh.get("duration_s") or 5.0) * fps)))
            layers = []
            if assets:
                layers.append(
                    {
                        "layer_id": f"bg_{idx+1}",
                        "type": "image",
                        "z_index": 0,
                        "start_frame": 0,
                        "end_frame": dur_f,
                        "width": w,
                        "height": h,
                        "transform": {"x": 0, "y": 0},
                        "asset_src": assets[idx % len(assets)],
                    }
                )
            layers.append(
                {
                    "layer_id": f"scrim_{idx+1}",
                    "type": "gradient",
                    "z_index": 1,
                    "start_frame": 0,
                    "end_frame": dur_f,
                    "width": w,
                    "height": h,
                    "gradient": {
                        "kind": "linear",
                        "angle": 90,
                        "stops": [
                            {"at": 0.0, "color": "rgba(6,10,18,0.12)"},
                            {"at": 1.0, "color": "rgba(6,10,18,0.88)"},
                        ],
                    },
                }
            )
            copy_txt = (sh.get("exact_copy") or [title])[0]
            layers.append(
                {
                    "layer_id": f"title_{idx+1}",
                    "type": "text",
                    "z_index": 5,
                    "start_frame": 0,
                    "end_frame": dur_f,
                    "width": w - 160,
                    "height": 96,
                    "transform": {"x": 80, "y": max(80, h - 220)},
                    "text": copy_txt,
                    "color": "#F8FAFC",
                    "text_style": {"font_size": 48, "font_weight": 700},
                }
            )
            for cap in auto_caps.get(sid) or []:
                layers.append(cap)
            scenes.append({"scene_id": sid, "duration_frames": dur_f, "renderer": sh.get("renderer", "2d"), "layers": layers})

        timeline = {
            "schema_version": "5.0.0",
            "title": title,
            "width": w,
            "height": h,
            "fps": fps,
            "aspect_preset": brief.get("aspect_preset", "16:9"),
            "scenes": scenes,
            "audio_tracks": [],
        }

        if step == 0:
            return self._msg_tc("tc_val", "validate_timeline", {"timeline": timeline})
        if step == 1:
            return self._msg_tc("tc_create", "create_project_v5", {"timeline": timeline})

        # Recover project_id / revision / preview job from previous tool outputs
        project_id = None
        revision = None
        preview_job_id = None
        for tm in tool_msgs:
            obj = extract_json_object(str(tm.get("content") or "")) or {}
            if obj.get("project_id") and not project_id:
                project_id = obj["project_id"]
            if obj.get("revision"):
                revision = obj["revision"]
            if obj.get("job_id") and not preview_job_id:
                preview_job_id = obj["job_id"]

        first_sid = scenes[0]["scene_id"]
        if step == 2:
            return self._msg_tc(
                "tc_still",
                "render_still_v5",
                {"project_id": project_id, "scene_id": first_sid, "frames": [0, max(1, scenes[0]["duration_frames"] // 2)], "scale": 0.5},
            )
        if step == 3:
            return self._msg_tc(
                "tc_render",
                "render_project_v5",
                {"project_id": project_id, "mode": "preview", "gpu": "T4", "request_id": f"mock_{project_id}"},
            )
        if step == 4:
            return self._msg_tc("tc_poll", "get_render_result", {"job_id": preview_job_id})
        if step == 5:
            return self._msg_tc("tc_inspect", "inspect_frame", {"job_id": preview_job_id, "frame": 15})
        return self._msg_final(
            {
                "summary": f"Built and visually verified '{title}' on V5 (mock SenseNova loop).",
                "project_id": project_id,
                "revision": revision,
                "preview_job_id": preview_job_id,
                "assets_used": assets,
                "visual_inspections": [
                    {
                        "pass_number": 1,
                        "timestamp_s": 0.5,
                        "frame": 15,
                        "scene_id": first_sid,
                        "layer_id": "title_1",
                        "severity": "ok",
                        "issue": "Text readable, contrast crisp, asset frame aligned.",
                        "recommended_fix": "",
                    }
                ],
                "pending_issues": [],
            }
        )

    def _revision_step(self, messages: list[dict[str, Any]], tool_msgs: list[dict[str, Any]], step: int) -> dict[str, Any]:
        if step == 0:
            return self._msg_tc("tc_rev_get", "get_project", {})
        return self._msg_final(
            {
                "summary": "Revision applied via mock LLM.",
                "visual_inspections": [
                    {
                        "pass_number": 1,
                        "timestamp_s": 0.0,
                        "frame": 0,
                        "scene_id": "scn_01",
                        "severity": "ok",
                        "issue": "Checked updated frame.",
                        "recommended_fix": "",
                    }
                ],
                "pending_issues": [],
            }
        )


@dataclass
class RunMetrics:
    turns: int = 0
    tool_calls: int = 0
    tool_errors: int = 0
    visual_inspections_completed: int = 0
    premature_finishes_blocked: int = 0
    render_dispatches: int = 0
    unnecessary_rerenders: int = 0
    started_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "turns": self.turns,
            "tool_calls": self.tool_calls,
            "tool_errors": self.tool_errors,
            "visual_inspections_completed": self.visual_inspections_completed,
            "premature_finishes_blocked": self.premature_finishes_blocked,
            "render_dispatches": self.render_dispatches,
            "unnecessary_rerenders": self.unnecessary_rerenders,
            "latency_s": round(time.time() - self.started_at, 3),
        }


class SenseNovaEditorHarness:
    def __init__(
        self,
        settings: EditorSettings,
        store: JobStore,
        v5_client: V5McpClient,
        skills: SkillLibrary,
        llm: LLMBackend | None = None,
    ):
        self.settings = settings
        self.store = store
        self.v5 = v5_client
        self.skills = skills
        self.llm: LLMBackend = llm or (
            ColabVllmLLM(settings)
            if settings.sensenova_mode == "colab_vllm"
            else (OpenAICompatibleLLM(settings) if settings.sensenova_mode == "openai_compatible" else DefaultMockLLM())
        )

    async def _discover_tools(self) -> list[dict[str, Any]]:
        mcp_tools = await self.v5.list_tools()
        return build_openai_tools_from_mcp(mcp_tools)

    async def run_job(self, job_id: str, *, revision_request: RevisionRequest | None = None) -> EditorJobSummary:
        raw = self.store.get_job_raw(job_id)
        if not raw:
            raise KeyError(f"Editor job '{job_id}' not found")
        summary: EditorJobSummary = raw["summary"]
        brief: DirectorBrief = raw["brief"]
        checkpoint: dict[str, Any] = dict(raw["checkpoint"] or {})

        if self.store.is_cancelled(job_id):
            return self.store.get_job(job_id)  # type: ignore[return-value]

        # 1. MANDATORY real V5 backend health check before starting/resuming
        health = await self.v5.check_backend_health()
        if not health.get("available"):
            retry_s = int(health.get("retry_after_seconds") or self.settings.v5_retry_after_seconds)
            checkpoint["paused_from_stage"] = summary.stage
            checkpoint["pending_revision"] = revision_request.model_dump() if revision_request else checkpoint.get("pending_revision")
            return self.store.update_job(
                job_id,
                status="paused_backend_unavailable",
                stage="waiting_for_v5_backend",
                backend_status=health,
                retry_after_seconds=retry_s,
                checkpoint=checkpoint,
                error={
                    "code": "STUDIO_SUSPENDED_OR_UNREACHABLE",
                    "message": "Actual V5 backend is suspended or unreachable; job state preserved safely for resume.",
                },
            )

        # Restore pending revision if resuming after backend outage
        if revision_request is None and checkpoint.get("pending_revision"):
            revision_request = RevisionRequest.model_validate(checkpoint["pending_revision"])

        is_revision = revision_request is not None or bool(brief.existing_project_id)
        self.store.update_job(
            job_id,
            status="revising" if is_revision else "running",
            stage="discovering_v5_tools",
            progress=0.08,
            backend_status=health,
            clear_retry_after=True,
            clear_error=True,
        )

        # Check explicit final approval record (never auto-approved)
        final_approval = self.store.get_valid_final_approval(job_id, expected_revision=summary.revision)
        final_approved = final_approval is not None

        metrics = RunMetrics()
        project_id = summary.project_id or brief.existing_project_id
        current_rev = summary.revision
        preview_job_id = summary.preview_job_id
        assets_used = list(summary.assets_used or [a.filename for a in brief.source_assets])
        visual_inspections: list[dict[str, Any]] = list(summary.visual_inspections or [])
        inspected_this_revision = 0
        before_spec: dict[str, Any] | None = None
        allowed_changed_scenes: set[str] = set()

        if is_revision and revision_request:
            allowed_changed_scenes = {r.scene_id for r in revision_request.affected_ranges if r.scene_id}
        elif brief.target_scene_ids:
            allowed_changed_scenes = set(brief.target_scene_ids)

        try:
            openai_tools = await self._discover_tools()
            if project_id and is_revision:
                res_proj = await self.v5.call_tool("get_project", {"project_id": project_id})
                if isinstance(res_proj.data, dict):
                    before_spec = res_proj.data.get("spec") or res_proj.data.get("timeline") or res_proj.data
                    if not current_rev and res_proj.data.get("revision"):
                        current_rev = str(res_proj.data["revision"])
        except V5BackendUnavailableError as exc:
            checkpoint["paused_from_stage"] = "discovering_v5_tools"
            checkpoint["pending_revision"] = revision_request.model_dump() if revision_request else None
            return self.store.update_job(
                job_id,
                status="paused_backend_unavailable",
                stage="waiting_for_v5_backend",
                retry_after_seconds=exc.retry_after_seconds,
                checkpoint=checkpoint,
                error={"code": "STUDIO_SUSPENDED_OR_UNREACHABLE", "message": str(exc)},
            )
        except Exception as exc:
            return self.store.update_job(
                job_id,
                status="failed",
                stage="failed",
                metrics=metrics.to_dict(),
                error={"code": "TOOL_DISCOVERY_FAILED", "message": redact_secrets(str(exc)[:400])},
            )

        # Build deterministic narration captions so the LLM never guesses frame math
        preview_scenes = [
            {
                "scene_id": sh.scene_id or f"scn_{i+1:02d}_{sh.shot_id}",
                "duration_frames": max(1, int(round(sh.duration_s * brief.fps))),
            }
            for i, sh in enumerate(brief.storyboard)
        ]
        computed_captions = (
            narration_timestamps_to_captions(
                brief.narration_timestamps,
                preview_scenes,
                brief.fps,
                width=brief.width,
                height=brief.height,
                safe_margin_px=brief.constraints.safe_margin_px,
            )
            if brief.narration_timestamps and preview_scenes
            else {}
        )

        # Restore saved messages checkpoint if resuming mid-loop
        messages: list[dict[str, Any]] = checkpoint.get("messages") or []
        if not messages:
            sys_prompt = self.skills.compose_system_prompt(brief)
            messages = [{"role": "system", "content": sys_prompt}]
            if revision_request:
                user_payload = {
                    "task": "REVISION REQUEST — apply surgical edits ONLY to affected ranges and preserve unaffected shots.",
                    "project_id": project_id,
                    "expected_revision": current_rev,
                    "feedback": revision_request.feedback,
                    "affected_ranges": [r.model_dump() for r in revision_request.affected_ranges],
                    "preserve_unaffected_shots": revision_request.preserve_unaffected_shots,
                    "allowed_scene_ids": sorted(allowed_changed_scenes),
                }
            else:
                user_payload = {
                    "task": "CREATE AND VISUALLY VERIFY V5 PROJECT PREVIEW",
                    "brief": brief.model_dump(mode="json"),
                    "computed_captions": computed_captions,
                }
            messages.append({"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)})
        elif revision_request:
            messages.append(
                {
                    "role": "user",
                    "content": json.dumps(
                        {
                            "task": "REVISION REQUEST — apply surgical edits ONLY to affected ranges and preserve unaffected shots.",
                            "project_id": project_id,
                            "expected_revision": current_rev,
                            "feedback": revision_request.feedback,
                            "affected_ranges": [r.model_dump() for r in revision_request.affected_ranges],
                            "preserve_unaffected_shots": revision_request.preserve_unaffected_shots,
                        },
                        ensure_ascii=False,
                    ),
                }
            )

        tool_retry_counts: dict[str, int] = {}
        final_payload: dict[str, Any] | None = None
        seen_render_keys: set[str] = set()

        for turn in range(1, self.settings.max_turns + 1):
            if self.store.is_cancelled(job_id):
                return self.store.get_job(job_id)  # type: ignore[return-value]

            metrics.turns = turn
            self.store.update_job(
                job_id,
                stage=f"agent_turn_{turn}",
                progress=min(0.92, 0.12 + 0.05 * turn),
                project_id=project_id,
                revision=current_rev,
                preview_job_id=preview_job_id,
                checkpoint={
                    "messages": messages[-24:],
                    "project_id": project_id,
                    "revision": current_rev,
                    "preview_job_id": preview_job_id,
                    "pending_revision": revision_request.model_dump() if revision_request else None,
                },
                metrics=metrics.to_dict(),
            )

            try:
                llm_resp = await self.llm.chat_completion(messages=messages, tools=openai_tools)
            except Exception as exc:
                msg = redact_secrets(str(exc)[:400])
                low = msg.lower()
                if any(k in low for k in ("no active colab runtime", "colab runtime", "connection refused", "vllm http 502", "vllm http 503", "not found")):
                    checkpoint.update(
                        {
                            "messages": messages[-24:],
                            "project_id": project_id,
                            "revision": current_rev,
                            "preview_job_id": preview_job_id,
                            "pending_revision": revision_request.model_dump() if revision_request else None,
                        }
                    )
                    return self.store.update_job(
                        job_id,
                        status="paused_gpu_offline",
                        stage="waiting_for_gpu",
                        project_id=project_id,
                        revision=current_rev,
                        preview_job_id=preview_job_id,
                        checkpoint=checkpoint,
                        metrics=metrics.to_dict(),
                        error={
                            "code": "GPU_OFFLINE",
                            "message": f"Colab GPU/SenseNova is offline ({msg}). Job state saved safely — call gpu_start explicitly, then editor_resume_job.",
                        },
                    )
                return self.store.update_job(
                    job_id,
                    status="failed",
                    stage="llm_error",
                    metrics=metrics.to_dict(),
                    error={"code": "LLM_REQUEST_FAILED", "message": msg},
                )

            choice_msg = ((llm_resp.get("choices") or [{}])[0]).get("message") or {}
            raw_content = str(choice_msg.get("content") or "")
            cleaned_content, _ = strip_think(raw_content)
            tool_calls = list(choice_msg.get("tool_calls") or [])
            if not tool_calls and "<tool_call>" in cleaned_content:
                cleaned_content, tool_calls = parse_qwen3_xml_tool_calls(cleaned_content)

            if tool_calls:
                messages.append(
                    {
                        "role": "assistant",
                        "content": cleaned_content,
                        "tool_calls": tool_calls,
                    }
                )
                pending_images: list[dict[str, str]] = []
                for tc in tool_calls:
                    if self.store.is_cancelled(job_id):
                        return self.store.get_job(job_id)  # type: ignore[return-value]

                    tc_id = str(tc.get("id") or f"tc_{metrics.tool_calls+1}")
                    fn = tc.get("function") or {}
                    tname = str(fn.get("name") or "").strip()
                    raw_args = fn.get("arguments")
                    try:
                        args = json.loads(raw_args) if isinstance(raw_args, str) else (raw_args or {})
                        if not isinstance(args, dict):
                            raise ValueError("Tool arguments must be a JSON object")
                    except Exception as exc:
                        metrics.tool_errors += 1
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": json.dumps({"error": {"code": "INVALID_TOOL_ARGS", "message": str(exc)}}),
                            }
                        )
                        continue

                    # Enforce strict allowlist, T4-only preview gate, and audio <= 0.12
                    allowed, reason = check_tool_policy(tname, args, final_render_approved=final_approved)
                    if not allowed:
                        metrics.tool_errors += 1
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": json.dumps({"error": {"code": "POLICY_BLOCKED", "message": reason}}),
                            }
                        )
                        continue

                    # Track duplicate render dispatches (avoid unnecessary rerenders)
                    if tname == "render_project_v5":
                        rkey = json.dumps(
                            {
                                "project_id": args.get("project_id") or project_id,
                                "revision": current_rev,
                                "scene_ids": sorted(args.get("scene_ids") or []),
                                "mode": args.get("mode", "preview"),
                            },
                            sort_keys=True,
                        )
                        metrics.render_dispatches += 1
                        if rkey in seen_render_keys:
                            metrics.unnecessary_rerenders += 1
                        seen_render_keys.add(rkey)

                    metrics.tool_calls += 1
                    try:
                        tres = await self.v5.call_tool(tname, args)
                    except V5BackendUnavailableError as exc:
                        checkpoint.update(
                            {
                                "messages": messages[-24:],
                                "project_id": project_id,
                                "revision": current_rev,
                                "preview_job_id": preview_job_id,
                                "pending_revision": revision_request.model_dump() if revision_request else None,
                            }
                        )
                        return self.store.update_job(
                            job_id,
                            status="paused_backend_unavailable",
                            stage="waiting_for_v5_backend",
                            project_id=project_id,
                            revision=current_rev,
                            preview_job_id=preview_job_id,
                            retry_after_seconds=exc.retry_after_seconds,
                            checkpoint=checkpoint,
                            metrics=metrics.to_dict(),
                            error={"code": "STUDIO_SUSPENDED_OR_UNREACHABLE", "message": str(exc)},
                        )
                    except Exception as exc:
                        metrics.tool_errors += 1
                        cnt = tool_retry_counts.get(tname, 0) + 1
                        tool_retry_counts[tname] = cnt
                        if cnt > self.settings.max_tool_retries:
                            return self.store.update_job(
                                job_id,
                                status="failed",
                                stage="retry_budget_exceeded",
                                project_id=project_id,
                                revision=current_rev,
                                preview_job_id=preview_job_id,
                                metrics=metrics.to_dict(),
                                error={
                                    "code": "MAX_TOOL_RETRIES_EXCEEDED",
                                    "message": f"Tool '{tname}' failed {cnt} times: {redact_secrets(str(exc)[:250])}",
                                },
                            )
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": json.dumps({"error": {"code": "TOOL_EXEC_ERROR", "message": redact_secrets(str(exc)[:300])}}),
                            }
                        )
                        continue

                    if tres.is_error:
                        metrics.tool_errors += 1

                    # Track project/revision/render state from actual V5 responses
                    data = tres.data if isinstance(tres.data, dict) else {}
                    if data.get("project_id"):
                        project_id = str(data["project_id"])
                    if data.get("revision") and tname in {
                        "create_project_v5",
                        "create_project_v5_from_asset",
                        "append_scenes_v5",
                        "replace_scene_v5",
                        "apply_scene_edit",
                        "replace_project_timeline",
                        "rollback_project",
                    }:
                        current_rev = str(data["revision"])
                        # Any new edit invalidates prior visual pass count for this revision
                        inspected_this_revision = 0
                    if tname == "render_project_v5" and data.get("job_id"):
                        if str(args.get("mode", "preview")).lower() == "final":
                            self.store.update_job(job_id, final_job_id=str(data["job_id"]))
                        else:
                            preview_job_id = str(data["job_id"])

                    # Track real visual inspections (native ImageContent returned!)
                    if tname in VISUAL_INSPECTION_TOOLS and not tres.is_error:
                        inspected_this_revision += 1
                        metrics.visual_inspections_completed += 1
                        for img in tres.images:
                            pending_images.append(img)
                        visual_inspections.append(
                            {
                                "pass_number": metrics.visual_inspections_completed,
                                "tool": tname,
                                "timestamp_s": float(args.get("timestamp_seconds") or 0.0),
                                "frame": int(args.get("frame") or (args.get("frames") or [0])[0]),
                                "scene_id": str(args.get("scene_id") or "rendered_preview"),
                                "layer_id": None,
                                "severity": "ok",
                                "issue": "ImageContent captured for model visual inspection.",
                                "evidence_artifact_id": str(data.get("artifact_id") or data.get("still_id") or ""),
                            }
                        )

                    # Keep tool text compact while preserving full metadata
                    tool_text = tres.text[:8000] if len(tres.text) > 8000 else (tres.text or json.dumps(data))
                    messages.append({"role": "tool", "tool_call_id": tc_id, "content": tool_text})

                # Feed native V5 rendered PNGs into the multimodal conversation so SenseNova sees real pixels!
                if pending_images:
                    parts: list[dict[str, Any]] = [
                        {
                            "type": "text",
                            "text": (
                                "Rendered frame image(s) attached. Inspect every label, contrast scrim, "
                                "measurement, margin, and alignment carefully before finalizing or editing."
                            ),
                        }
                    ]
                    for img in pending_images[:4]:
                        parts.append(
                            {
                                "type": "image_url",
                                "image_url": {"url": f"data:{img['mimeType']};base64,{img['data_b64']}"},
                            }
                        )
                    messages.append({"role": "user", "content": parts})
                continue

            # Model emitted a text reply (possible completion)
            parsed_final = extract_json_object(cleaned_content)
            # HARD GATE: never allow claiming completion without visually inspecting the latest revision!
            if inspected_this_revision == 0:
                metrics.premature_finishes_blocked += 1
                messages.append({"role": "assistant", "content": cleaned_content})
                messages.append(
                    {
                        "role": "user",
                        "content": (
                            "VISUAL_INSPECTION_REQUIRED: You have NOT visually inspected rendered frames for the "
                            "current revision yet. Call render_still_v5 (2D) or inspect_frame / inspect_frame_range "
                            "(after preview render) and verify real pixels before returning your final summary."
                        ),
                    }
                )
                continue

            final_payload = parsed_final or {"summary": cleaned_content[:1000], "pending_issues": []}
            break

        if final_payload is None:
            return self.store.update_job(
                job_id,
                status="failed",
                stage="max_turns_exceeded",
                project_id=project_id,
                revision=current_rev,
                preview_job_id=preview_job_id,
                visual_inspections=visual_inspections,
                metrics=metrics.to_dict(),
                error={"code": "MAX_TURNS_EXCEEDED", "message": f"Stopped after {self.settings.max_turns} turns without completion."},
            )

        # Merge structured visual inspection findings reported by SenseNova (validated via Pydantic)
        reported_findings = final_payload.get("visual_inspections") or []
        for rf in reported_findings:
            if not isinstance(rf, dict):
                continue
            try:
                validated = VisualInspectionFinding.model_validate(
                    {
                        "pass_number": int(rf.get("pass_number") or 1),
                        "timestamp_s": float(rf.get("timestamp_s") or 0.0),
                        "frame": int(rf.get("frame") or 0),
                        "scene_id": str(rf.get("scene_id") or "scene"),
                        "layer_id": rf.get("layer_id"),
                        "severity": rf.get("severity") if rf.get("severity") in {"blocker", "major", "minor", "ok"} else "ok",
                        "issue": str(rf.get("issue") or "Inspected"),
                        "recommended_fix": str(rf.get("recommended_fix") or ""),
                        "evidence_artifact_id": rf.get("evidence_artifact_id"),
                    }
                )
                visual_inspections.append(validated.model_dump())
            except Exception:
                continue

        # Verify unaffected scenes remained untouched on targeted revisions
        unaffected_ok: bool | None = None
        changed_scene_ids: list[str] = []
        if is_revision and project_id and before_spec and (revision_request is None or revision_request.preserve_unaffected_shots):
            try:
                after_res = await self.v5.call_tool("get_project", {"project_id": project_id})
                after_spec = (
                    (after_res.data.get("spec") or after_res.data.get("timeline") or after_res.data)
                    if isinstance(after_res.data, dict)
                    else None
                )
                diff = verify_unaffected_scenes_preserved(before_spec, after_spec, allowed_changed_scenes)
                unaffected_ok = diff["preserved"]
                changed_scene_ids = diff["changed_scene_ids"]
            except Exception:
                unaffected_ok = None

        raw_pending = list(final_payload.get("pending_issues") or [])
        pending_issues: list[dict[str, Any]] = []
        for item in raw_pending:
            if isinstance(item, dict):
                pending_issues.append(item)
            elif item is not None:
                pending_issues.append({"code": "MODEL_NOTE", "message": str(item)[:1000]})
        if unaffected_ok is False:
            pending_issues.append(
                {
                    "code": "UNAFFECTED_SCENE_MODIFIED",
                    "message": "One or more scenes outside allowed_scene_ids were modified during targeted revision.",
                }
            )

        self.store.record_revision(
            job_id,
            v5_revision=current_rev,
            trigger="revision" if revision_request else "initial",
            changed_scene_ids=changed_scene_ids,
            unaffected_scenes_verified=unaffected_ok,
            visual_pass_count=metrics.visual_inspections_completed,
            notes=str(final_payload.get("summary") or "")[:300],
        )

        final_status = "final_ready" if (final_approved and self.store.get_job(job_id).final_job_id) else "ready_for_review"  # type: ignore[union-attr]
        return self.store.update_job(
            job_id,
            status=final_status,
            stage="completed",
            progress=1.0,
            project_id=project_id or final_payload.get("project_id"),
            revision=current_rev or final_payload.get("revision"),
            preview_status="ready" if preview_job_id else None,
            preview_job_id=preview_job_id or final_payload.get("preview_job_id"),
            assets_used=final_payload.get("assets_used") or assets_used,
            visual_inspections=visual_inspections,
            pending_issues=pending_issues,
            unaffected_scenes_preserved=unaffected_ok,
            checkpoint={"pending_revision": None, "project_id": project_id, "revision": current_rev},
            metrics=metrics.to_dict(),
            clear_error=True,
        )
