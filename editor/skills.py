"""Skill pack loader and system-prompt composer for SenseNova V5 Editor."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from editor.models import DirectorBrief

_SKILL_FILES = {
    "v5_editor_core": ("v5_editor_core.md", "editor://skills/v5-editor-core", "Core V5 declarative editing workflow adapted from OpenSenseNova code-video"),
    "maritime_documentary": ("maritime_documentary.md", "editor://skills/maritime-documentary", "Maritime documentary & deck training accuracy rules (labels, measurements, rank stripes)"),
    "technical_explainer": ("technical_explainer.md", "editor://skills/technical-explainer", "Technical explainer, callout leader lines, and true-3D cutaway standards"),
    "saas_motion_graphics": ("saas_motion_graphics.md", "editor://skills/saas-motion-graphics", "Premium SaaS kinetic typography, UI choreography, and audio ducking"),
}


class SkillLibrary:
    def __init__(self, skills_dir: Path):
        self.skills_dir = skills_dir

    def list_skills(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for skill_id, (filename, uri, description) in _SKILL_FILES.items():
            fp = self.skills_dir / filename
            out.append(
                {
                    "skill_id": skill_id,
                    "filename": filename,
                    "uri": uri,
                    "description": description,
                    "available": fp.is_file(),
                    "bytes": fp.stat().st_size if fp.is_file() else 0,
                }
            )
        return out

    def read_skill(self, skill_id: str) -> str:
        entry = _SKILL_FILES.get(skill_id)
        if not entry:
            raise KeyError(f"Unknown skill '{skill_id}'")
        fp = self.skills_dir / entry[0]
        if not fp.is_file():
            raise FileNotFoundError(f"Skill file missing: {fp.name}")
        return fp.read_text(encoding="utf-8")

    def read_by_uri(self, uri: str) -> tuple[str, str]:
        for skill_id, (_, s_uri, _) in _SKILL_FILES.items():
            if uri == s_uri:
                return "text/markdown", self.read_skill(skill_id)
        if uri == "editor://docs/architecture":
            return (
                "text/markdown",
                "# SenseNova V5 Editor Architecture\n\n"
                "Any MCP-compatible AI Director (Claude, ChatGPT, Gemini, Antigravity, n8n) -> "
                "Authenticated Editor MCP (`127.0.0.1:8120/mcp`) -> "
                "SenseNova 6.8 Code2Video 27B (Colab G4, 32K-64K initial ctx, explicit Option A mode switch) -> "
                "Existing KishorLab Video Studio V5 MCP (63 tools, T4 GPU-only previews) -> "
                "Closed visual-feedback loop -> Targeted corrections -> Director final approval.\n",
            )
        raise KeyError(f"Unknown resource URI: {uri}")

    def list_resources(self) -> list[dict[str, str]]:
        resources = [
            {
                "uri": uri,
                "name": sid,
                "title": sid.replace("_", " ").title(),
                "description": desc,
                "mimeType": "text/markdown",
            }
            for sid, (_, uri, desc) in _SKILL_FILES.items()
        ]
        resources.append(
            {
                "uri": "editor://docs/architecture",
                "name": "architecture",
                "title": "SenseNova V5 Editor Architecture",
                "description": "Model-agnostic Director -> SenseNova Editor -> V5 rendering architecture.",
                "mimeType": "text/markdown",
            }
        )
        return resources

    def compose_system_prompt(self, brief: DirectorBrief) -> str:
        parts = [self.read_skill("v5_editor_core")]
        if brief.skill_profile != "general" and brief.skill_profile in _SKILL_FILES:
            parts.append(self.read_skill(brief.skill_profile))
        # Also include technical_explainer if storyboard includes any 3D shot
        if any(s.renderer != "2d" for s in brief.storyboard) and brief.skill_profile != "technical_explainer":
            parts.append(self.read_skill("technical_explainer"))
        return "\n\n---\n\n".join(parts)
