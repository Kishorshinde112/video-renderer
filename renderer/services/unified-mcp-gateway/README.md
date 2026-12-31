# Video Studio V5 — Single Unified MCP Gateway (Docker)

Exposes **one MCP endpoint** (`POST /mcp`) for ChatGPT, Claude, and Gemini:
- Routes **4 multimodal inspection tools** (`inspect_frame`, `inspect_frame_range`, `get_audio_preview`, `get_render_result`) **plus MCP Resources** (`resources/list`, `resources/templates/list`, `resources/read`) directly to native Studio V5 `/mcp` using the server-side least-privilege `ai_inspector_readonly` key — preserving native `ImageContent`, `AudioContent`, `EmbeddedResource`, and `ResourceLink` verbatim (never converted to JSON text by n8n).
- Accepts **both** flat structured parameters AND legacy `{ "params_json": "{...}" }` on those 4 tools (auto-unwrapped).
- Routes all **other 49+ tools** (`create_project_v5`, `append_scenes_v5`, `replace_scene_v5`, `concat_renders_v5`, `render_project_v5`, `wake_server`, `get_server_status`, `pause_server`, etc.) transparently to your always-on `n8n` MCP endpoint.
- Stays online even when InstaBox is suspended: `tools/list`, `wake_server`, `get_server_status`, and `pause_server` keep working, while Studio inspection calls return a clean `STUDIO_SUSPENDED_OR_UNREACHABLE` error without silently waking the VM.

## Deploy on `n8n.kishorlab.dev` Docker VPS

1. Copy `services/unified-mcp-gateway/` to your VPS (e.g. `/opt/studio-unified-mcp-gateway`).
2. `cp .env.example .env` and fill in `GATEWAY_API_KEY`, `N8N_MCP_URL` (e.g. `http://n8n:5678/mcp/video-studio` or public HTTPS URL), `STUDIO_MCP_URL`, and `STUDIO_INSPECT_API_KEY` (the `ai_inspector_readonly` key from `/data/state/secrets/studio_v5_staging.env` on InstaBox).
3. `docker compose up -d --build`
4. Verify health: `curl http://127.0.0.1:8790/health`
5. Route a public HTTPS path (e.g. `https://mcp.kishorlab.dev/mcp` or `https://n8n.kishorlab.dev/unified-mcp` via Caddy / Nginx / Traefik / Cloudflare Tunnel) to `http://127.0.0.1:8790/mcp`.

### Nginx snippet
```nginx
location /unified-mcp {
    proxy_pass http://127.0.0.1:8790/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;
    proxy_read_timeout 180s;
}
```

### Connect AI Client
- URL: `https://n8n.kishorlab.dev/unified-mcp` (or your dedicated subdomain)
- Header: `Authorization: Bearer <GATEWAY_API_KEY>`
