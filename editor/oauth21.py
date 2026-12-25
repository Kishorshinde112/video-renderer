"""Built-in OAuth 2.1 (PKCE S256 + Dynamic Client Registration + owner-restricted consent).

Pure Python stdlib + FastAPI — zero extra dependencies. Matches the security posture of
studio-mcp.kishorlab.dev so ChatGPT Mobile, ChatGPT Web, Claude, Gemini, Antigravity, and n8n
can all authenticate safely (dual auth: OAuth 2.1 Bearer OR static EDITOR_TOKEN Bearer/X-API-Key).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import os
import secrets
import stat
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from fastapi import APIRouter, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

ACCESS_TOKEN_TTL_S = 24 * 3600
REFRESH_TOKEN_TTL_S = 90 * 24 * 3600
AUTH_CODE_TTL_S = 300
CSRF_TTL_S = 600


def _sha256_hex(val: str) -> str:
    return hashlib.sha256(val.encode("utf-8")).hexdigest()


def _b64url_no_pad(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _atomic_write_0600(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(data, indent=2).encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
    tmp.replace(path)


def _valid_redirect_uri(uri: str) -> bool:
    try:
        p = urlparse(uri)
    except Exception:
        return False
    if p.fragment:
        return False
    if p.scheme == "https" and p.netloc:
        return True
    if p.scheme == "http" and p.hostname in {"127.0.0.1", "localhost", "::1"}:
        return True
    return False


def _cors_headers(origin: str | None) -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": origin or "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key, Mcp-Session-Id",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
        "Vary": "Origin",
    }


class OAuth21Store:
    def __init__(self, *, data_dir: Path, owner_token: str, public_url: str):
        self.data_dir = data_dir
        self.owner_token = owner_token
        self.public_url = public_url.rstrip("/")
        self.clients_path = data_dir / "oauth-clients.json"
        self.tokens_path = data_dir / "oauth-tokens.json"
        self._csrf_secret = hashlib.sha256(f"csrf:{owner_token}".encode("utf-8")).digest()
        self._lock = threading.Lock()
        self._auth_codes: dict[str, dict[str, Any]] = {}
        self._clients: dict[str, dict[str, Any]] = self._load(self.clients_path)
        self._tokens: dict[str, dict[str, Any]] = self._load(self.tokens_path)

    @staticmethod
    def _load(path: Path) -> dict[str, Any]:
        if not path.is_file():
            return {}
        try:
            obj = json.loads(path.read_text(encoding="utf-8"))
            return obj if isinstance(obj, dict) else {}
        except Exception:
            return {}

    def _save_clients(self) -> None:
        _atomic_write_0600(self.clients_path, self._clients)

    def _save_tokens(self) -> None:
        # Prune expired refresh tokens on save
        now = time.time()
        self._tokens = {
            k: v for k, v in self._tokens.items() if float(v.get("refresh_expires_at") or v.get("expires_at") or 0) > now
        }
        _atomic_write_0600(self.tokens_path, self._tokens)

    def sign_csrf(self, params_hash: str) -> str:
        exp = int(time.time()) + CSRF_TTL_S
        msg = f"{exp}.{params_hash}".encode("utf-8")
        sig = _b64url_no_pad(hmac.new(self._csrf_secret, msg, hashlib.sha256).digest())
        return f"{exp}.{sig}"

    def verify_csrf(self, token: str, params_hash: str) -> bool:
        parts = (token or "").split(".")
        if len(parts) != 2 or not parts[0].isdigit():
            return False
        exp = int(parts[0])
        if exp < int(time.time()):
            return False
        msg = f"{exp}.{params_hash}".encode("utf-8")
        expected = _b64url_no_pad(hmac.new(self._csrf_secret, msg, hashlib.sha256).digest())
        return hmac.compare_digest(parts[1], expected)

    def register_client(self, body: dict[str, Any]) -> dict[str, Any]:
        redirects = body.get("redirect_uris")
        if not isinstance(redirects, list) or not redirects or not all(isinstance(u, str) and _valid_redirect_uri(u) for u in redirects):
            raise ValueError("redirect_uris must be a non-empty list of https:// or loopback http:// URIs without fragments.")

        auth_method = str(body.get("token_endpoint_auth_method") or "none").strip()
        if auth_method not in {"none", "client_secret_post", "client_secret_basic"}:
            raise ValueError(f"Unsupported token_endpoint_auth_method '{auth_method}'.")

        grant_types = body.get("grant_types") or ["authorization_code", "refresh_token"]
        if not isinstance(grant_types, list) or "authorization_code" not in grant_types:
            raise ValueError("grant_types must include 'authorization_code'.")

        response_types = body.get("response_types") or ["code"]
        if not isinstance(response_types, list) or "code" not in response_types:
            raise ValueError("response_types must include 'code'.")

        client_id = f"sned_{secrets.token_urlsafe(16)}"
        client_secret = None
        secret_hash = None
        if auth_method != "none":
            client_secret = secrets.token_urlsafe(32)
            secret_hash = _sha256_hex(client_secret)

        record = {
            "client_id": client_id,
            "client_name": str(body.get("client_name") or "MCP Client")[:120],
            "redirect_uris": redirects,
            "token_endpoint_auth_method": auth_method,
            "grant_types": grant_types,
            "response_types": response_types,
            "client_secret_hash": secret_hash,
            "created_at": int(time.time()),
        }
        with self._lock:
            self._clients[client_id] = record
            self._save_clients()

        resp: dict[str, Any] = {
            "client_id": client_id,
            "client_id_issued_at": record["created_at"],
            "client_name": record["client_name"],
            "redirect_uris": redirects,
            "token_endpoint_auth_method": auth_method,
            "grant_types": grant_types,
            "response_types": response_types,
        }
        if client_secret:
            resp["client_secret"] = client_secret
            resp["client_secret_expires_at"] = 0
        return resp

    def get_client(self, client_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._clients.get(client_id)

    def authenticate_client(self, client: dict[str, Any], secret: str | None) -> bool:
        method = client.get("token_endpoint_auth_method", "none")
        if method == "none":
            return True
        stored_hash = client.get("client_secret_hash")
        if not stored_hash or not secret:
            return False
        return hmac.compare_digest(_sha256_hex(secret), stored_hash)

    def mint_auth_code(self, *, client_id: str, redirect_uri: str, code_challenge: str, scope: str, state: str) -> str:
        code = secrets.token_urlsafe(32)
        with self._lock:
            # Prune stale codes
            now = time.time()
            self._auth_codes = {k: v for k, v in self._auth_codes.items() if v["expires_at"] > now}
            self._auth_codes[code] = {
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "code_challenge": code_challenge,
                "scope": scope,
                "state": state,
                "expires_at": now + AUTH_CODE_TTL_S,
            }
        return code

    def exchange_code(self, *, code: str, client_id: str, redirect_uri: str, code_verifier: str) -> dict[str, Any]:
        with self._lock:
            rec = self._auth_codes.pop(code, None)
        if not rec or rec["expires_at"] < time.time():
            raise ValueError("Invalid or expired authorization code.")
        if rec["client_id"] != client_id or rec["redirect_uri"] != redirect_uri:
            raise ValueError("Authorization code client_id or redirect_uri mismatch.")
        if not code_verifier or len(code_verifier) < 43:
            raise ValueError("Invalid PKCE code_verifier.")
        computed = _b64url_no_pad(hashlib.sha256(code_verifier.encode("ascii")).digest())
        if not hmac.compare_digest(computed, rec["code_challenge"]):
            raise ValueError("PKCE S256 verification failed.")
        return self._issue_token_pair(client_id=client_id, scope=rec["scope"])

    def refresh_tokens(self, *, refresh_token: str, client_id: str) -> dict[str, Any]:
        rt_hash = _sha256_hex(refresh_token)
        now = time.time()
        with self._lock:
            found_key = None
            found_rec = None
            for k, v in self._tokens.items():
                if v.get("refresh_hash") and hmac.compare_digest(v["refresh_hash"], rt_hash):
                    found_key = k
                    found_rec = v
                    break
            if not found_rec or found_rec.get("refresh_expires_at", 0) < now:
                raise ValueError("Invalid or expired refresh token.")
            if found_rec.get("client_id") != client_id:
                raise ValueError("Refresh token client_id mismatch.")
            # Rotate: revoke old pair immediately
            if found_key:
                self._tokens.pop(found_key, None)
            self._save_tokens()
        return self._issue_token_pair(client_id=client_id, scope=str(found_rec.get("scope") or "mcp:editor"))

    def _issue_token_pair(self, *, client_id: str, scope: str) -> dict[str, Any]:
        access_tok = f"snat_{secrets.token_urlsafe(32)}"
        refresh_tok = f"snrt_{secrets.token_urlsafe(32)}"
        now = time.time()
        at_hash = _sha256_hex(access_tok)
        rt_hash = _sha256_hex(refresh_tok)
        with self._lock:
            self._tokens[at_hash] = {
                "client_id": client_id,
                "scope": scope,
                "expires_at": now + ACCESS_TOKEN_TTL_S,
                "refresh_hash": rt_hash,
                "refresh_expires_at": now + REFRESH_TOKEN_TTL_S,
            }
            self._save_tokens()
        return {
            "access_token": access_tok,
            "token_type": "Bearer",
            "expires_in": ACCESS_TOKEN_TTL_S,
            "refresh_token": refresh_tok,
            "scope": scope,
        }

    def verify_bearer(self, candidate: str) -> bool:
        if not candidate:
            return False
        if hmac.compare_digest(candidate.encode("utf-8"), self.owner_token.encode("utf-8")):
            return True
        at_hash = _sha256_hex(candidate)
        now = time.time()
        with self._lock:
            rec = self._tokens.get(at_hash)
            return bool(rec and float(rec.get("expires_at") or 0) > now)


def _render_consent_html(
    *,
    client_name: str,
    redirect_uri: str,
    scope: str,
    csrf_token: str,
    hidden_fields: dict[str, str],
    error_msg: str = "",
) -> str:
    esc = html.escape
    hidden_html = "\n".join(
        f'<input type="hidden" name="{esc(k)}" value="{esc(v)}">' for k, v in hidden_fields.items()
    )
    err_html = f'<div class="err">{esc(error_msg)}</div>' if error_msg else ""
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize SenseNova V5 Editor MCP</title>
<style>
  body {{ font-family: system-ui, -apple-system, sans-serif; background: #07111f; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }}
  .card {{ background: #0f1f36; border: 1px solid #1e3a5f; border-radius: 14px; padding: 28px; max-width: 440px; width: 100%; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }}
  h1 {{ font-size: 20px; margin: 0 0 8px; color: #5ef0d2; }}
  .meta {{ background: #091526; border-radius: 8px; padding: 12px; font-size: 13px; margin: 14px 0; word-break: break-all; border: 1px solid #172e4c; }}
  label {{ display: block; font-size: 13px; margin: 14px 0 6px; color: #cbd5e1; }}
  input[type=password] {{ width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #33557a; background: #07111f; color: #f8fafc; font-size: 14px; }}
  .btns {{ display: flex; gap: 10px; margin-top: 18px; }}
  button {{ flex: 1; padding: 10px 14px; border: 0; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 14px; }}
  .approve {{ background: #5ef0d2; color: #05131f; }}
  .deny {{ background: #1e293b; color: #cbd5e1; }}
  .err {{ background: rgba(239,68,68,0.18); border: 1px solid #ef4444; color: #fecaca; padding: 10px; border-radius: 8px; font-size: 13px; margin-top: 10px; }}
</style>
</head>
<body>
  <div class="card">
    <h1>SenseNova V5 Editor MCP</h1>
    <p style="font-size:14px;color:#94a3b8;margin:0">Owner-restricted OAuth 2.1 authorization</p>
    <div class="meta">
      <div><strong>Client:</strong> {esc(client_name)}</div>
      <div><strong>Scope:</strong> {esc(scope)}</div>
      <div><strong>Redirect:</strong> {esc(redirect_uri)}</div>
    </div>
    {err_html}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
      {hidden_html}
      <label for="owner_key">Owner Key (EDITOR_TOKEN)</label>
      <input id="owner_key" type="password" name="owner_key" autocomplete="off" required placeholder="Paste owner token">
      <div class="btns">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Approve</button>
      </div>
    </form>
  </div>
</body>
</html>"""


