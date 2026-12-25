"""Auth, model-agnostic MCP interface, resources, and duplicate-job prevention tests."""

from __future__ import annotations

import os
from pathlib import Path

from fastapi.testclient import TestClient

from editor.config import EditorSettings
from editor.server import create_app
from tests.fakes import FakeV5McpClient


def _make_settings(tmp_path: Path) -> EditorSettings:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    os.environ["EDITOR_LOGS_DIR"] = str(tmp_path / "logs")
    os.environ["EDITOR_TOKEN_FILE"] = str(tmp_path / "data" / "editor.token")
    os.environ["SENSENOVA_MODE"] = "mock"
    os.environ["SENSENOVA_ALLOW_LIVE_GPU_SWITCH"] = "0"
    return EditorSettings.from_env()


def test_auth_enforced_and_model_agnostic_mcp(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    app = create_app(settings=cfg, v5_client=FakeV5McpClient(backend_available=True))
    token = cfg.token_file.read_text(encoding="utf-8").strip()
    assert len(token) >= 32
    assert (cfg.token_file.stat().st_mode & 0o777) == 0o600

    with TestClient(app) as client:
        # Public /health reveals no secrets
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["auth_required"] is True
        assert token not in h.text

        # Unauthenticated /mcp and /v1/jobs rejected
        assert client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).status_code == 401
        assert client.get("/v1/jobs").status_code == 401

        auth_h = {"Authorization": f"Bearer {token}"}
        # Initialize works with Bearer token
        init = client.post("/mcp", headers=auth_h, json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert init.status_code == 200
        assert init.json()["result"]["serverInfo"]["name"] == "sensenova-v5-editor"
        assert "X-API-Key" not in init.text

        # X-API-Key works too (n8n compatibility)
        tl = client.post("/mcp", headers={"X-API-Key": token}, json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = [t["name"] for t in tl.json()["result"]["tools"]]
        assert len(names) == 13
        assert len(set(names)) == 13
        for expected in (
            "editor_submit_job", "editor_get_job", "editor_resume_job",
            "editor_request_revision", "editor_approve_final", "editor_cancel_job",
            "editor_runtime_status", "editor_list_skills",
            "gpu_status", "gpu_start", "gpu_stop", "model_status", "model_restart",
        ):
            assert expected in names

        # Resources include all 4 skills + architecture doc
        rl = client.post("/mcp", headers=auth_h, json={"jsonrpc": "2.0", "id": 3, "method": "resources/list"})
        uris = [r["uri"] for r in rl.json()["result"]["resources"]]
        assert "editor://skills/maritime-documentary" in uris
        assert "editor://docs/architecture" in uris

        rr = client.post("/mcp", headers=auth_h, json={"jsonrpc": "2.0", "id": 4, "method": "resources/read", "params": {"uri": "editor://skills/maritime-documentary"}})
        assert "rank stripes" in rr.json()["result"]["contents"][0]["text"].lower()

        # Model-agnostic submissions + duplicate-job prevention via idempotency_key
        brief = {
            "title": "Cross-Provider Test",
            "objective": "Verify any MCP director can submit jobs",
            "target_duration_s": 5.0,
            "skill_profile": "maritime_documentary",
            "director_client": "chatgpt-web",
            "idempotency_key": "idem-unique-001",
            "storyboard": [{"shot_id": "s1", "duration_s": 5.0, "visual_notes": "Deck check", "exact_copy": ["Check Seals"]}],
        }
        r1 = client.post("/v1/jobs", headers=auth_h, json=brief)
        assert r1.status_code == 200
        j1 = r1.json()
        assert j1["status"] == "ready_for_review"
        assert j1["duplicate_reused"] is False
        assert j1["director_client"] == "chatgpt-web"

        r2 = client.post("/v1/jobs", headers=auth_h, json={**brief, "director_client": "gemini-agent"})
        assert r2.status_code == 200
        j2 = r2.json()
        assert j2["job_id"] == j1["job_id"]
        assert j2["duplicate_reused"] is True
