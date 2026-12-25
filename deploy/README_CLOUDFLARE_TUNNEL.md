# Option 2 Deployment Guide — Always-On `https://editor-mcp.kishorlab.dev/mcp`

Your laptop is **not** required once deployed on Oracle VPS (`ollama-server-a1`).
All **13 MCP tools** (including `gpu_status`, `gpu_start`, `gpu_stop`, `model_status`, `model_restart`), **OAuth 2.1 + PKCE S256 + DCR**, **Bearer / X-API-Key dual auth**, SQLite job persistence, and `editor://` skill resources run inside one lightweight container (`~150 MB` RAM, zero GPU on VPS).

## 1. Security & Auth Architecture
- **Discovery:**
  - `https://editor-mcp.kishorlab.dev/.well-known/oauth-protected-resource`
  - `https://editor-mcp.kishorlab.dev/.well-known/oauth-authorization-server`
  - `https://editor-mcp.kishorlab.dev/.well-known/openid-configuration`
- **DCR:** `POST /oauth/register`
- **Owner Consent:** `GET/POST /oauth/authorize` (requires `EDITOR_TOKEN`, CSRF-protected, HTML-escaped)
- **Token + Rotating Refresh:** `POST /oauth/token` (PKCE S256, 24h access / 90d rolling refresh, SHA-256 hashed in `0600` `oauth-tokens.json`)
- **Dual Auth on `/mcp` and `/v1/*`:**
  - OAuth 2.1 `Authorization: Bearer <access_token>` (ChatGPT Mobile/Web, Claude, Gemini)
  - Static owner token `Authorization: Bearer <EDITOR_TOKEN>` or `X-API-Key: <EDITOR_TOKEN>` (Antigravity, n8n, CLI)
  - Unauthenticated requests always return **`HTTP 401`** with `WWW-Authenticate: Bearer resource_metadata=...`

## 2. Client Connection Instructions

| Client | How to Connect |
|---|---|
| **ChatGPT Mobile / ChatGPT Web** | Settings → Connectors / MCP → Add Custom MCP → URL: **`https://editor-mcp.kishorlab.dev/mcp`** → Auth: **OAuth** (auto-discovered via DCR + PKCE S256). On the consent screen, paste your private `EDITOR_TOKEN` and click **Approve**. Once linked on Web, it appears automatically on ChatGPT Mobile. |
| **Claude (Web / Desktop / Code)** | Custom MCP / Connector URL: **`https://editor-mcp.kishorlab.dev/mcp`** (supports both **OAuth 2.1** and `Authorization: Bearer <EDITOR_TOKEN>`). |
| **Gemini CLI / MCP Client** | URL: **`https://editor-mcp.kishorlab.dev/mcp`**, header `Authorization: Bearer <EDITOR_TOKEN>` (or OAuth 2.1 if supported by your client). |
| **Antigravity** | Add Streamable HTTP MCP server URL: **`https://editor-mcp.kishorlab.dev/mcp`**, header `Authorization: Bearer <EDITOR_TOKEN>`. |
| **n8n** | Use REST endpoints (`https://editor-mcp.kishorlab.dev/v1/jobs`, `/v1/gpu/status`, etc.) or MCP client node with Header Auth (`X-API-Key: <EDITOR_TOKEN>`). |

## 3. GPU Lifecycle Guarantees
- **`auto_stop_enabled: false`** — NEVER stops the Colab GPU after a job or during inactivity.
- **`gpu_start`** — Explicitly authorized only (`explicit_user_approval=true`); reuses existing G4 where possible; refuses silent allocation unless `allow_create_runtime=true`.
- **`gpu_stop`** — Explicitly authorized only (`explicit_user_approval=true` + `confirm_terminate_runtime=true`); respects `active_job_policy` (`refuse`|`cancel`), stops vLLM, calls Colab `delete_runtime`, and **verifies termination**.
- **`model_status` / `model_restart`** — Inspect or restart SenseNova vLLM on the existing G4 without reallocating or deleting the GPU.
- If Colab terminates or expires a session, `gpu_status` reports `terminated_by_colab_or_expired` with the exact reason and **never auto-restarts**.
