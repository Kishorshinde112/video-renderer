"""Configuration and validated GPU specification mapping for Colab REST API."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

SUPPORTED_GPUS = ("T4", "L4", "A100", "H100")
HIGH_MEM_SUPPORTED_GPUS = frozenset({"T4", "A100"})
SUPPORTED_TRANSFER_MODES = ("drive", "jupyter")


def build_runtime_spec(gpu: str = "T4", high_mem: bool = False) -> dict[str, str]:
    """Return a validated Colab REST API runtimeSpec dict for the requested GPU."""
    norm_gpu = gpu.strip().upper()
    if norm_gpu not in SUPPORTED_GPUS:
        raise ValueError(
            f"Unsupported GPU '{gpu}'. Must be one of: {', '.join(SUPPORTED_GPUS)}"
        )
    if high_mem and norm_gpu not in HIGH_MEM_SUPPORTED_GPUS:
        raise ValueError(
            f"High-RAM shape is only eligible on {', '.join(sorted(HIGH_MEM_SUPPORTED_GPUS))}, not {norm_gpu}"
        )
    return {
        "variant": "VARIANT_GPU",
        "accelerator": norm_gpu,
        "shape": "SHAPE_HIGHMEM" if high_mem else "SHAPE_STANDARD",
    }


def build_cpu_runtime_spec(high_mem: bool = False) -> dict[str, str]:
    """Return a validated Colab REST API runtimeSpec dict for CPU-only diagnostics."""
    return {
        "variant": "VARIANT_CPU",
        "accelerator": "NONE",
        "shape": "SHAPE_HIGHMEM" if high_mem else "SHAPE_STANDARD",
    }


@dataclass(frozen=True)
class ColabRenderConfig:
    """Immutable runtime and path configuration for the orchestrator."""

    quota_project_id: str = "gen-lang-client-0494742047"
    api_base: str = "https://colaboratory.googleapis.com"
    v4_dir: Path = Path("/data/video-studio/v4")
    state_dir: Path = Path("/data/state/colab_render")
    outputs_dir: Path = Path("/data/video-studio/colab_render/outputs")
    secrets_dir: Path = Path("/data/state/secrets")
    default_gpu: str = "T4"
    transfer_mode: str = "drive"
    drive_folder_name: str = "ColabVideoStudioV4"
    provision_timeout_s: int = 300
    job_timeout_s: int = 3600
    retrieval_timeout_s: int = 240
    smoke_max_budget_s: int = 600
    proxy_refresh_interval_s: int = 2700
    cleanup_timeout_s: int = 60
    adc_path: Path | None = None
    access_token_file: Path | None = None

    @property
    def jobs_dir(self) -> Path:
        return self.state_dir / "jobs"

    @property
    def staging_dir(self) -> Path:
        return self.state_dir / "staging"

    @property
    def owned_runtimes_path(self) -> Path:
        return self.state_dir / "owned_runtimes.json"

    def ensure_dirs(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.staging_dir.mkdir(parents=True, exist_ok=True)
        self.outputs_dir.mkdir(parents=True, exist_ok=True)
        self.secrets_dir.mkdir(parents=True, exist_ok=True)