def build_oauth_router(oauth_store: OAuth21Store) -> APIRouter:
    router = APIRouter()
    base = oauth_store.public_url

    def _protected_resource_meta() -> dict[str, Any]:
        return {
            "resource": f"{base}/mcp",
            "authorization_servers": [base],
            "bearer_methods_supported": ["header"],
            "scopes_supported": ["mcp:editor"],
        }

    def _auth_server_meta() -> dict[str, Any]:
        return {
            "issuer": base,
            "authorization_endpoint": f"{base}/oauth/authorize",
            "token_endpoint": f"{base}/oauth/token",
            "registration_endpoint": f"{base}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": ["mcp:editor"],
        }

    @router.options("/{path:path}")
    async def oauth_preflight(path: str, request: Request) -> Response:
        if path.startswith("oauth/authorize"):
            return Response(status_code=405)
        return Response(status_code=204, headers=_cors_headers(request.headers.get("origin")))

    @router.get("/.well-known/oauth-protected-resource")
    @router.get("/.well-known/oauth-protected-resource/mcp")
    async def protected_resource(request: Request) -> JSONResponse:
        return JSONResponse(_protected_resource_meta(), headers=_cors_headers(request.headers.get("origin")))

    @router.get("/.well-known/oauth-authorization-server")
    @router.get("/.well-known/openid-configuration")
    async def auth_server(request: Request) -> JSONResponse:
        return JSONResponse(_auth_server_meta(), headers=_cors_headers(request.headers.get("origin")))

    @router.post("/oauth/register")
    async def register(request: Request) -> JSONResponse:
        try:
            body = await request.json()
            res = oauth_store.register_client(body if isinstance(body, dict) else {})
            return JSONResponse(res, status_code=201, headers=_cors_headers(request.headers.get("origin")))
        except ValueError as exc:
            return JSONResponse(
                {"error": "invalid_client_metadata", "error_description": str(exc)},
                status_code=400,
                headers=_cors_headers(request.headers.get("origin")),
            )

    def _validate_auth_params(params: dict[str, str]) -> tuple[dict[str, Any] | None, str | None]:
        client_id = params.get("client_id", "")
        redirect_uri = params.get("redirect_uri", "")
        response_type = params.get("response_type", "")
        challenge = params.get("code_challenge", "")
        method = params.get("code_challenge_method", "")
        client = oauth_store.get_client(client_id)
        if not client:
            return None, "Unknown client_id."
        if redirect_uri not in (client.get("redirect_uris") or []):
            return None, "redirect_uri is not registered for this client."
        if response_type != "code":
            return None, "response_type must be 'code'."
        if not challenge or method != "S256":
            return None, "PKCE S256 code_challenge is required."
        return client, None

    @router.get("/oauth/authorize")
    async def authorize_get(request: Request) -> Response:
        qp = dict(request.query_params)
        client, err = _validate_auth_params(qp)
        if err or not client:
            return HTMLResponse(f"<h3>OAuth Error</h3><p>{html.escape(err or 'Invalid request')}</p>", status_code=400)
        scope = qp.get("scope") or "mcp:editor"
        hidden = {
            "client_id": qp["client_id"],
            "redirect_uri": qp["redirect_uri"],
            "response_type": "code",
            "code_challenge": qp["code_challenge"],
            "code_challenge_method": "S256",
            "scope": scope,
            "state": qp.get("state", ""),
        }
        phash = _sha256_hex(json.dumps(hidden, sort_keys=True))
        csrf = oauth_store.sign_csrf(phash)
        return HTMLResponse(
            _render_consent_html(
                client_name=client.get("client_name", "MCP Client"),
                redirect_uri=hidden["redirect_uri"],
                scope=scope,
                csrf_token=csrf,
                hidden_fields=hidden,
            )
        )

    @router.post("/oauth/authorize")
    async def authorize_post(request: Request) -> Response:
        raw = (await request.body()).decode("utf-8", "replace")
        form_multi = parse_qs(raw, keep_blank_values=True)
        form = {k: v[0] for k, v in form_multi.items()}
        client, err = _validate_auth_params(form)
        if err or not client:
            return HTMLResponse(f"<h3>OAuth Error</h3><p>{html.escape(err or 'Invalid request')}</p>", status_code=400)

        hidden = {
            "client_id": form["client_id"],
            "redirect_uri": form["redirect_uri"],
            "response_type": "code",
            "code_challenge": form["code_challenge"],
            "code_challenge_method": "S256",
            "scope": form.get("scope") or "mcp:editor",
            "state": form.get("state", ""),
        }
        phash = _sha256_hex(json.dumps(hidden, sort_keys=True))
        if not oauth_store.verify_csrf(form.get("csrf_token", ""), phash):
            return HTMLResponse("<h3>Invalid or expired CSRF token</h3>", status_code=403)

        sep = "&" if "?" in hidden["redirect_uri"] else "?"
        if form.get("decision") == "deny":
            q = {"error": "access_denied"}
            if hidden["state"]:
                q["state"] = hidden["state"]
            return RedirectResponse(f"{hidden['redirect_uri']}{sep}{urlencode(q)}", status_code=302)

        owner_key = form.get("owner_key", "").strip()
        if not owner_key or not hmac.compare_digest(owner_key.encode("utf-8"), oauth_store.owner_token.encode("utf-8")):
            csrf = oauth_store.sign_csrf(phash)
            return HTMLResponse(
                _render_consent_html(
                    client_name=client.get("client_name", "MCP Client"),
                    redirect_uri=hidden["redirect_uri"],
                    scope=hidden["scope"],
                    csrf_token=csrf,
                    hidden_fields=hidden,
                    error_msg="Invalid owner key.",
                ),
                status_code=401,
            )

        code = oauth_store.mint_auth_code(
            client_id=hidden["client_id"],
            redirect_uri=hidden["redirect_uri"],
            code_challenge=hidden["code_challenge"],
            scope=hidden["scope"],
            state=hidden["state"],
        )
        q = {"code": code}
        if hidden["state"]:
            q["state"] = hidden["state"]
        return RedirectResponse(f"{hidden['redirect_uri']}{sep}{urlencode(q)}", status_code=302)

    @router.post("/oauth/token")
    async def token_endpoint(request: Request) -> JSONResponse:
        ct = (request.headers.get("content-type") or "").lower()
        raw = (await request.body()).decode("utf-8", "replace")
        if "application/json" in ct:
            try:
                params = json.loads(raw)
            except ValueError:
                return JSONResponse({"error": "invalid_request"}, status_code=400, headers=_cors_headers(request.headers.get("origin")))
        else:
            params = {k: v[0] for k, v in parse_qs(raw, keep_blank_values=True).items()}

        client_id = str(params.get("client_id") or "")
        client_secret = str(params.get("client_secret") or "") or None
        auth_hdr = request.headers.get("authorization") or ""
        if auth_hdr.lower().startswith("basic "):
            try:
                decoded = base64.b64decode(auth_hdr[6:].strip()).decode("utf-8")
                if ":" in decoded:
                    cid, csec = decoded.split(":", 1)
                    client_id = client_id or cid
                    client_secret = client_secret or csec
            except Exception:
                return JSONResponse({"error": "invalid_client"}, status_code=401, headers=_cors_headers(request.headers.get("origin")))

        client = oauth_store.get_client(client_id)
        if not client or not oauth_store.authenticate_client(client, client_secret):
            return JSONResponse({"error": "invalid_client"}, status_code=401, headers=_cors_headers(request.headers.get("origin")))

        grant = str(params.get("grant_type") or "")
        try:
            if grant == "authorization_code":
                tok = oauth_store.exchange_code(
                    code=str(params.get("code") or ""),
                    client_id=client_id,
                    redirect_uri=str(params.get("redirect_uri") or ""),
                    code_verifier=str(params.get("code_verifier") or ""),
                )
            elif grant == "refresh_token":
                tok = oauth_store.refresh_tokens(
                    refresh_token=str(params.get("refresh_token") or ""),
                    client_id=client_id,
                )
            else:
                return JSONResponse({"error": "unsupported_grant_type"}, status_code=400, headers=_cors_headers(request.headers.get("origin")))
            return JSONResponse(tok, headers={**_cors_headers(request.headers.get("origin")), "Cache-Control": "no-store"})
        except ValueError as exc:
            return JSONResponse(
                {"error": "invalid_grant", "error_description": str(exc)},
                status_code=400,
                headers=_cors_headers(request.headers.get("origin")),
            )

    return router
