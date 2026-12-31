"""Tests for GPU runtime spec selection, ADC validation, refresh, and secret redaction."""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
from unittest.mock import patch

import pytest

from colab_render.config import SUPPORTED_GPUS, build_runtime_spec
from colab_render.credentials import (
    ADCTokenManager,
    CredentialError,
    redact_secrets,
    redact_text,
    resolve_adc_path,
    validate_adc_file,
)


def test_supported_gpus_and_default_t4():
    assert SUPPORTED_GPUS == ("T4", "L4", "A100", "H100")
    assert build_runtime_spec() == {
        "variant": "VARIANT_GPU",
        "accelerator": "T4",
        "shape": "SHAPE_STANDARD",
    }
    assert build_runtime_spec("t4", high_mem=True)["shape"] == "SHAPE_HIGHMEM"
    assert build_runtime_spec("A100", high_mem=True)["shape"] == "SHAPE_HIGHMEM"
    assert build_runtime_spec("L4")["accelerator"] == "L4"
    assert build_runtime_spec("H100")["accelerator"] == "H100"


def test_high_mem_rejected_on_unsupported_gpus():
    with pytest.raises(ValueError, match="High-RAM"):
        build_runtime_spec("L4", high_mem=True)
    with pytest.raises(ValueError, match="High-RAM"):
        build_runtime_spec("H100", high_mem=True)
    with pytest.raises(ValueError, match="Unsupported GPU"):
        build_runtime_spec("V100")


def test_secret_redaction_strips_tokens():
    sample = {
        "access_token": "ya29.supersecret123",
        "refresh_token": "1//0g_secret_refresh",
        "proxyToken": "ptok_abc123",
        "runtime": {"name": "runtimes/abc", "note": "Bearer ya29.inlineToken999"},
    }
    redacted = redact_secrets(sample)
    assert redacted["access_token"] == "<REDACTED>"
    assert redacted["refresh_token"] == "<REDACTED>"
    assert redacted["proxyToken"] == "<REDACTED>"
    assert "ya29." not in redacted["runtime"]["note"]
    assert "<REDACTED>" in redacted["runtime"]["note"]
    assert "1//0g" not in redact_text("token=1//0gABC_def")


def test_adc_validation_and_auto_refresh(tmp_path: Path):
    adc = tmp_path / "adc.json"
    adc.write_text(
        json.dumps(
            {
                "type": "authorized_user",
                "client_id": "test-client",
                "client_secret": "test-secret",
                "refresh_token": "1//test-refresh",
                "quota_project_id": "gen-lang-client-0494742047",
            }
        ),
        encoding="utf-8",
    )
    adc.chmod(0o600)
    meta = validate_adc_file(adc)
    assert meta["is_secure_permissions"] is True
    assert meta["quota_project_id"] == "gen-lang-client-0494742047"

    resolved = resolve_adc_path(adc)
    assert resolved == adc

    class FakeCreds:
        def __init__(self) -> None:
            self.token = None
            self.valid = False
            self.expiry = None
            self.refresh_calls = 0

        def refresh(self, _req) -> None:
            self.refresh_calls += 1
            self.token = f"ya29.refreshed_{self.refresh_calls}"
            self.valid = True
            self.expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=3600)

    fake = FakeCreds()
    with patch("colab_render.credentials.Credentials.from_authorized_user_info", return_value=fake):
        mgr = ADCTokenManager(adc_path=adc)
        tok1 = mgr.get_access_token()
        tok2 = mgr.get_access_token()
        assert tok1 == "ya29.refreshed_1"
        assert tok2 == "ya29.refreshed_1"
        assert fake.refresh_calls == 1

        # Simulate near-expiry -> triggers automatic refresh
        fake.expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=60)
        tok3 = mgr.get_access_token()
        assert tok3 == "ya29.refreshed_2"
        assert fake.refresh_calls == 2


def test_adc_rejects_bad_file(tmp_path: Path):
    bad = tmp_path / "bad.json"
    bad.write_text('{"type": "service_account"}', encoding="utf-8")
    with pytest.raises(CredentialError, match="Unsupported ADC type"):
        validate_adc_file(bad)
