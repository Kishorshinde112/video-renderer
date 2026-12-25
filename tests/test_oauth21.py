"""OAuth 2.1 (PKCE S256 + DCR + owner consent + rotating refresh tokens) tests."""

from __future__ import annotations

import base64
import hashlib
import os
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient

from editor.config import EditorSettings
from editor.server import create_app
from tests.fakes import FakeV5McpClient


def _pkce_pair() -> tuple[str, str]:
    verifier = "v" * 48
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode("ascii").rstrip("=")
    return verifier, challenge


def test_oauth21_full_flow_pkce_refresh_and_dual_auth(tmp_path: Path) -> None:
    os.environ["EDITOR_DATA_DIR"] = str(tmp_path / "data")
    os.environ["EDITOR_TOKEN_FILE"] = str(tmp_path / "data" / "editor.token")
    os.environ["EDITOR_PUBLIC_URL"] = "https://editor-mcp.kishorlab.dev"
    os.environ["SENSENOVA_MODE"] = "mock"
    cfg = EditorSettings.from_env()
    app = create_app(settings=cfg, v5_client=FakeV5McpClient(backend_available=True))
    owner_key = cfg.token_file.read_text(encoding="utf-8").strip()

    with TestClient(app, follow_redirects=False) as c:
        # 1. Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata
        u = c.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        assert u.status_code == 401
        assert "resource_metadata=\"https://editor-mcp.kishorlab.dev/.well-known/oauth-protected-resource\"" in u.headers["www-authenticate"]

        # 2. Discovery endpoints
        pr = c.get("/.well-known/oauth-protected-resource")
        assert pr.status_code == 200
        assert pr.json()["resource"] == "https://editor-mcp.kishorlab.dev/mcp"
        as_meta = c.get("/.well-known/oauth-authorization-server")
        assert as_meta.status_code == 200
        assert "S256" in as_meta.json()["code_challenge_methods_supported"]
        assert c.get("/.well-known/openid-configuration").status_code == 200

        # 3. CORS preflight allowed on /mcp & /oauth/token, refused on /oauth/authorize
        assert c.options("/mcp").status_code == 204
        assert c.options("/oauth/token").status_code == 204
        assert c.options("/oauth/authorize").status_code == 405

        # 4. DCR rejects http non-loopback and fragments, accepts https + client_secret_basic
        bad_dcr = c.post("/oauth/register", json={"redirect_uris": ["http://evil.example.com/cb"]})
        assert bad_dcr.status_code == 400
        bad_frag = c.post("/oauth/register", json={"redirect_uris": ["https://chatgpt.com/cb#frag"]})
        assert bad_frag.status_code == 400

        dcr = c.post("/oauth/register", json={
            "client_name": "<script>ChatGPT</script>",
            "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
            "token_endpoint_auth_method": "client_secret_basic",
        })
        assert dcr.status_code == 201
        client_id = dcr.json()["client_id"]
        client_secret = dcr.json()["client_secret"]

        # 5. Owner consent HTML escapes client_name & issues CSRF token
        verifier, challenge = _pkce_pair()
        auth_get = c.get("/oauth/authorize", params={
            "client_id": client_id,
            "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
            "response_type": "code",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": "xyz123",
            "scope": "mcp:editor",
        })
        assert auth_get.status_code == 200
        assert "<script>" not in auth_get.text
        assert "&lt;script&gt;ChatGPT&lt;/script&gt;" in auth_get.text
        csrf = re.search(r'name="csrf_token" value="([^"]+)"', auth_get.text).group(1)

        form_base = {
            "csrf_token": csrf,
            "client_id": client_id,
            "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
            "response_type": "code",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": "xyz123",
            "scope": "mcp:editor",
        }
        # Wrong owner key rejected
        bad_pw = c.post("/oauth/authorize", data={**form_base, "owner_key": "wrong", "decision": "approve"})
        assert bad_pw.status_code == 401
        # Tampered CSRF rejected
        bad_csrf = c.post("/oauth/authorize", data={**form_base, "csrf_token": "999.bad", "owner_key": owner_key, "decision": "approve"})
        assert bad_csrf.status_code == 403

        # Approve returns 302 with code
        ok_auth = c.post("/oauth/authorize", data={**form_base, "owner_key": owner_key, "decision": "approve"})
        assert ok_auth.status_code == 302
        qs = parse_qs(urlparse(ok_auth.headers["location"]).query)
        assert qs["state"] == ["xyz123"]
        code = qs["code"][0]

        basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
        # Wrong PKCE verifier fails AND consumes single-use code (replay blocked)
        bad_pkce = c.post("/oauth/token", headers={"Authorization": f"Basic {basic}"}, data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
            "code_verifier": "z" * 48,
        })
        assert bad_pkce.status_code == 400
        replay = c.post("/oauth/token", headers={"Authorization": f"Basic {basic}"}, data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
            "code_verifier": verifier,
        })
        assert replay.status_code == 400

        # Fresh code -> valid token pair
        ok_auth2 = c.post("/oauth/authorize", data={**form_base, "owner_key": owner_key, "decision": "approve"})
        code2 = parse_qs(urlparse(ok_auth2.headers["location"]).query)["code"][0]
        tok_r = c.post("/oauth/token", headers={"Authorization": f"Basic {basic}"}, data={
            "grant_type": "authorization_code",
            "code": code2,
            "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
            "code_verifier": verifier,
        })
        assert tok_r.status_code == 200
        at1 = tok_r.json()["access_token"]
        rt1 = tok_r.json()["refresh_token"]

        # OAuth 2.1 access token works on /mcp
        mcp_ok = c.post("/mcp", headers={"Authorization": f"Bearer {at1}"}, json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        assert mcp_ok.status_code == 200
        assert len(mcp_ok.json()["result"]["tools"]) == 13

        # Refresh rotates & revokes old access/refresh pair
        ref_r = c.post("/oauth/token", headers={"Authorization": f"Basic {basic}"}, json={
            "grant_type": "refresh_token",
            "refresh_token": rt1,
        })
        assert ref_r.status_code == 200
        at2 = ref_r.json()["access_token"]
        assert c.post("/mcp", headers={"Authorization": f"Bearer {at1}"}, json={"jsonrpc": "2.0", "id": 3, "method": "tools/list"}).status_code == 401
        assert c.post("/mcp", headers={"Authorization": f"Bearer {at2}"}, json={"jsonrpc": "2.0", "id": 4, "method": "tools/list"}).status_code == 200

        # Persisted token file is 0600 and contains NO plaintext tokens
        raw_tokens = (tmp_path / "data" / "oauth-tokens.json").read_text(encoding="utf-8")
        assert at2 not in raw_tokens
        assert ((tmp_path / "data" / "oauth-tokens.json").stat().st_mode & 0o777) == 0o600
