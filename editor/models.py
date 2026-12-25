"""Strict Pydantic v2 schemas for model-agnostic director -> SenseNova editor orchestration."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

SkillProfile = Literal[
    "maritime_documentary",
    "technical_explainer",
    "saas_motion_graphics",
    "general",
]

JobStatus = Literal[
    "queued",
    "running",
    "paused_backend_unavailable",
    "paused_gpu_offline",
    "ready_for_review",
    "revising",
    "final_approved",
    "final_ready",
    "cancelled",
    "failed",
]


class StoryboardShot(BaseModel):
    shot_id: str = Field(..., min_length=1, max_length=64)
    duration_s: float = Field(..., gt=0, le=300)
    scene_id: str | None = Field(default=None, max_length=64)
    renderer: Literal["2d", "3d_moderngl", "blender_3d"] = "2d"
    visual_notes: str = Field(..., min_length=1, max_length=2000)
    exact_copy: list[str] = Field(default_factory=list)
    must_haves: list[str] = Field(default_factory=list)


class SourceAsset(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    kind: Literal["image", "video", "audio", "model_3d", "timeline_json"] = "image"
    usage_note: str = Field(default="", max_length=600)
    exact_labels: list[str] = Field(default_factory=list)
    rank_stripes: int | None = Field(default=None, ge=0, le=6)


class NarrationTimestamp(BaseModel):
    start_s: float = Field(..., ge=0)
    end_s: float = Field(..., gt=0)
    text: str = Field(..., min_length=1, max_length=1000)
    scene_id: str | None = Field(default=None, max_length=64)
    speaker: str | None = Field(default=None, max_length=80)

    @model_validator(mode="after")
    def _check_order(self) -> "NarrationTimestamp":
        if self.end_s <= self.start_s:
            raise ValueError("end_s must be greater than start_s")
        return self


class EditorConstraints(BaseModel):
    preserve_unaffected_shots: bool = True
    allow_3d: bool = True
    allow_final_render: bool = False  # Always False until explicit editor_approve_final!
    max_visual_passes: int = Field(default=3, ge=1, le=5)
    music_max_volume: float = Field(default=0.10, ge=0.0, le=0.12)
    require_caption_sync: bool = True
    language: str = Field(default="en", min_length=2, max_length=16)
    safe_margin_px: int = Field(default=72, ge=24, le=200)
    gpu: Literal["T4"] = "T4"  # V5 rendering stays T4-only unless explicitly changed elsewhere


class DirectorBrief(BaseModel):
    """Model-agnostic structured editing brief submitted by any MCP-compatible AI director."""

    title: str = Field(..., min_length=1, max_length=200)
    objective: str = Field(..., min_length=1, max_length=2000)
    target_duration_s: float = Field(..., gt=0, le=1800)
    width: int = Field(default=1920, ge=320, le=3840)
    height: int = Field(default=1080, ge=320, le=3840)
    fps: int = Field(default=30, ge=12, le=60)
    aspect_preset: Literal["16:9", "9:16", "1:1", "4:5"] = "16:9"
    skill_profile: SkillProfile = "general"
    storyboard: list[StoryboardShot] = Field(default_factory=list, max_length=120)
    source_assets: list[SourceAsset] = Field(default_factory=list, max_length=200)
    narration_timestamps: list[NarrationTimestamp] = Field(default_factory=list, max_length=500)
    style_reference: str = Field(default="", max_length=2000)
    constraints: EditorConstraints = Field(default_factory=EditorConstraints)
    existing_project_id: str | None = Field(default=None, max_length=128)
    target_scene_ids: list[str] = Field(default_factory=list, max_length=120)
    idempotency_key: str | None = Field(default=None, min_length=4, max_length=128)
    director_client: str = Field(default="mcp-director", max_length=80)

    @field_validator("width", "height")
    @classmethod
    def _must_be_even(cls, v: int) -> int:
        if v % 2 != 0:
            raise ValueError("width and height must be even integers")
        return v


class VisualInspectionFinding(BaseModel):
    pass_number: int = Field(..., ge=1)
    timestamp_s: float = Field(..., ge=0)
    frame: int = Field(..., ge=0)
    scene_id: str = Field(..., min_length=1, max_length=64)
    layer_id: str | None = Field(default=None, max_length=64)
    severity: Literal["blocker", "major", "minor", "ok"]
    issue: str = Field(..., min_length=1, max_length=1000)
    recommended_fix: str = Field(default="", max_length=1000)
    evidence_artifact_id: str | None = Field(default=None, max_length=128)


class AffectedRange(BaseModel):
    start_s: float | None = Field(default=None, ge=0)
    end_s: float | None = Field(default=None, ge=0)
    scene_id: str | None = Field(default=None, max_length=64)
    layer_id: str | None = Field(default=None, max_length=64)
    change: str = Field(..., min_length=1, max_length=1000)


class RevisionRequest(BaseModel):
    job_id: str = Field(..., min_length=1, max_length=64)
    feedback: str = Field(..., min_length=1, max_length=3000)
    affected_ranges: list[AffectedRange] = Field(default_factory=list, max_length=50)
    preserve_unaffected_shots: bool = True
    requested_by: str = Field(default="mcp-director", max_length=80)


class FinalApprovalRequest(BaseModel):
    job_id: str = Field(..., min_length=1, max_length=64)
    approved_by: str = Field(..., min_length=1, max_length=120)
    expected_revision: str = Field(..., min_length=1, max_length=128)
    confirm_final_render: bool = False
    notes: str = Field(default="", max_length=1000)


class GpuModeSwitchRequest(BaseModel):
    target_mode: Literal["sensenova", "freevideo"]
    explicit_user_approval: bool = False
    confirm_stop_other_model: bool = False
    context_length: int = Field(default=49152, ge=32768, le=262144)
    allow_expanded_context: bool = False
    requested_by: str = Field(default="operator", max_length=80)


class GpuStartRequest(BaseModel):
    explicit_user_approval: bool = False
    allow_create_runtime: bool = False
    context_length: int = Field(default=49152, ge=32768, le=262144)
    allow_expanded_context: bool = False
    confirm_stop_freevideo: bool = False
    requested_by: str = Field(default="owner", max_length=80)


class GpuStopRequest(BaseModel):
    explicit_user_approval: bool = False
    confirm_terminate_runtime: bool = False
    active_job_policy: Literal["refuse", "cancel"] = "refuse"
    reason: str = Field(default="owner_explicit_stop", max_length=300)
    requested_by: str = Field(default="owner", max_length=80)


class ModelRestartRequest(BaseModel):
    explicit_user_approval: bool = False
    context_length: int = Field(default=49152, ge=32768, le=262144)
    allow_expanded_context: bool = False
    force_cancel_active_jobs: bool = False
    requested_by: str = Field(default="owner", max_length=80)


class EditorJobSummary(BaseModel):
    job_id: str
    director_client: str
    status: JobStatus
    stage: str
    progress: float = Field(ge=0.0, le=1.0)
    project_id: str | None = None
    revision: str | None = None
    preview_status: str | None = None
    preview_job_id: str | None = None
    final_job_id: str | None = None
    assets_used: list[str] = Field(default_factory=list)
    visual_inspections: list[dict[str, Any]] = Field(default_factory=list)
    pending_issues: list[dict[str, Any]] = Field(default_factory=list)
    unaffected_scenes_preserved: bool | None = None
    backend_status: dict[str, Any] | None = None
    retry_after_seconds: int | None = None
    metrics: dict[str, Any] = Field(default_factory=dict)
    error: dict[str, Any] | None = None
    duplicate_reused: bool = False
    created_at: float
    updated_at: float
