# Colab GPU Render Orchestrator for Studio V4

Isolated orchestration module in `/data/video-studio/colab_render/` that executes **Universal Production Engine V4** (`/data/video-studio/v4/`) renders on Google Colab GPUs via the official `colaboratory.googleapis.com` REST API, while keeping `/data` on InstaBox as persistent storage.

Zero existing files in `/data/video-studio/v4/` are modified.

## T4-Only 5-Second Smoke Test (10-Min Budget, No Retry, No Upgrade)

```bash
# Dry-run validation (0 live API calls, 0 Colab runtimes, 0 compute units)
/data/video-studio/colab_render/run-t4-smoke-test.sh --dry-run

# Live T4 smoke test (only after placing short-lived token in /run/user/1000/colab_access_token)
/data/video-studio/colab_render/run-t4-smoke-test.sh
```

## Full Production Commands

```bash
# Render full production board (T4 default; also supports L4, A100, H100; --high-mem on T4/A100)
/data/video-studio/colab_render/render-colab.sh --board /data/video-studio/v4/board.json --gpu T4

# Recover completed outputs after InstaBox auto-suspension & clean orphaned owned runtimes
/data/video-studio/colab_render/render-colab.sh recover

# List or inspect jobs
/data/video-studio/colab_render/render-colab.sh list
/data/video-studio/colab_render/render-colab.sh status <job_id>
```

## Authentication Options

1. **Short-lived OAuth access token (recommended for first test — no refresh token on VPS):**
   - Store token in RAM-backed `tmpfs`: `/run/user/1000/colab_access_token` (`chmod 600`), or set `COLAB_ACCESS_TOKEN_FILE` / `COLAB_ACCESS_TOKEN`.
2. **Long-lived ADC refresh token (for unattended `--transfer drive` automation):**
   - Store minimal-scope `authorized_user` ADC (`colaboratory` + `drive.file`) at `/data/state/secrets/colab_adc.json` (`chmod 600`).
