# Video Studio V5 — Database Migration, Staging Promotion & Rollback

## 1. SQLite Schema & Migrations (`src/v5/store.js`)
V5 uses Node 22 built-in `node:sqlite` (`DatabaseSync`) with:
- `PRAGMA journal_mode = WAL;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA foreign_keys = ON;`
- Automatic idempotent bootstrap in `createV5Store({ dataDir })` tracked in `schema_migrations` (`MIGRATION_VERSION = 1`).

### Tables
| Table | Purpose |
|---|---|
| `schema_migrations` | Applied integer migration versions |
| `projects` | Current project revision, `spec_json`, `render_active`, `legacy_id` |
| `project_revisions` | Immutable append-only revision history (supports rollback via new revision) |
| `proposals` | Scene-relative patch proposals, diffs, impact reports, candidate spec, expiration |
| `render_jobs` | Job state machine (`queued`/`running`/`ready`/`failed`/`timed_out`), renderer provenance, `claim_nonce` |
| `preview_idempotency` | Primary key `(owner_id, project_id, request_id)` + `request_fingerprint` |
| `artifacts` | Committed artifact IDs, SHA-256, bytes, MIME type, path |
| `render_cache` | Content-addressed `plate_3d` / `scene_2d` / `audio` cache with SHA-256 & hit count |
| `outbox` | Durable job dispatch outbox (updated on claim) |

### Legacy Project Migration
No destructive conversion is performed on `/data/spikes/studio/projects/`. Legacy 12-char projects are lazily imported on demand when `owner_primary` requests `GET /v1/projects/<legacy_id>` (or MCP `get_project_v5`), generating deterministic IDs `prj_leg_<legacy_id>` and `sc_<legacy_id>_<idx>`.

### Future Migrations
Add numbered SQL steps gated by `schema_migrations.version` before creating new columns/indexes. Back up `studio_v5.sqlite` (and `-wal`/`-shm` via `VACUUM INTO 'backup.sqlite'`) before running schema changes on production data.

## 2. Feature Flag & Environment Variables
| Variable | Default | Description |
|---|---|---|
| `STUDIO_V5_ENABLED` | `1` (staging) | Set `0` to disable all `/v1/*` routes and V5 MCP tools instantly |
| `STUDIO_DATA_DIR` | `/data/spikes/studio-v5-staging/staging_data` | Directory holding `studio_v5.sqlite`, jobs, and cache |
| `STUDIO_RENDER_BACKEND` | `stub` | `stub`, `local_2d`, or `colab` |
| `STUDIO_ALLOW_REAL_GPU` | `0` | Must be `1` to permit live Colab GPU dispatch |
| `STUDIO_API_KEY` | required (≥24 chars) | Primary server API key |
| `STUDIO_AUTH_KEYS_JSON` | optional | Multi-principal JSON array `[{ key, owner_id, scopes }]` |
| `STUDIO_SIGNING_SECRET` | derived from API key | HMAC secret for approval/full-preview/delivery tokens |
| `STUDIO_CALLBACK_SECRET` | derived from API key | HMAC secret for worker completion callbacks |
| `STUDIO_RATE_LIMIT_MAX` | `240` | Per-owner sliding-window requests per 60s |
| `PORT` | `8788` (staging) | Listening port (`8787` is live v0.1 production) |

## 3. Staging Verification Checklist (Before Promotion)
1. Authenticate against `https://n8n.kishorlab.dev` and replay passing fixtures from `oKbEZSM8jswNsdk8` / `executions/8823` / `iJ5E5cL3jw5xEG3f` against staging port `8788`.
2. Verify all 35 acceptance tests + MCP/legacy smoke tests pass (`node --test tests/v5/*.test.mjs`).
3. Obtain explicit approval for the Section 18 live Colab T4 A–F benchmark with `STUDIO_ALLOW_REAL_GPU=1`.
4. Provision distinct `STUDIO_SIGNING_SECRET`, `STUDIO_CALLBACK_SECRET`, and `STUDIO_AUTH_KEYS_JSON` (never hardcoded).
5. Deploy external persistent control-plane mirror if status polling must survive InstaBox suspension.
6. Confirm `/data` disk free space and configure cache TTL/LRU pruning.

## 4. Rollback Instructions
Live production (`/data/spikes/studio`, PID `98546`, port `8787`) was **never modified** during staging implementation.
- **Git checkpoint:** `/data/spikes/studio` on branch `main` at commit `d996ba2`, tag `checkpoint/v0.1-pre-v5`.
- **Disable V5 instantly (if later promoted):** Set `STUDIO_V5_ENABLED=0` and restart the Studio process; all legacy `/api/*` and `/mcp` routes remain unchanged.
- **Full code rollback:**
  ```bash
  cd /data/spikes/studio
  git checkout checkpoint/v0.1-pre-v5
  # Restart production service via existing start.sh
  ```
- **Remove staging worktree (optional cleanup):**
  ```bash
  cd /data/spikes/studio
  git worktree remove /data/spikes/studio-v5-staging
  git branch -D feat/video-studio-v5
  ```
