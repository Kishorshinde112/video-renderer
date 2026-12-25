"""Configuration, 0600 Bearer token management, and secret redaction."""

from __future__ import annotations

import os
import re
import secrets
import stat
from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

_REDACT_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._\-+/=]+", re.IGNORECASE),
    re.compile(r"(X-API-Key\s*[:=]\s*)[^\s\"',;}]+", re.IGNORECASE),
    re.compile(r"(X-Colab-Runtime-Proxy-Token\s*[:=]\s*)[^\s\"',;}]+", re.IGNORECASE),
    re.compile(r"(api[_-]?key\s*[:=]\s*['\"]?)[^'\"\s,;}\]]+", re.IGNORECASE),
    re.compile(r'("token"\s*:\s*")[^"]+(")', re.IGNORECASE),
    re.compile(r"\bya29\.[A-Za-z0-9._\-]+"),
    re.compile(r"\b1//[A-Za-z0-9._\-]+"),
)


def redact_secrets(text: str) -> str:
    """Redact Bearer tokens, API keys, and OAuth/Colab proxy credentials from logs/responses."""
    if not isinstance(text, str):
        text = str(text)
    out = text
    for pat in _REDACT_PATTERNS:
        if pat.groups == 2:
            out = pat.sub(r"\1<REDACTED>\2", out)
        elif pat.groups == 1:
            out = pat.sub(r"\1<REDACTED>", out)
        else:
            out = pat.sub("<REDACTED>", out)
    return out


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class EditorSettings:
    base_dir: Path
    data_dir: Path
    logs_dir: Path
    skills_dir: Path
    jobs_db_path: Path
    token_file: Path
    host: str
    port: int
    # V5 MCP Gateway + Actual Backend Health URL (NEVER trust gateway /health alone!)
    v5_mcp_url: str
    v5_mcp_token_file: Path | None
    v5_gateway_health_url: str
    v5_backend_health_url: str
    # SenseNova OpenAI-compatible serving endpoint
    sensenova_mode: str  # "mock" | "openai_compatible"
    sensenova_base_url: str
    sensenova_api_key: str
    sensenova_model: str
    # Safe Phase 2 Colab G4 inference defaults (32K-64K starting window)
    sensenova_context_len: int
    sensenova_min_context_len: int
    sensenova_max_initial_context_len: int
    sensenova_kv_cache_dtype: str
    sensenova_vllm_port: int
    sensenova_remote_venv: str
    sensenova_remote_model_dir: str
    sensenova_colab_session: str
    # Hard safety gates (never auto-switch or auto-allocate GPUs!)
    allow_create_runtime: bool
    auto_switch_gpu_mode: bool
    allow_live_gpu_switch: bool
    opendirector_adapter_url: str
    opendirector_profiles_dir: Path
    # Bounded execution limits
    max_turns: int
    max_tool_retries: int
    max_visual_passes: int
    v5_retry_after_seconds: int
    # Optional public MCP URL metadata (OAuth 2.1 issuer/resource base URL)
    public_mcp_url: str
    # Standalone VPS Colab OAuth profile (no gcloud CLI or OpenDirector dir required!)
    colab_profile_dir: Path | None
    colab_quota_project: str
    gpu_lifecycle_mock: bool
    colab_g4_cu_per_hour: float | None

    @classmethod
    def from_env(cls) -> "EditorSettings":
        data_dir = Path(os.environ.get("EDITOR_DATA_DIR", str(BASE_DIR / "data"))).resolve()
        logs_dir = Path(os.environ.get("EDITOR_LOGS_DIR", str(BASE_DIR / "logs"))).resolve()
        skills_dir = Path(os.environ.get("EDITOR_SKILLS_DIR", str(BASE_DIR / "skills"))).resolve()
        token_file = Path(os.environ.get("EDITOR_TOKEN_FILE", str(data_dir / "editor.token"))).resolve()
        v5_tok_raw = os.environ.get("V5_MCP_TOKEN_FILE", "").strip()
        v5_tok_file = Path(v5_tok_raw).expanduser().resolve() if v5_tok_raw else None
        cp_raw = os.environ.get("COLAB_PROFILE_DIR", "").strip()
        cp_dir = Path(cp_raw).expanduser().resolve() if cp_raw else None
        cu_raw = os.environ.get("COLAB_G4_CU_PER_HOUR", "").strip()
        cu_rate = float(cu_raw) if cu_raw else None

        ctx_len = int(os.environ.get("SENSENOVA_MAX_MODEL_LEN", "49152"))
        return cls(
            base_dir=BASE_DIR,
            data_dir=data_dir,
            logs_dir=logs_dir,
            skills_dir=skills_dir,
            jobs_db_path=data_dir / "editor_jobs.db",
            token_file=token_file,
            host=os.environ.get("EDITOR_HOST", "127.0.0.1").strip(),
            port=int(os.environ.get("EDITOR_PORT", "8120")),
            v5_mcp_url=os.environ.get("V5_MCP_URL", "https://studio-mcp.kishorlab.dev/mcp").strip(),
            v5_mcp_token_file=v5_tok_file,
            v5_gateway_health_url=os.environ.get("V5_GATEWAY_HEALTH_URL", "https://studio-mcp.kishorlab.dev/health").strip(),
            v5_backend_health_url=os.environ.get("V5_BACKEND_HEALTH_URL", "https://studio-v5-staging.indiannews360.live/v1/health").strip(),
            sensenova_mode=os.environ.get("SENSENOVA_MODE", "mock").strip().lower(),
            sensenova_base_url=os.environ.get("SENSENOVA_BASE_URL", "http://127.0.0.1:8005").strip().rstrip("/"),
            sensenova_api_key=os.environ.get("SENSENOVA_API_KEY", "").strip(),
            sensenova_model=os.environ.get("SENSENOVA_MODEL", "sensenova/SenseNova-6.8-Code2Video").strip(),
            sensenova_context_len=ctx_len,
            sensenova_min_context_len=32768,
            sensenova_max_initial_context_len=65536,
            sensenova_kv_cache_dtype=os.environ.get("SENSENOVA_KV_CACHE_DTYPE", "fp8").strip(),
            sensenova_vllm_port=int(os.environ.get("SENSENOVA_VLLM_PORT", "8005")),
            sensenova_remote_venv="/content/sensenova_venv",
            sensenova_remote_model_dir="/content/sensenova_models/SenseNova-6.8-Code2Video",
            sensenova_colab_session="sensenova-vllm-server",
            allow_create_runtime=_env_bool("SENSENOVA_ALLOW_CREATE_RUNTIME", False),
            auto_switch_gpu_mode=False,  # Option A hard invariant: NEVER automatic
            allow_live_gpu_switch=_env_bool("SENSENOVA_ALLOW_LIVE_GPU_SWITCH", False),
            opendirector_adapter_url=os.environ.get("OPENDIRECTOR_ADAPTER_URL", "http://127.0.0.1:8110").strip().rstrip("/"),
            opendirector_profiles_dir=Path(
                os.environ.get("OPENDIRECTOR_PROFILES_DIR", "/home/kishor/opendirector-colab/data/colab_adapter")
            ).resolve(),
            max_turns=int(os.environ.get("EDITOR_MAX_TURNS", "16")),
            max_tool_retries=int(os.environ.get("EDITOR_MAX_TOOL_RETRIES", "2")),
            max_visual_passes=int(os.environ.get("EDITOR_MAX_VISUAL_PASSES", "3")),
            v5_retry_after_seconds=int(os.environ.get("V5_RETRY_AFTER_SECONDS", "15")),
            public_mcp_url=(os.environ.get("EDITOR_PUBLIC_URL") or os.environ.get("EDITOR_PUBLIC_MCP_URL") or "").strip().rstrip("/"),
            colab_profile_dir=cp_dir,
            colab_quota_project=os.environ.get("COLAB_QUOTA_PROJECT", "").strip(),
            gpu_lifecycle_mock=_env_bool("SENSENOVA_GPU_LIFECYCLE_MOCK", False),
            colab_g4_cu_per_hour=cu_rate,
        )


def ensure_dirs_and_token(settings: EditorSettings) -> str:
    """Create isolated directories and load or generate a 0600 Bearer token."""
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.logs_dir.mkdir(parents=True, exist_ok=True)
    settings.skills_dir.mkdir(parents=True, exist_ok=True)
    settings.token_file.parent.mkdir(parents=True, exist_ok=True)

    if settings.token_file.is_file():
        token = settings.token_file.read_text(encoding="utf-8").strip()
        if len(token) >= 32:
            os.chmod(settings.token_file, stat.S_IRUSR | stat.S_IWUSR)
            return token

    token = secrets.token_hex(32)
    fd = os.open(settings.token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (token + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(settings.token_file, stat.S_IRUSR | stat.S_IWUSR)
    return token


def load_v5_mcp_token(settings: EditorSettings) -> str:
    """Load V5 MCP Bearer token from env or 0600 token file (never logs or exposes it)."""
    env_tok = os.environ.get("V5_MCP_API_KEY", "").strip() or os.environ.get("V5_MCP_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if settings.v5_mcp_token_file and settings.v5_mcp_token_file.is_file():
        return settings.v5_mcp_token_file.read_text(encoding="utf-8").strip()
    return ""
