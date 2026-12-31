# Video Studio V5 — Native Multimodal MCP Connection Guide (Staging)

- **Native StreamableHTTP MCP Endpoint:** `https://studio-v5-staging.indiannews360.live/mcp`
- **Transport:** Stateless HTTP `POST` (`Accept: application/json, text/event-stream`)
- **Authentication:** `Authorization: Bearer <API_KEY>` or `X-API-Key: <API_KEY>`
- **Optional Profile Header:** `X-MCP-Client-Profile: auto | gemini | claude | chatgpt | raw_mcp | links_only`
- **Signed URLs:** Disabled by default on native `/mcp` inspection tools (`include_signed_url: false`). Pass `include_signed_url: true` only when minting human delivery links.
- **No public media:** All MCP resources (`studio://jobs/{job_id}/video` and `studio://jobs/{job_id}/artifacts/{artifact_id}`) enforce strict owner isolation and server byte caps.

## Least-Privilege Inspection Credential (`ai_inspector_readonly`)

A dedicated read/inspection-only credential exists in `/data/state/secrets/studio_v5_staging.env` under `STUDIO_AUTH_KEYS_JSON` with:
- `owner_id`: `owner_n8n_adapter`
- `label`: `ai_inspector_readonly`
- `scopes`: `["studio:read", "studio:inspect"]`

It has:
- **ALLOWED:** read-only project/job queries, `inspect_frame`, `inspect_frame_range`, `get_audio_preview`, `get_quality_report`, `get_render_result`, `resources/list`, `resources/read`.
- **DENIED (`403` / omitted from `tools/list`):** all mutating project/storyboard/asset/edit tools, all render dispatch/cancel/resume tools, `issue_result_link`, all legacy `/api/*` & legacy MCP tools, and all `/v1/approvals/*` endpoints.

Retrieve the key locally on the InstaBox host (never paste secrets in chat):
```bash
python3 -c '
import json
for line in open("/data/state/secrets/studio_v5_staging.env"):
    if line.startswith("STUDIO_AUTH_KEYS_JSON="):
        for p in json.loads(line.split("=",1)[1].strip().strip("\x27\"")):
            if p.get("label") == "ai_inspector_readonly":
                print(p["key"])
'
```

## Client Connection Instructions

### 1. Claude (Claude Code / Claude Desktop)
- **What works natively:** `ImageContent` (contact sheets, individual frames, transition strips, keyframes) + structured QC JSON + `ResourceLink`.
- **Automatic guard:** `client_profile: "claude"` automatically suppresses `AudioContent` and raw `video/mp4` blobs (which Claude cannot ingest) and automatically builds the **multimodal fallback bundle** when `include_clip: true`.
- **Claude Code (direct HTTP):**
  ```bash
  claude mcp add --transport http video-studio-v5-inspect \
    https://studio-v5-staging.indiannews360.live/mcp \
    --header "Authorization: Bearer <AI_INSPECTOR_KEY>" \
    --header "X-MCP-Client-Profile: claude"
  ```
- **Claude Desktop (via stdio proxy `tools/studio-mcp-proxy.mjs`):**
  ```json
  {
    "mcpServers": {
      "video-studio-v5-inspect": {
        "command": "node",
        "args": ["/path/to/tools/studio-mcp-proxy.mjs"],
        "env": {
          "STUDIO_MCP_URL": "https://studio-v5-staging.indiannews360.live/mcp",
          "STUDIO_MCP_API_KEY": "<AI_INSPECTOR_KEY>",
          "STUDIO_MCP_CLIENT_PROFILE": "claude"
        }
      }
    }
  }
  ```

### 2. Gemini (Gemini CLI / Google ADK / Antigravity)
- **What works natively:** `ImageContent`, `AudioContent` (MP3/WAV), `EmbeddedResource` (`video/mp4` clip `<= 4 MiB`), and `ResourceLink` + `resources/read` (up to `25 MiB`).
- **Gemini CLI (`settings.json`):**
  ```json
  {
    "mcpServers": {
      "video-studio-v5-inspect": {
        "httpUrl": "https://studio-v5-staging.indiannews360.live/mcp",
        "headers": {
          "Authorization": "Bearer <AI_INSPECTOR_KEY>",
          "X-MCP-Client-Profile": "gemini"
        }
      }
    }
  }
  ```

### 3. ChatGPT (Custom MCP Connector / Developer Mode)
- **Direct URL:** `https://studio-v5-staging.indiannews360.live/mcp`
- **Auth:** Bearer token header (`Authorization: Bearer <AI_INSPECTOR_KEY>`) + optional `X-MCP-Client-Profile: chatgpt`.
- **Honest limitations:** Standard ChatGPT custom MCP connectors frequently drop or stringify native `ImageContent`, do not ingest `AudioContent`, and cannot watch raw `video/mp4` blobs. `client_profile: "chatgpt"` caps aggregate payloads at `2 MiB` and always attaches structured QC JSON + fallback metadata. When inspecting visually inside ChatGPT, verify whether ChatGPT renders inline images or explicitly pass `include_signed_url: true` for human viewing.

## Smoke-Test Prompt (After Connecting)
Ask your connected AI client:
> "Inspect `job_f57fbeb1842eb13d` using `inspect_frame_range` (`contact_sheet: true`, `sample_count: 9`, `include_clip: true`) and tell me honestly whether you actually *saw* the PNG image(s), *heard* any audio preview, or received only text JSON."
