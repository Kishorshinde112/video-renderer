"""Secure credential loading (short-lived access token or ADC refresh), and secret redaction."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import stat
import threading
from pathlib import Path
from typing import Any

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials

EPHEMERAL_TOKEN_DEFAULT_PATH = Path("/run/user/1000/colab_access_token")

SENSITIVE_KEY_SUBSTRS = (
    "token",
    "secret",
    "password",
    "credential",
    "authorization",
    "api_key",
    "apikey",
    "private_key",
)

_TOKEN_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._\-+/=]+", re.IGNORECASE),
    re.compile(r"(X-Colab-Runtime-Proxy-Token:\s*)[A-Za-z0-9._\-+/=]+", re.IGNORECASE),
    re.compile(r"(access_token=)[^&\s\"']+"),
    re.compile(r"(colab-runtime-proxy-token=)[^&\s\"\x27]+", re.IGNORECASE),
    re.compile(r"([?&]token=)[^&\s\"\x27]+", re.IGNORECASE),
    re.compile(r"\bya29\.[A-Za-z0-9._\-]+"),
    re.compile(r"\b1//[A-Za-z0-9._\-]+"),
)


class CredentialError(RuntimeError):
    """Raised when credentials are missing, insecure, malformed, or cannot refresh."""


def redact_text(text: str) -> str:
    """Scrub OAuth bearer tokens, proxy tokens, and refresh tokens from strings."""
    out = text
    for pat in _TOKEN_PATTERNS:
        if pat.groups:
            out = pat.sub(r"\1<REDACTED>", out)
        else:
            out = pat.sub("<REDACTED>", out)
    return out


def redact_secrets(obj: Any) -> Any:
    """Recursively redact sensitive dictionary keys and token-like substrings."""
    if isinstance(obj, dict):
        cleaned: dict[Any, Any] = {}
        for k, v in obj.items():
            kl = str(k).lower()
            if any(sub in kl for sub in SENSITIVE_KEY_SUBSTRS):
                cleaned[k] = "<REDACTED>" if v else v
            else:
                cleaned[k] = redact_secrets(v)
        return cleaned
    if isinstance(obj, list):
        return [redact_secrets(item) for item in obj]
    if isinstance(obj, str):
        return redact_text(obj)
    return obj


def _check_secure_file_mode(path: Path) -> tuple[str, bool]:
    st = path.stat()
    mode = stat.S_IMODE(st.st_mode)
    return oct(mode), (mode & 0o077) == 0


def resolve_ephemeral_token_file(explicit_path: str | Path | None = None) -> Path | None:
    """Return an existing short-lived access token file path if configured or present."""
    if explicit_path:
        p = Path(explicit_path).expanduser()
        if not p.is_file():
            raise CredentialError(f"Access token file does not exist: {p}")
        return p
    env_file = os.environ.get("COLAB_ACCESS_TOKEN_FILE")
    if env_file:
        p = Path(env_file).expanduser()
        if not p.is_file():
            raise CredentialError(f"COLAB_ACCESS_TOKEN_FILE does not exist: {p}")
        return p
    if EPHEMERAL_TOKEN_DEFAULT_PATH.is_file():
        return EPHEMERAL_TOKEN_DEFAULT_PATH
    return None


def wipe_ephemeral_token_file(explicit_path: str | Path | None = None) -> bool:
    """Overwrite with zeros and unlink the ephemeral access token file if present."""
    target: Path | None = None
    if explicit_path:
        target = Path(explicit_path).expanduser()
    elif os.environ.get("COLAB_ACCESS_TOKEN_FILE"):
        target = Path(os.environ["COLAB_ACCESS_TOKEN_FILE"]).expanduser()
    elif EPHEMERAL_TOKEN_DEFAULT_PATH.is_file():
        target = EPHEMERAL_TOKEN_DEFAULT_PATH

    if target is None or not target.is_file():
        return False

    size = max(target.stat().st_size, 64)
    with target.open("r+b") as f:
        f.write(b"\x00" * size)
        f.flush()
        os.fsync(f.fileno())
    target.unlink(missing_ok=True)
    return True


def validate_ephemeral_token_file(path: Path) -> dict[str, Any]:
    """Validate short-lived token file permissions (must be 0600/0400) and non-empty body."""
    if not path.is_file():
        raise CredentialError(f"Access token file does not exist: {path}")
    mode_octal, is_secure = _check_secure_file_mode(path)
    if not is_secure:
        raise CredentialError(
            f"Access token file {path} has insecure permissions {mode_octal}; expected 0600"
        )
    content = path.read_text(encoding="utf-8").strip()
    if not content or len(content) < 20 or any(c.isspace() for c in content):
        raise CredentialError(f"Access token file {path} is empty or malformed")
    return {
        "auth_mode": "ephemeral_access_token",
        "path": str(path),
        "mode_octal": mode_octal,
        "is_secure_permissions": True,
        "has_refresh_token": False,
    }


def resolve_adc_path(explicit_path: str | Path | None = None) -> Path:
    """Resolve ADC JSON file path using explicit path, env vars, or secure defaults."""
    candidates: list[Path] = []
    if explicit_path:
        candidates.append(Path(explicit_path).expanduser())
    if os.environ.get("COLAB_ADC_PATH"):
        candidates.append(Path(os.environ["COLAB_ADC_PATH"]).expanduser())
    candidates.append(Path("/data/state/secrets/colab_adc.json"))
    if os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
        candidates.append(Path(os.environ["GOOGLE_APPLICATION_CREDENTIALS"]).expanduser())
    candidates.append(Path("~/.config/gcloud/application_default_credentials.json").expanduser())

    for cand in candidates:
        if cand.is_file():
            return cand
    searched = ", ".join(str(p) for p in candidates)
    raise CredentialError(f"ADC credential file not found. Searched: {searched}")


def validate_adc_file(path: Path) -> dict[str, Any]:
    """Validate ADC JSON structure and permissions without returning secret values."""
    if not path.is_file():
        raise CredentialError(f"ADC file does not exist: {path}")
    mode_octal, is_secure_perm = _check_secure_file_mode(path)

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise CredentialError(f"Invalid JSON in ADC file {path}: {exc}") from exc

    if not isinstance(raw, dict):
        raise CredentialError(f"ADC file {path} must contain a JSON object")
    cred_type = raw.get("type")
    if cred_type != "authorized_user":
        raise CredentialError(
            f"Unsupported ADC type '{cred_type}' in {path}; expected 'authorized_user'"
        )
    if not raw.get("refresh_token") or not raw.get("client_id") or not raw.get("client_secret"):
        raise CredentialError(
            f"ADC file {path} is missing required authorized_user fields (client_id/client_secret/refresh_token)"
        )

    return {
        "auth_mode": "adc_refresh_token",
        "path": str(path),
        "type": cred_type,
        "quota_project_id": raw.get("quota_project_id"),
        "has_refresh_token": True,
        "mode_octal": mode_octal,
        "is_secure_permissions": is_secure_perm,
    }


def inspect_auth_status(
    adc_path: Path | None = None,
    access_token_file: Path | None = None,
) -> dict[str, Any]:
    """Inspect active authentication configuration safely with zero token exposure."""
    try:
        tok_file = resolve_ephemeral_token_file(access_token_file)
        if tok_file is not None:
            return {"configured": True, **validate_ephemeral_token_file(tok_file)}
    except Exception as exc:
        return {
            "configured": False,
            "auth_mode": "ephemeral_access_token",
            "error": redact_text(str(exc)),
        }

    if os.environ.get("COLAB_ACCESS_TOKEN", "").strip():
        return {
            "configured": True,
            "auth_mode": "ephemeral_access_token_env",
            "path": "env:COLAB_ACCESS_TOKEN",
            "is_secure_permissions": True,
            "has_refresh_token": False,
        }

    try:
        resolved_adc = resolve_adc_path(adc_path)
        return {"configured": True, **validate_adc_file(resolved_adc)}
    except Exception as exc:
        return {
            "configured": False,
            "auth_mode": "unconfigured",
            "error": redact_text(str(exc)),
        }


class ADCTokenManager:
    """Thread-safe in-memory OAuth access token manager (short-lived token or ADC refresh)."""

    def __init__(
        self,
        adc_path: Path | None = None,
        quota_project_id: str | None = None,
        refresh_margin_s: int = 300,
        access_token_file: Path | None = None,
    ) -> None:
        self._explicit_adc_path = adc_path
        self._explicit_token_file = access_token_file
        self._quota_project_id = quota_project_id
        self._refresh_margin_s = refresh_margin_s
        self._lock = threading.Lock()
        self._creds: Credentials | None = None
        self._resolved_path: Path | None = None
        self._auth_mode: str = "unconfigured"

    @property
    def resolved_path(self) -> Path | None:
        return self._resolved_path

    @property
    def auth_mode(self) -> str:
        return self._auth_mode

    def _load_credentials(self) -> Credentials:
        path = resolve_adc_path(self._explicit_adc_path)
        meta = validate_adc_file(path)
        self._resolved_path = path
        self._auth_mode = "adc_refresh_token"
        if not self._quota_project_id and meta.get("quota_project_id"):
            self._quota_project_id = str(meta["quota_project_id"])
        info = json.loads(path.read_text(encoding="utf-8"))
        return Credentials.from_authorized_user_info(info)

    def _needs_refresh(self, creds: Credentials) -> bool:
        if not creds.token or not creds.valid:
            return True
        if creds.expiry is None:
            return True
        expiry = creds.expiry
        if expiry.tzinfo is None:
            now = dt.datetime.utcnow()
        else:
            now = dt.datetime.now(dt.timezone.utc)
        return (expiry - now).total_seconds() < self._refresh_margin_s

    def get_access_token(self, force_refresh: bool = False) -> str:
        """Return a valid short-lived OAuth access token strictly in memory."""
        with self._lock:
            tok_file = resolve_ephemeral_token_file(self._explicit_token_file)
            if tok_file is not None:
                validate_ephemeral_token_file(tok_file)
                self._resolved_path = tok_file
                self._auth_mode = "ephemeral_access_token"
                return tok_file.read_text(encoding="utf-8").strip()

            env_tok = os.environ.get("COLAB_ACCESS_TOKEN", "").strip()
            if env_tok:
                self._auth_mode = "ephemeral_access_token_env"
                return env_tok

            if self._creds is None:
                self._creds = self._load_credentials()
            if force_refresh or self._needs_refresh(self._creds):
                try:
                    self._creds.refresh(Request())
                except Exception as exc:
                    raise CredentialError(
                        f"Failed to refresh ADC OAuth token: {redact_text(str(exc))}"
                    ) from exc
            if not self._creds.token:
                raise CredentialError("ADC credential refresh produced an empty access token")
            return str(self._creds.token)

    def get_auth_headers(self, force_refresh: bool = False) -> dict[str, str]:
        """Return Authorization and x-goog-user-project headers for Colab REST API."""
        token = self.get_access_token(force_refresh=force_refresh)
        headers = {"Authorization": f"Bearer {token}"}
        if self._quota_project_id:
            headers["x-goog-user-project"] = self._quota_project_id
        return headers
