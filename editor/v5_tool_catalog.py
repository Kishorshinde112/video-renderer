"""Authoritative mapping of KishorLab Video Studio V5.1 MCP tools.

Zero invented tool names. Only tools actually exposed by https://studio-mcp.kishorlab.dev/mcp
(and native V5.1 staging) appear here. Publishing, Telegram, and unapproved final renders are
strictly blocked at the harness boundary.
"""

from __future__ import annotations

from typing import Any

# Read-only / inspection tools SenseNova may always call
ALLOWED_READ_TOOLS: frozenset[str] = frozenset(
    {
        "start_here",
        "get_timeline_schema",
        "get_recipes",
        "get_creative_capabilities",
        "get_asset_catalog",
        "list_projects",
        "get_project",
        "get_scene",
        "get_layer",
        "get_gpu_status",
        "get_worker_status",
        "validate_timeline",
        "render_still_v5",
        "get_render_result",
        "get_render_progress",
        "get_quality_report",
        "inspect_frame",
        "inspect_frame_range",
        "get_audio_preview",
        "issue_result_link",
        "list_revisions",
    }
)

# Project authoring & surgical editing tools
ALLOWED_WRITE_TOOLS: frozenset[str] = frozenset(
    {
        "register_asset",
        "create_project_v5",
        "create_project_v5_from_asset",
        "append_scenes_v5",
        "replace_scene_v5",
        "propose_scene_edit",
        "apply_scene_edit",
        "rollback_project",
        "replace_project_timeline",
        "concat_renders_v5",
        "cancel_render",
        "resume_render",
        "request_approval",
    }
)

# Guarded render dispatch tool (preview/T4 only unless explicit FinalApprovalRecord exists!)
GUARDED_RENDER_TOOLS: frozenset[str] = frozenset({"render_project_v5"})

# Hard-blocked tools: never exposed to or callable by SenseNova
HARD_BLOCKED_TOOLS: frozenset[str] = frozenset(
    {
        "render_business_reel",
        "send_telegram",
        "send_telegram_video",
        "publish_video",
        "publish_project",
        "delete_project",
    }
)

VISUAL_INSPECTION_TOOLS: frozenset[str] = frozenset(
    {"render_still_v5", "inspect_frame", "inspect_frame_range"}
)

ALL_ALLOWED_EDITOR_TOOLS: frozenset[str] = (
    ALLOWED_READ_TOOLS | ALLOWED_WRITE_TOOLS | GUARDED_RENDER_TOOLS
)

# Exact parameter hints for OpenAI function-calling schema generation (fallback when
# a mock or minimal MCP server omits full JSON Schema properties).
_CANONICAL_TOOL_DESCRIPTIONS: dict[str, str] = {
    "start_here": "Return V5 routing table, critical rules, and limits table.",
    "get_timeline_schema": "Return compact schema index or targeted section (e.g. 'audio', 'camera', 'layer:text', 'layer:object_3d').",
    "get_recipes": "Return tested copy-paste V5 recipes or 3 complete 30-45s example timelines.",
    "get_creative_capabilities": "Inspect enabled V5 rendering, 3D, audio, and asset features.",
    "get_asset_catalog": "Search registered assets and Studio library files (use query filter like 'HC_VO05-').",
    "list_projects": "List owner-scoped V5 projects.",
    "get_project": "Read a V5 project timeline spec and revision.",
    "get_scene": "Read a single scene specification and its layer IDs.",
    "get_layer": "Read a single layer specification, keyframes, and constraints.",
    "get_gpu_status": "Read-only check of Colab T4 GPU configuration and on-demand status.",
    "get_worker_status": "Read-only check of V5 worker status.",
    "validate_timeline": "Validate a TimelineV5 JSON and return issues + teaching warnings with fix_hint.",
    "render_still_v5": "Fast 2D CPU check (~1-3s, 1-6 frames, scale 0.5|1) returning native PNG ImageContent. Refuses 3D scenes.",
    "get_render_result": "Poll render job status (queued|running|ready|failed|cancelled|timed_out — 'ready' is success).",
    "get_render_progress": "Read detailed render progress.",
    "get_quality_report": "Fetch automated QC report for a completed render job.",
    "inspect_frame": "Extract an exact rendered frame PNG as native ImageContent for visual inspection.",
    "inspect_frame_range": "Extract a timestamped contact sheet PNG or frame range from a rendered MP4.",
    "get_audio_preview": "Extract an audio preview clip from a rendered MP4.",
    "issue_result_link": "Mint a private expiring signed HTTPS download URL for a ready artifact.",
    "list_revisions": "List immutable revisions of a V5 project.",
    "register_asset": "Register a Studio library asset or timeline JSON for V5 use.",
    "create_project_v5": "Create a new editable V5 project (compact response by default).",
    "create_project_v5_from_asset": "Create a V5 project from an uploaded .json timeline asset.",
    "append_scenes_v5": "Append 1..60 scenes atomically with expected_revision check.",
    "replace_scene_v5": "Replace a single scene by scene_id atomically with expected_revision check.",
    "propose_scene_edit": "Propose a surgical RFC 6902 JSON Patch edit for one scene (preserves unaffected shots).",
    "apply_scene_edit": "Apply a validated scene edit proposal atomically with expected_revision check.",
    "rollback_project": "Roll back a V5 project to a previous immutable revision.",
    "replace_project_timeline": "Atomically replace a full project timeline (inline or timeline_asset).",
    "concat_renders_v5": "Join 2..30 completed render job MP4s with audio continuity (zero GPU).",
    "cancel_render": "Cancel a queued or running V5 render job.",
    "resume_render": "Resume a partially completed V5 render job.",
    "request_approval": "Create an owner approval request URL when APPROVAL_REQUIRED is returned.",
    "render_project_v5": "Dispatch a V5 Colab T4 render job (mode='preview' only unless final render is explicitly approved).",
}


def check_tool_policy(
    tool_name: str,
    arguments: dict[str, Any] | None,
    *,
    final_render_approved: bool = False,
) -> tuple[bool, str | None]:
    """Validate whether SenseNova is permitted to execute this V5 MCP tool & arguments."""
    name = (tool_name or "").strip()
    args = arguments or {}

    if name in HARD_BLOCKED_TOOLS:
        return False, f"Tool '{name}' is hard-blocked for the AI video editor agent (no publishing/Telegram/deletion)."
    if name not in ALL_ALLOWED_EDITOR_TOOLS:
        return False, f"Tool '{name}' is not in the authoritative V5.1 editor tool allowlist."

    if name == "render_project_v5":
        mode = str(args.get("mode") or "preview").strip().lower()
        gpu = str(args.get("gpu") or "T4").strip().upper()
        if gpu != "T4":
            return False, f"Only gpu='T4' is permitted for V5 renders (got '{gpu}')."
        if mode == "final" and not final_render_approved:
            return False, (
                "mode='final' is blocked until an authorized director explicitly calls editor_approve_final. "
                "Use mode='preview' for editing and visual review."
            )
        if mode not in {"preview", "final"}:
            return False, f"Unsupported render mode '{mode}'."

    if name in {"validate_timeline", "create_project_v5", "replace_project_timeline"}:
        tl = args.get("timeline")
        if isinstance(tl, dict):
            tracks = tl.get("audio_tracks") or []
            has_vo = any(isinstance(t, dict) and t.get("kind") == "voiceover" for t in tracks)
            if has_vo:
                for t in tracks:
                    if isinstance(t, dict) and t.get("kind") == "music":
                        vol = float(t.get("volume", 1.0))
                        if vol > 0.12:
                            return False, (
                                f"Music track '{t.get('track_id', '?')}' volume {vol} exceeds 0.12 limit "
                                "while voiceover is present. Lower volume to 0.08-0.10."
                            )

    return True, None


def build_openai_tools_from_mcp(mcp_tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Convert discovered MCP tools/list entries into OpenAI function schemas (allowlist-filtered)."""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for t in mcp_tools:
        name = str(t.get("name") or "").strip()
        if not name or name in seen or name in HARD_BLOCKED_TOOLS or name not in ALL_ALLOWED_EDITOR_TOOLS:
            continue
        seen.add(name)
        desc = str(t.get("description") or _CANONICAL_TOOL_DESCRIPTIONS.get(name) or name)
        params = t.get("inputSchema")
        if not isinstance(params, dict) or params.get("type") != "object":
            params = {"type": "object", "properties": {}}
        if name == "render_project_v5":
            desc = (
                f"{desc} [GUARDED: gpu='T4' only; mode='preview' only unless director explicitly approved final render.]"
            )
        out.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": desc[:1000],
                    "parameters": params,
                },
            }
        )
    return out
