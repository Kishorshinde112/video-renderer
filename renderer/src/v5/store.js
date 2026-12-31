// Durable SQLite control plane for Video Studio V5 (WAL mode, atomic CAS, idempotency, crash recovery).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { V5Error } from './errors.js';
import { SCHEMA_VERSION, importLegacyProjectToV5 } from './schema.js';

export const MIGRATION_VERSION = 2;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  revision TEXT NOT NULL,
  revision_seq INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  render_active INTEGER NOT NULL DEFAULT 0,
  legacy_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);

CREATE TABLE IF NOT EXISTS project_revisions (
  project_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  revision_seq INTEGER NOT NULL,
  parent_revision TEXT,
  spec_json TEXT NOT NULL,
  reason TEXT,
  proposal_token TEXT,
  actor_owner_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision)
);

CREATE TABLE IF NOT EXISTS proposals (
  proposal_token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  scene_id TEXT NOT NULL,
  base_revision TEXT NOT NULL,
  patch_json TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  impact_json TEXT NOT NULL,
  candidate_spec_json TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  applied_revision TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_project ON proposals(project_id);

CREATE TABLE IF NOT EXISTS render_jobs (
  job_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  base_revision TEXT NOT NULL,
  proposal_token TEXT,
  scope TEXT NOT NULL,
  scene_ids_json TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  requested_renderer TEXT NOT NULL,
  actual_renderer TEXT,
  renderer_version TEXT,
  gpu_device TEXT,
  acceleration_backend TEXT,
  scene_mix_json TEXT NOT NULL,
  duration_seconds REAL,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  error_json TEXT,
  snapshot_json TEXT NOT NULL,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  claim_nonce TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON render_jobs(owner_id);
CREATE INDEX IF NOT EXISTS idx_jobs_project ON render_jobs(project_id);

CREATE TABLE IF NOT EXISTS preview_idempotency (
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  job_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, project_id, request_id)
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id);

CREATE TABLE IF NOT EXISTS render_cache (
  cache_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_hit_at TEXT
);

CREATE TABLE IF NOT EXISTS render_segments (
  job_id TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  start_frame INTEGER NOT NULL,
  end_frame INTEGER NOT NULL,
  status TEXT NOT NULL,
  sha256 TEXT,
  file_path TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, segment_index)
);
CREATE INDEX IF NOT EXISTS idx_segments_job ON render_segments(job_id);

CREATE TABLE IF NOT EXISTS outbox (
  outbox_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS storyboards (
  storyboard_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT,
  creative_direction_id TEXT NOT NULL,
  title TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_storyboards_owner ON storyboards(owner_id);

CREATE TABLE IF NOT EXISTS assets (
  asset_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  current_version_id TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assets_owner ON assets(owner_id);

CREATE TABLE IF NOT EXISTS asset_versions (
  version_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  preview_path TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_versions_sha ON asset_versions(owner_id, sha256);

CREATE TABLE IF NOT EXISTS project_asset_deps (
  project_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  asset_ref TEXT NOT NULL,
  asset_id TEXT,
  version_id TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision, asset_ref)
);

CREATE TABLE IF NOT EXISTS reference_analyses (
  analysis_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  asset_id TEXT,
  source_sha256 TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_analyses_owner ON reference_analyses(owner_id);

CREATE TABLE IF NOT EXISTS polish_passes (
  project_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  pass_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, owner_id)
);

CREATE TABLE IF NOT EXISTS approval_requests (
  request_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  base_revision TEXT NOT NULL,
  mode TEXT NOT NULL,
  gpu TEXT NOT NULL,
  scene_ids_json TEXT NOT NULL,
  cost_estimate_json TEXT,
  status TEXT NOT NULL,
  approved_jti TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consumed_approvals (
  jti TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  base_revision TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  request_id TEXT,
  job_id TEXT,
  consumed_at TEXT NOT NULL
);
`;

const nowIso = () => new Date().toISOString();
const opaqueId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const revId = (seq) => `rev_${String(seq).padStart(4, '0')}_${crypto.randomBytes(4).toString('hex')}`;

export function createV5Store({ dataDir, legacyProjectsDir = '/data/spikes/studio/projects', defaultOwnerId = 'owner_primary' } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'studio_v5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  // Safe additive column migrations for approval_requests (owner one-click approvals)
  for (const [col, def] of [
    ['action', "TEXT DEFAULT 'project_render'"],
    ['approved_token', 'TEXT'],
    ['proposal_token', 'TEXT'],
    ['target_revision', 'TEXT'],
    ['timeline_sha256', 'TEXT'],
  ]) {
    const cols = db.prepare('PRAGMA table_info(approval_requests)').all().map((c) => c.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE approval_requests ADD COLUMN ${col} ${def}`);
  }

  // Idempotent v2 column migrations on render_jobs
  const existingCols = new Set(db.prepare('PRAGMA table_info(render_jobs)').all().map((c) => c.name));
  for (const [col, ddl] of [
    ['worker_heartbeat_at', 'TEXT'],
    ['cancelled_at', 'TEXT'],
    ['parent_job_id', 'TEXT'],
    ['cost_estimate_json', 'TEXT'],
  ]) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE render_jobs ADD COLUMN ${col} ${ddl};`);
    }
  }
  const migRow = db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(MIGRATION_VERSION);
  if (!migRow) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(MIGRATION_VERSION, nowIso());
  }

  function withTx(fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const res = fn();
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  function rowToProject(row) {
    if (!row) return null;
    return {
      project_id: row.project_id,
      owner_id: row.owner_id,
      title: row.title,
      schema_version: row.schema_version,
      revision: row.revision,
      revision_seq: row.revision_seq,
      spec: JSON.parse(row.spec_json),
      render_active: Boolean(row.render_active),
      legacy_id: row.legacy_id || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function createProject({ owner_id, spec, project_id = null, legacy_id = null }) {
    const pid = project_id || opaqueId('prj');
    const rev = revId(1);
    const ts = nowIso();
    const specJson = JSON.stringify(spec);
    return withTx(() => {
      db.prepare(`
        INSERT INTO projects (project_id, owner_id, title, schema_version, revision, revision_seq, spec_json, render_active, legacy_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, 0, ?, ?, ?)
      `).run(pid, owner_id, spec.title, spec.schema_version || SCHEMA_VERSION, rev, specJson, legacy_id, ts, ts);
      db.prepare(`
        INSERT INTO project_revisions (project_id, revision, revision_seq, parent_revision, spec_json, reason, proposal_token, actor_owner_id, created_at)
        VALUES (?, ?, 1, NULL, ?, ?, NULL, ?, ?)
      `).run(pid, rev, specJson, legacy_id ? 'legacy_import' : 'initial_create', owner_id, ts);
      return rowToProject(db.prepare('SELECT * FROM projects WHERE project_id = ?').get(pid));
    });
  }

  function getProject(projectId, ownerId) {
    let row = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
    if (!row && ownerId === defaultOwnerId && /^[a-z0-9]{12}$/.test(projectId)) {
      // Lazy deterministic import of legacy v0.1 projects for the primary owner
      const legacyFile = path.join(legacyProjectsDir, projectId, 'project.json');
      if (fs.existsSync(legacyFile)) {
        const legacyData = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        const v5Spec = importLegacyProjectToV5(legacyData);
        return createProject({ owner_id: ownerId, spec: v5Spec, project_id: `prj_leg_${projectId}`, legacy_id: projectId });
      }
    }
    if (!row && ownerId === defaultOwnerId && projectId.startsWith('prj_leg_')) {
      const legId = projectId.slice('prj_leg_'.length);
      if (/^[a-z0-9]{12}$/.test(legId)) {
        const legacyFile = path.join(legacyProjectsDir, legId, 'project.json');
        if (fs.existsSync(legacyFile)) {
          const legacyData = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
          const v5Spec = importLegacyProjectToV5(legacyData);
          return createProject({ owner_id: ownerId, spec: v5Spec, project_id: projectId, legacy_id: legId });
        }
      }
    }
    if (!row || row.owner_id !== ownerId) {
      throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
    }
    return rowToProject(row);
  }

  function listRevisions(projectId, ownerId) {
    getProject(projectId, ownerId);
    return db.prepare(`
      SELECT revision, revision_seq, parent_revision, reason, proposal_token, created_at
      FROM project_revisions WHERE project_id = ? ORDER BY revision_seq DESC
    `).all(projectId);
  }

  function getRevisionSpec(projectId, revision, ownerId) {
    const p = db.prepare('SELECT owner_id FROM projects WHERE project_id = ?').get(projectId);
    if (!p || p.owner_id !== ownerId) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
    const row = db.prepare('SELECT spec_json FROM project_revisions WHERE project_id = ? AND revision = ?').get(projectId, revision);
    return row ? JSON.parse(row.spec_json) : null;
  }

  function setProjectRenderActive(projectId, active) {
    db.prepare('UPDATE projects SET render_active = ?, updated_at = ? WHERE project_id = ?')
      .run(active ? 1 : 0, nowIso(), projectId);
  }

  function saveProposal({ owner_id, project_id, scene_id, base_revision, patch, diff, impact, candidate_spec, fingerprint, ttl_seconds = 1800 }) {
    const token = opaqueId('prop');
    const ts = nowIso();
    const expiresAt = new Date(Date.now() + ttl_seconds * 1000).toISOString();
    db.prepare(`
      INSERT INTO proposals (proposal_token, owner_id, project_id, scene_id, base_revision, patch_json, diff_json, impact_json, candidate_spec_json, fingerprint, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      token, owner_id, project_id, scene_id, base_revision,
      JSON.stringify(patch), JSON.stringify(diff), JSON.stringify(impact),
      JSON.stringify(candidate_spec), fingerprint, expiresAt, ts,
    );
    return { proposal_token: token, expires_at: expiresAt, fingerprint };
  }

  function getProposal(proposalToken, ownerId, projectId = null) {
    const row = db.prepare('SELECT * FROM proposals WHERE proposal_token = ?').get(proposalToken);
    if (!row || row.owner_id !== ownerId || (projectId && row.project_id !== projectId)) {
      throw new V5Error('PROJECT_NOT_FOUND', 'Proposal not found');
    }
    return {
      proposal_token: row.proposal_token,
      owner_id: row.owner_id,
      project_id: row.project_id,
      scene_id: row.scene_id,
      base_revision: row.base_revision,
      patch: JSON.parse(row.patch_json),
      diff: JSON.parse(row.diff_json),
      impact: JSON.parse(row.impact_json),
      candidate_spec: JSON.parse(row.candidate_spec_json),
      fingerprint: row.fingerprint,
      expires_at: row.expires_at,
      applied_revision: row.applied_revision,
      created_at: row.created_at,
    };
  }

  function expireProposalForTest(proposalToken) {
    db.prepare('UPDATE proposals SET expires_at = ? WHERE proposal_token = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), proposalToken);
  }

  function applyProposalAtomic({ owner_id, project_id, proposal_token, expected_revision }) {
    return withTx(() => {
      const pRow = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(project_id);
      if (!pRow || pRow.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
      if (pRow.render_active) throw new V5Error('PROJECT_BUSY', 'Project has an active render and cannot be edited');

      const propRow = db.prepare('SELECT * FROM proposals WHERE proposal_token = ?').get(proposal_token);
      if (!propRow || propRow.owner_id !== owner_id || propRow.project_id !== project_id) {
        throw new V5Error('PROJECT_NOT_FOUND', 'Proposal not found');
      }
      if (Date.parse(propRow.expires_at) <= Date.now()) {
        throw new V5Error('PROPOSAL_EXPIRED', 'Proposal token has expired');
      }
      if (pRow.revision !== expected_revision || propRow.base_revision !== pRow.revision) {
        throw new V5Error('STALE_REVISION', 'Project revision has changed since proposal was created', {
          details: { expected_revision, current_revision: pRow.revision, proposal_base_revision: propRow.base_revision },
        });
      }

      const nextSeq = pRow.revision_seq + 1;
      const newRev = revId(nextSeq);
      const ts = nowIso();
      db.prepare(`
        UPDATE projects SET revision = ?, revision_seq = ?, spec_json = ?, updated_at = ?
        WHERE project_id = ? AND revision = ?
      `).run(newRev, nextSeq, propRow.candidate_spec_json, ts, project_id, pRow.revision);
      db.prepare(`
        INSERT INTO project_revisions (project_id, revision, revision_seq, parent_revision, spec_json, reason, proposal_token, actor_owner_id, created_at)
        VALUES (?, ?, ?, ?, ?, 'proposal_apply', ?, ?, ?)
      `).run(project_id, newRev, nextSeq, pRow.revision, propRow.candidate_spec_json, proposal_token, owner_id, ts);
      db.prepare('UPDATE proposals SET applied_revision = ? WHERE proposal_token = ?').run(newRev, proposal_token);

      return {
        project_id,
        previous_revision: pRow.revision,
        revision: newRev,
        scene_id: propRow.scene_id,
        status: 'applied',
      };
    });
  }

  function replaceProjectTimelineAtomic({ owner_id, project_id, expected_revision, spec }) {
    return withTx(() => {
      const pRow = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(project_id);
      if (!pRow || pRow.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
      if (pRow.render_active) throw new V5Error('PROJECT_BUSY', 'Cannot replace timeline while a render is active');
      if (pRow.revision !== expected_revision) {
        throw new V5Error('CONFLICT_STALE_REVISION', `Expected revision ${expected_revision}, actual ${pRow.revision}`, {
          details: { expected_revision, actual_revision: pRow.revision },
        });
      }
      const nextSeq = pRow.revision_seq + 1;
      const specJson = JSON.stringify(spec);
      const revHash = crypto.createHash('sha256').update(specJson).digest('hex').slice(0, 8);
      const newRev = `rev_${String(nextSeq).padStart(4, '0')}_${revHash}`;
      const ts = nowIso();
      db.prepare('INSERT INTO project_revisions (project_id, revision, revision_seq, parent_revision, spec_json, reason, proposal_token, actor_owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run(project_id, newRev, nextSeq, pRow.revision, specJson, 'timeline_replace', owner_id, ts);
      db.prepare('UPDATE projects SET title = ?, schema_version = ?, revision = ?, revision_seq = ?, spec_json = ?, updated_at = ? WHERE project_id = ?')
        .run(spec.title || pRow.title, spec.schema_version || pRow.schema_version, newRev, nextSeq, specJson, ts, project_id);
      return {
        project_id,
        previous_revision: pRow.revision,
        revision: newRev,
        revision_seq: nextSeq,
        scene_ids: (spec.scenes || []).map((sc) => sc.scene_id),
        status: 'replaced',
      };
    });
  }

  function rollbackProject({ owner_id, project_id, target_revision, expected_revision }) {
    return withTx(() => {
      const pRow = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(project_id);
      if (!pRow || pRow.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
      if (pRow.render_active) throw new V5Error('PROJECT_BUSY', 'Project has an active render');
      if (expected_revision && pRow.revision !== expected_revision) {
        throw new V5Error('STALE_REVISION', 'Project revision mismatch');
      }
      const revRow = db.prepare('SELECT * FROM project_revisions WHERE project_id = ? AND revision = ?').get(project_id, target_revision);
      if (!revRow) throw new V5Error('PROJECT_NOT_FOUND', 'Target revision not found');
      const nextSeq = pRow.revision_seq + 1;
      const newRev = revId(nextSeq);
      const ts = nowIso();
      db.prepare('UPDATE projects SET revision = ?, revision_seq = ?, spec_json = ?, updated_at = ? WHERE project_id = ?')
        .run(newRev, nextSeq, revRow.spec_json, ts, project_id);
      db.prepare(`
        INSERT INTO project_revisions (project_id, revision, revision_seq, parent_revision, spec_json, reason, proposal_token, actor_owner_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(project_id, newRev, nextSeq, pRow.revision, revRow.spec_json, `rollback:${target_revision}`, owner_id, ts);
      return { project_id, previous_revision: pRow.revision, revision: newRev, rolled_back_to: target_revision, status: 'applied' };
    });
  }

  function formatJobRow(row) {
    if (!row) return null;
    return {
      job_id: row.job_id,
      owner_id: row.owner_id,
      project_id: row.project_id,
      base_revision: row.base_revision,
      proposal_token: row.proposal_token,
      scope: row.scope,
      scene_ids: JSON.parse(row.scene_ids_json),
      mode: row.mode,
      status: row.status,
      stage: row.stage,
      progress: row.progress,
      requested_renderer: row.requested_renderer,
      actual_renderer: row.actual_renderer,
      renderer_version: row.renderer_version,
      gpu_device: row.gpu_device,
      acceleration_backend: row.acceleration_backend,
      scene_mix: JSON.parse(row.scene_mix_json),
      duration_seconds: row.duration_seconds,
      warnings: JSON.parse(row.warnings_json || '[]'),
      artifacts: JSON.parse(row.artifacts_json || '[]'),
      error: row.error_json ? JSON.parse(row.error_json) : null,
      dispatch_attempts: row.dispatch_attempts,
      claim_nonce: row.claim_nonce,
      metrics: JSON.parse(row.metrics_json || '{}'),
      worker_heartbeat_at: row.worker_heartbeat_at || null,
      cancelled_at: row.cancelled_at || null,
      parent_job_id: row.parent_job_id || null,
      cost_estimate: row.cost_estimate_json ? JSON.parse(row.cost_estimate_json) : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      finished_at: row.finished_at,
    };
  }

  function reservePreviewJobAtomic({
    owner_id, project_id, request_id, request_fingerprint,
    proposal_token, scope, scene_ids, mode = 'preview',
    requested_renderer, scene_mix, snapshot,
  }) {
    return withTx(() => {
      const pRow = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(project_id);
      if (!pRow || pRow.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');

      // Check idempotency BEFORE stale/busy checks so exact replay works even after revision advances!
      const idem = db.prepare('SELECT * FROM preview_idempotency WHERE owner_id = ? AND project_id = ? AND request_id = ?')
        .get(owner_id, project_id, request_id);
      if (idem) {
        if (idem.request_fingerprint !== request_fingerprint) {
          throw new V5Error('REQUEST_CONFLICT', 'request_id already used with different parameters');
        }
        const existingJob = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(idem.job_id);
        return { duplicate: true, job: formatJobRow(existingJob) };
      }

      if (pRow.render_active) {
        throw new V5Error('PROJECT_BUSY', 'Project already has an active render job');
      }

      if (proposal_token) {
        const propRow = db.prepare('SELECT * FROM proposals WHERE proposal_token = ?').get(proposal_token);
        if (!propRow || propRow.owner_id !== owner_id || propRow.project_id !== project_id) {
          throw new V5Error('PROJECT_NOT_FOUND', 'Proposal not found');
        }
        if (Date.parse(propRow.expires_at) <= Date.now()) {
          throw new V5Error('PROPOSAL_EXPIRED', 'Proposal token has expired');
        }
        if (propRow.base_revision !== pRow.revision) {
          throw new V5Error('STALE_REVISION', 'Cannot start a new preview against a stale proposal');
        }
      }

      const jobId = opaqueId('job');
      const claimNonce = crypto.randomBytes(16).toString('hex');
      const ts = nowIso();
      db.prepare(`
        INSERT INTO render_jobs (
          job_id, owner_id, project_id, base_revision, proposal_token, scope, scene_ids_json,
          mode, status, stage, progress, requested_renderer, scene_mix_json, snapshot_json,
          dispatch_attempts, claim_nonce, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        jobId, owner_id, project_id, pRow.revision, proposal_token || null, scope,
        JSON.stringify(scene_ids), mode, requested_renderer, JSON.stringify(scene_mix),
        JSON.stringify(snapshot), claimNonce, ts, ts,
      );
      db.prepare(`
        INSERT INTO preview_idempotency (owner_id, project_id, request_id, request_fingerprint, job_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(owner_id, project_id, request_id, request_fingerprint, jobId, ts);
      db.prepare(`
        INSERT INTO outbox (outbox_id, job_id, status, payload_json, created_at)
        VALUES (?, ?, 'pending', ?, ?)
      `).run(opaqueId('obx'), jobId, JSON.stringify({ job_id: jobId, mode, scope }), ts);
      db.prepare('UPDATE projects SET render_active = 1, updated_at = ? WHERE project_id = ?').run(ts, project_id);

      const jobRow = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId);
      return { duplicate: false, job: formatJobRow(jobRow) };
    });
  }

  function getRenderJobReadOnly(jobId, ownerId) {
    // Strictly read-only SELECT: zero writes, zero state mutations, zero wake calls.
    const row = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId);
    if (!row || row.owner_id !== ownerId) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
    return formatJobRow(row);
  }

  function getJobInternal(jobId) {
    const row = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId);
    if (!row) return null;
    return { ...formatJobRow(row), snapshot: JSON.parse(row.snapshot_json) };
  }

  function claimJobForDispatch(jobId) {
    return withTx(() => {
      const row = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId);
      if (!row) return null;
      // Never blindly re-dispatch an ambiguous or already-dispatched job!
      if (row.status !== 'queued' || row.dispatch_attempts > 0) return null;
      const ts = nowIso();
      db.prepare("UPDATE render_jobs SET status = 'running', stage = 'rendering', progress = 0.05, dispatch_attempts = dispatch_attempts + 1, updated_at = ? WHERE job_id = ?")
        .run(ts, jobId);
      db.prepare("UPDATE outbox SET status = 'dispatched' WHERE job_id = ?").run(jobId);
      return { ...formatJobRow(db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId)), snapshot: JSON.parse(row.snapshot_json) };
    });
  }

  function updateJobProgress(jobId, { stage, progress, warnings }) {
    const sets = ['updated_at = ?'];
    const vals = [nowIso()];
    if (stage != null) { sets.push('stage = ?'); vals.push(stage); }
    if (progress != null) { sets.push('progress = ?'); vals.push(progress); }
    if (warnings != null) { sets.push('warnings_json = ?'); vals.push(JSON.stringify(warnings)); }
    vals.push(jobId);
    db.prepare(`UPDATE render_jobs SET ${sets.join(', ')} WHERE job_id = ? AND status = 'running'`).run(...vals);
  }

  function commitJobResultAtomic({ job_id, claim_nonce = null, status, actual_renderer, renderer_version = null, gpu_device = null, acceleration_backend = null, duration_seconds = null, warnings = [], artifacts = [], error = null, metrics = {} }) {
    return withTx(() => {
      const row = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(job_id);
      if (!row) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
      if (claim_nonce && row.claim_nonce && claim_nonce !== row.claim_nonce) {
        throw new V5Error('UNAUTHENTICATED', 'Worker claim nonce mismatch');
      }
      // Idempotent commit: if already terminal, return existing state untouched
      if (['ready', 'failed', 'timed_out', 'cancelled'].includes(row.status)) {
        return formatJobRow(row);
      }
      const ts = nowIso();
      const committedArtifacts = [];
      if (status === 'ready') {
        for (const art of artifacts) {
          const aid = art.artifact_id || opaqueId('art');
          db.prepare(`
            INSERT INTO artifacts (artifact_id, owner_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(aid, row.owner_id, job_id, row.project_id, art.kind, art.mime_type, art.file_path, art.bytes, art.sha256, ts);
          committedArtifacts.push({
            artifact_id: aid,
            kind: art.kind,
            mime_type: art.mime_type,
            bytes: art.bytes,
            sha256: art.sha256,
          });
        }
      }
      db.prepare(`
        UPDATE render_jobs
        SET status = ?, stage = ?, progress = ?, actual_renderer = ?, renderer_version = ?,
            gpu_device = ?, acceleration_backend = ?, duration_seconds = ?, warnings_json = ?,
            artifacts_json = ?, error_json = ?, metrics_json = ?, updated_at = ?, finished_at = ?
        WHERE job_id = ?
      `).run(
        status, status === 'ready' ? 'completed' : status, status === 'ready' ? 1 : row.progress,
        actual_renderer || null, renderer_version, gpu_device, acceleration_backend,
        duration_seconds, JSON.stringify(warnings), JSON.stringify(committedArtifacts),
        error ? JSON.stringify(error) : null, JSON.stringify(metrics), ts, ts, job_id,
      );
      db.prepare('UPDATE projects SET render_active = 0, updated_at = ? WHERE project_id = ?').run(ts, row.project_id);
      return formatJobRow(db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(job_id));
    });
  }

  function getArtifact(artifactId, ownerId, jobId = null) {
    const row = db.prepare('SELECT * FROM artifacts WHERE artifact_id = ?').get(artifactId);
    if (!row || row.owner_id !== ownerId || (jobId && row.job_id !== jobId)) {
      throw new V5Error('JOB_NOT_FOUND', 'Artifact not found');
    }
    return row;
  }

  function getCacheEntry(cacheKey) {
    return db.prepare('SELECT * FROM render_cache WHERE cache_key = ?').get(cacheKey) || null;
  }

  function touchCacheHit(cacheKey) {
    db.prepare('UPDATE render_cache SET hit_count = hit_count + 1, last_hit_at = ? WHERE cache_key = ?')
      .run(nowIso(), cacheKey);
  }

  function putCacheEntry({ cache_key, kind, file_path, sha256, bytes, metadata = {} }) {
    db.prepare(`
      INSERT OR REPLACE INTO render_cache (cache_key, kind, file_path, sha256, bytes, metadata_json, hit_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `).run(cache_key, kind, file_path, sha256, bytes, JSON.stringify(metadata), nowIso());
  }

  function listCacheEntriesOldest() {
    return db.prepare(`
      SELECT cache_key, kind, file_path, bytes, hit_count, created_at, last_hit_at
      FROM render_cache
      ORDER BY COALESCE(last_hit_at, created_at) ASC, created_at ASC
    `).all();
  }

  function deleteCacheEntry(cacheKey) {
    db.prepare('DELETE FROM render_cache WHERE cache_key = ?').run(cacheKey);
  }

  /** Startup crash recovery: mark interrupted in-flight jobs timed_out WITHOUT blindly re-dispatching. */
  function recoverOnStartup() {
    return withTx(() => {
      const stuck = db.prepare("SELECT job_id, project_id FROM render_jobs WHERE status IN ('running') OR (status = 'queued' AND dispatch_attempts > 0)").all();
      const ts = nowIso();
      for (const j of stuck) {
        db.prepare(`
          UPDATE render_jobs SET status = 'timed_out', stage = 'recovered_timeout',
            error_json = ?, updated_at = ?, finished_at = ?
          WHERE job_id = ?
        `).run(JSON.stringify({ code: 'TIMED_OUT', message: 'Job interrupted by server restart; not automatically retried' }), ts, ts, j.job_id);
        db.prepare('UPDATE projects SET render_active = 0, updated_at = ? WHERE project_id = ?').run(ts, j.project_id);
      }
      // Safe orphaned tmp_* cleanup inside dataDir only
      let cleaned_tmp = [];
      try {
        const cutoff = Date.now() - 3600_000;
        for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
          if (!ent.name.startsWith('tmp_')) continue;
          const full = path.join(dataDir, ent.name);
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            cleaned_tmp.push(ent.name);
          }
        }
      } catch {}
      return { recovered_timed_out: stuck.map((s) => s.job_id), cleaned_tmp };
    });
  }

  function countJobsForProject(projectId) {
    return db.prepare('SELECT COUNT(*) AS n FROM render_jobs WHERE project_id = ?').get(projectId).n;
  }

  function recordSegmentCheckpoint({ job_id, segment_index, start_frame, end_frame, status, sha256 = null, file_path = null, bytes = 0 }) {
    const ts = nowIso();
    db.prepare(`
      INSERT OR REPLACE INTO render_segments (job_id, segment_index, start_frame, end_frame, status, sha256, file_path, bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(job_id, Number(segment_index), Number(start_frame), Number(end_frame), status, sha256, file_path, Number(bytes || 0), ts);
  }

  function listJobSegments(jobId) {
    return db.prepare(`
      SELECT job_id, segment_index, start_frame, end_frame, status, sha256, bytes, updated_at
      FROM render_segments WHERE job_id = ? ORDER BY segment_index ASC
    `).all(jobId);
  }

  function updateJobHeartbeat(jobId, { stage = null, progress = null } = {}) {
    const ts = nowIso();
    const sets = ['worker_heartbeat_at = ?', 'updated_at = ?'];
    const vals = [ts, ts];
    if (stage != null) { sets.push('stage = ?'); vals.push(stage); }
    if (progress != null) { sets.push('progress = ?'); vals.push(progress); }
    vals.push(jobId);
    db.prepare(`UPDATE render_jobs SET ${sets.join(', ')} WHERE job_id = ? AND status IN ('queued', 'running')`).run(...vals);
  }

  function cancelJobAtomic(jobId, ownerId) {
    return withTx(() => {
      const row = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId);
      if (!row || row.owner_id !== ownerId) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
      if (['ready', 'failed', 'timed_out', 'cancelled'].includes(row.status)) {
        return { job: formatJobRow(row), already_terminal: true };
      }
      const ts = nowIso();
      db.prepare(`
        UPDATE render_jobs
        SET status = 'cancelled', stage = 'cancelled', cancelled_at = ?, finished_at = ?, updated_at = ?
        WHERE job_id = ?
      `).run(ts, ts, ts, jobId);
      db.prepare('UPDATE projects SET render_active = 0, updated_at = ? WHERE project_id = ?').run(ts, row.project_id);
      return { job: formatJobRow(db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId)), already_terminal: false };
    });
  }

  function createResumedJobAtomic({ owner_id, parent_job_id, request_id = null, cost_estimate = null }) {
    return withTx(() => {
      const parent = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(parent_job_id);
      if (!parent || parent.owner_id !== owner_id) throw new V5Error('JOB_NOT_FOUND', 'Parent render job not found');
      if (!['failed', 'timed_out', 'cancelled'].includes(parent.status)) {
        throw new V5Error('REQUEST_CONFLICT', `Cannot resume job in status '${parent.status}'; only failed, timed_out, or cancelled jobs can be resumed`);
      }
      const pRow = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(parent.project_id);
      if (!pRow || pRow.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Project not found');
      if (pRow.render_active) throw new V5Error('PROJECT_BUSY', 'Project already has an active render job');

      const completedSegs = db.prepare(`
        SELECT segment_index, start_frame, end_frame, sha256
        FROM render_segments WHERE job_id = ? AND status = 'completed' ORDER BY segment_index ASC
      `).all(parent_job_id);

      const snapshot = JSON.parse(parent.snapshot_json);
      snapshot.precompleted_segments = completedSegs;

      const jobId = opaqueId('job');
      const claimNonce = crypto.randomBytes(16).toString('hex');
      const ts = nowIso();
      db.prepare(`
        INSERT INTO render_jobs (
          job_id, owner_id, project_id, base_revision, proposal_token, scope, scene_ids_json,
          mode, status, stage, progress, requested_renderer, scene_mix_json, snapshot_json,
          dispatch_attempts, claim_nonce, parent_job_id, cost_estimate_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, ?, ?, 0, ?, ?, ?, ?, ?)
      `).run(
        jobId, owner_id, parent.project_id, parent.base_revision, parent.proposal_token || null,
        parent.scope, parent.scene_ids_json, parent.mode, parent.requested_renderer,
        parent.scene_mix_json, JSON.stringify(snapshot), claimNonce, parent_job_id,
        cost_estimate ? JSON.stringify(cost_estimate) : parent.cost_estimate_json,
        ts, ts,
      );
      if (request_id) {
        const fp = crypto.createHash('sha256').update(JSON.stringify({ resume_of: parent_job_id, segs: completedSegs })).digest('hex');
        db.prepare(`
          INSERT OR REPLACE INTO preview_idempotency (owner_id, project_id, request_id, request_fingerprint, job_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(owner_id, parent.project_id, request_id, fp, jobId, ts);
      }
      db.prepare(`
        INSERT INTO outbox (outbox_id, job_id, status, payload_json, created_at)
        VALUES (?, ?, 'pending', ?, ?)
      `).run(opaqueId('obx'), jobId, JSON.stringify({ job_id: jobId, parent_job_id, mode: parent.mode, scope: parent.scope }), ts);
      db.prepare('UPDATE projects SET render_active = 1, updated_at = ? WHERE project_id = ?').run(ts, parent.project_id);

      return {
        job: formatJobRow(db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId)),
        precompleted_segments: completedSegs,
      };
    });
  }

  function getWorkerStatsReadOnly() {
    const byStatusRows = db.prepare('SELECT status, COUNT(*) AS n FROM render_jobs GROUP BY status').all();
    const by_status = {};
    for (const r of byStatusRows) by_status[r.status] = r.n;
    const running = db.prepare(`
      SELECT job_id, stage, progress, worker_heartbeat_at, updated_at
      FROM render_jobs WHERE status = 'running' ORDER BY updated_at DESC
    `).all();
    const outboxPending = db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'").get().n;
    return {
      jobs_by_status: by_status,
      running_jobs: running,
      outbox_pending: outboxPending,
      total_jobs: Object.values(by_status).reduce((a, b) => a + b, 0),
    };
  }

  function getCacheStatsReadOnly() {
    const summary = db.prepare('SELECT COUNT(*) AS entry_count, COALESCE(SUM(bytes), 0) AS total_bytes, COALESCE(SUM(hit_count), 0) AS total_hits FROM render_cache').get();
    const byKind = db.prepare('SELECT kind, COUNT(*) AS entry_count, COALESCE(SUM(bytes), 0) AS total_bytes, COALESCE(SUM(hit_count), 0) AS total_hits FROM render_cache GROUP BY kind').all();
    return {
      entry_count: summary.entry_count,
      total_bytes: summary.total_bytes,
      total_hits: summary.total_hits,
      by_kind: byKind,
    };
  }

  function listJobArtifacts(jobId, ownerId) {
    const row = db.prepare('SELECT owner_id FROM render_jobs WHERE job_id = ?').get(jobId);
    if (!row || row.owner_id !== ownerId) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
    return db.prepare('SELECT artifact_id, kind, mime_type, file_path, bytes, sha256, created_at FROM artifacts WHERE job_id = ?').all(jobId);
  }

  function getJobArtifactById(jobId, artifactId, ownerId) {
    const row = db.prepare('SELECT owner_id FROM render_jobs WHERE job_id = ?').get(jobId);
    if (!row || row.owner_id !== ownerId) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
    const art = db.prepare('SELECT artifact_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256, created_at FROM artifacts WHERE job_id = ? AND artifact_id = ? AND owner_id = ?').get(jobId, artifactId, ownerId);
    if (!art) throw new V5Error('JOB_NOT_FOUND', 'Artifact not found');
    return art;
  }

  function listOwnerCompletedJobs(ownerId, limit = 25) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 25));
    return db.prepare(
      `SELECT j.job_id, j.project_id, j.status, j.actual_renderer, j.gpu_device, j.finished_at,
              p.title AS project_title,
              a.artifact_id AS mp4_artifact_id, a.bytes AS mp4_bytes, a.sha256 AS mp4_sha256
       FROM render_jobs j
       LEFT JOIN projects p ON p.project_id = j.project_id
       LEFT JOIN artifacts a ON a.job_id = j.job_id AND a.kind = 'mp4' AND a.owner_id = j.owner_id
       WHERE j.owner_id = ? AND j.status = 'ready' AND a.artifact_id IS NOT NULL
       ORDER BY j.finished_at DESC, j.rowid DESC
       LIMIT ?`
    ).all(ownerId, lim);
  }


  function saveStoryboard({ storyboard_id = null, owner_id, project_id = null, creative_direction_id, title, spec }) {
    const id = storyboard_id || opaqueId('sb');
    const ts = nowIso();
    const specJson = JSON.stringify({ ...spec, storyboard_id: id });
    const existing = db.prepare('SELECT owner_id FROM storyboards WHERE storyboard_id = ?').get(id);
    if (existing) {
      if (existing.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Storyboard not found');
      db.prepare('UPDATE storyboards SET project_id = ?, creative_direction_id = ?, title = ?, spec_json = ?, updated_at = ? WHERE storyboard_id = ?')
        .run(project_id, creative_direction_id, title, specJson, ts, id);
    } else {
      db.prepare('INSERT INTO storyboards (storyboard_id, owner_id, project_id, creative_direction_id, title, spec_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner_id, project_id, creative_direction_id, title, specJson, ts, ts);
    }
    return { storyboard_id: id, owner_id, project_id, creative_direction_id, title, spec: JSON.parse(specJson), updated_at: ts };
  }

  function getStoryboard(storyboardId, ownerId) {
    const row = db.prepare('SELECT * FROM storyboards WHERE storyboard_id = ?').get(storyboardId);
    if (!row || row.owner_id !== ownerId) throw new V5Error('PROJECT_NOT_FOUND', 'Storyboard not found');
    return {
      storyboard_id: row.storyboard_id,
      owner_id: row.owner_id,
      project_id: row.project_id,
      creative_direction_id: row.creative_direction_id,
      title: row.title,
      spec: JSON.parse(row.spec_json),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function listStoryboards(ownerId, { project_id = null, limit = 50 } = {}) {
    const rows = project_id
      ? db.prepare('SELECT storyboard_id, project_id, creative_direction_id, title, created_at, updated_at FROM storyboards WHERE owner_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT ?').all(ownerId, project_id, limit)
      : db.prepare('SELECT storyboard_id, project_id, creative_direction_id, title, created_at, updated_at FROM storyboards WHERE owner_id = ? ORDER BY updated_at DESC LIMIT ?').all(ownerId, limit);
    return rows;
  }


  function findAssetVersionBySha(ownerId, sha256) {
    const row = db.prepare(`
      SELECT a.asset_id, a.owner_id, a.name, a.kind, a.mime_type, a.tags_json,
             v.version_id, v.sha256, v.bytes, v.storage_path, v.preview_path, v.metadata_json, v.created_at
      FROM asset_versions v
      JOIN assets a ON a.asset_id = v.asset_id
      WHERE v.owner_id = ? AND v.sha256 = ?
      ORDER BY v.created_at DESC LIMIT 1
    `).get(ownerId, sha256);
    if (!row) return null;
    return { ...row, tags: JSON.parse(row.tags_json || '[]'), metadata: JSON.parse(row.metadata_json || '{}') };
  }

  function saveAssetVersion({ owner_id, asset_id = null, name, kind, mime_type, tags = [], sha256, bytes, storage_path, preview_path = null, metadata = {} }) {
    return withTx(() => {
      const ts = nowIso();
      const aid = asset_id || opaqueId('ast');
      const vid = opaqueId('av');
      const existing = db.prepare('SELECT owner_id FROM assets WHERE asset_id = ?').get(aid);
      if (existing && existing.owner_id !== owner_id) throw new V5Error('PROJECT_NOT_FOUND', 'Asset not found');
      if (existing) {
        db.prepare('UPDATE assets SET name = ?, kind = ?, mime_type = ?, current_version_id = ?, tags_json = ?, updated_at = ? WHERE asset_id = ?')
          .run(name, kind, mime_type, vid, JSON.stringify(tags), ts, aid);
      } else {
        db.prepare('INSERT INTO assets (asset_id, owner_id, name, kind, mime_type, current_version_id, tags_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(aid, owner_id, name, kind, mime_type, vid, JSON.stringify(tags), ts, ts);
      }
      db.prepare('INSERT INTO asset_versions (version_id, asset_id, owner_id, sha256, bytes, storage_path, preview_path, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(vid, aid, owner_id, sha256, bytes, storage_path, preview_path, JSON.stringify(metadata), ts);
      return { asset_id: aid, version_id: vid, owner_id, name, kind, mime_type, tags, sha256, bytes, storage_path, preview_path, metadata, created_at: ts };
    });
  }

  function getAsset(ownerId, assetId) {
    const row = db.prepare(`
      SELECT a.asset_id, a.owner_id, a.name, a.kind, a.mime_type, a.current_version_id, a.tags_json,
             v.version_id, v.sha256, v.bytes, v.storage_path, v.preview_path, v.metadata_json, v.created_at
      FROM assets a
      LEFT JOIN asset_versions v ON v.version_id = a.current_version_id
      WHERE a.asset_id = ? AND a.owner_id = ?
    `).get(assetId, ownerId);
    if (!row) return null;
    return { ...row, tags: JSON.parse(row.tags_json || '[]'), metadata: JSON.parse(row.metadata_json || '{}') };
  }

  function getAssetVersion(ownerId, versionId) {
    const row = db.prepare(`
      SELECT a.asset_id, a.owner_id, a.name, a.kind, a.mime_type, a.current_version_id, a.tags_json,
             v.version_id, v.sha256, v.bytes, v.storage_path, v.preview_path, v.metadata_json, v.created_at
      FROM asset_versions v
      JOIN assets a ON a.asset_id = v.asset_id
      WHERE v.version_id = ? AND v.owner_id = ?
    `).get(versionId, ownerId);
    if (!row) return null;
    return { ...row, tags: JSON.parse(row.tags_json || '[]'), metadata: JSON.parse(row.metadata_json || '{}') };
  }

  function findAssetByName(ownerId, name) {
    const row = db.prepare(`
      SELECT a.asset_id, a.owner_id, a.name, a.kind, a.mime_type, a.current_version_id, a.tags_json,
             v.sha256, v.bytes, v.storage_path, v.preview_path, v.metadata_json
      FROM assets a
      LEFT JOIN asset_versions v ON v.version_id = a.current_version_id
      WHERE a.owner_id = ? AND a.name = ?
      ORDER BY a.updated_at DESC LIMIT 1
    `).get(ownerId, name);
    if (!row) return null;
    return { ...row, tags: JSON.parse(row.tags_json || '[]'), metadata: JSON.parse(row.metadata_json || '{}') };
  }

  function listAssets(ownerId, { kind = null, query = null, tag = null, limit = 100 } = {}) {
    const rows = kind
      ? db.prepare(`
          SELECT a.asset_id, a.name, a.kind, a.mime_type, a.current_version_id, a.tags_json, a.updated_at,
                 v.sha256, v.bytes, v.preview_path, v.metadata_json
          FROM assets a LEFT JOIN asset_versions v ON v.version_id = a.current_version_id
          WHERE a.owner_id = ? AND a.kind = ? ORDER BY a.updated_at DESC LIMIT ?
        `).all(ownerId, kind, limit)
      : db.prepare(`
          SELECT a.asset_id, a.name, a.kind, a.mime_type, a.current_version_id, a.tags_json, a.updated_at,
                 v.sha256, v.bytes, v.preview_path, v.metadata_json
          FROM assets a LEFT JOIN asset_versions v ON v.version_id = a.current_version_id
          WHERE a.owner_id = ? ORDER BY a.updated_at DESC LIMIT ?
        `).all(ownerId, limit);
    return rows
      .map((r) => ({ ...r, tags: JSON.parse(r.tags_json || '[]'), metadata: JSON.parse(r.metadata_json || '{}'), has_preview: Boolean(r.preview_path) }))
      .filter((r) => (!query || r.name.toLowerCase().includes(String(query).toLowerCase())))
      .filter((r) => (!tag || r.tags.includes(String(tag))))
      .map(({ preview_path, tags_json, metadata_json, ...rest }) => rest);
  }

  function replaceProjectAssetDeps(ownerId, projectId, revision, entries) {
    return withTx(() => {
      const ts = nowIso();
      db.prepare('DELETE FROM project_asset_deps WHERE project_id = ? AND revision = ? AND owner_id = ?').run(projectId, revision, ownerId);
      const stmt = db.prepare('INSERT INTO project_asset_deps (project_id, revision, owner_id, asset_ref, asset_id, version_id, resolved, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const e of entries) {
        stmt.run(projectId, revision, ownerId, e.asset_ref, e.asset_id || null, e.version_id || null, e.resolved ? 1 : 0, ts);
      }
    });
  }

  function listProjectAssetDeps(ownerId, projectId, revision) {
    return db.prepare('SELECT asset_ref, asset_id, version_id, resolved, updated_at FROM project_asset_deps WHERE project_id = ? AND revision = ? AND owner_id = ?').all(projectId, revision, ownerId);
  }

  function saveReferenceAnalysis({ owner_id, asset_id = null, source_sha256, result }) {
    const id = opaqueId('refan');
    const ts = nowIso();
    db.prepare('INSERT INTO reference_analyses (analysis_id, owner_id, asset_id, source_sha256, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, owner_id, asset_id, source_sha256, JSON.stringify(result), ts);
    return { analysis_id: id, owner_id, asset_id, source_sha256, result, created_at: ts };
  }

  function getReferenceAnalysis(ownerId, analysisId) {
    const row = db.prepare('SELECT * FROM reference_analyses WHERE analysis_id = ? AND owner_id = ?').get(analysisId, ownerId);
    if (!row) return null;
    return { analysis_id: row.analysis_id, owner_id: row.owner_id, asset_id: row.asset_id, source_sha256: row.source_sha256, result: JSON.parse(row.result_json), created_at: row.created_at };
  }

  function getPolishPassCount(ownerId, projectId) {
    const row = db.prepare('SELECT pass_count FROM polish_passes WHERE project_id = ? AND owner_id = ?').get(projectId, ownerId);
    return row ? Number(row.pass_count) : 0;
  }

  function incrementPolishPassCount(ownerId, projectId) {
    const cur = getPolishPassCount(ownerId, projectId);
    const nxt = cur + 1;
    const ts = nowIso();
    db.prepare('INSERT INTO polish_passes (project_id, owner_id, pass_count, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, owner_id) DO UPDATE SET pass_count = ?, updated_at = ?')
      .run(projectId, ownerId, nxt, ts, nxt, ts);
    return nxt;
  }

  function registerInspectionArtifact({ owner_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256 }) {
    const aid = opaqueId('art');
    const ts = nowIso();
    db.prepare('INSERT INTO artifacts (artifact_id, owner_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(aid, owner_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256, ts);
    return { artifact_id: aid, kind, mime_type, bytes, sha256, created_at: ts };
  }

  function createApprovalRequest({ owner_id, project_id, base_revision, mode = 'preview', gpu = 'T4', scene_ids = [], action = 'project_render', proposal_token = null, target_revision = null, timeline_sha256 = null, cost_estimate = null, ttl_seconds = 600 }) {
    const reqId = opaqueId('areq');
    const ts = nowIso();
    const exp = new Date(Date.now() + Math.min(3600, Math.max(60, Number(ttl_seconds) || 600)) * 1000).toISOString();
    db.prepare(`
      INSERT INTO approval_requests (request_id, owner_id, project_id, base_revision, mode, gpu, scene_ids_json, cost_estimate_json, status, approved_jti, action, approved_token, proposal_token, target_revision, timeline_sha256, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(reqId, owner_id, project_id, base_revision, mode, gpu, JSON.stringify(scene_ids || []), cost_estimate ? JSON.stringify(cost_estimate) : null, action, proposal_token, target_revision, timeline_sha256, exp, ts, ts);
    return {
      approval_request_id: reqId,
      owner_id,
      project_id,
      base_revision,
      action,
      mode,
      gpu,
      scene_ids: scene_ids || [],
      proposal_token,
      target_revision,
      timeline_sha256,
      cost_estimate,
      status: 'pending',
      expires_at: exp,
      created_at: ts,
    };
  }

  function getApprovalRequest(requestId) {
    const row = db.prepare('SELECT * FROM approval_requests WHERE request_id = ?').get(requestId);
    if (!row) return null;
    return {
      approval_request_id: row.request_id,
      owner_id: row.owner_id,
      project_id: row.project_id,
      base_revision: row.base_revision,
      action: row.action || 'project_render',
      mode: row.mode,
      gpu: row.gpu,
      scene_ids: JSON.parse(row.scene_ids_json || '[]'),
      proposal_token: row.proposal_token || null,
      target_revision: row.target_revision || null,
      timeline_sha256: row.timeline_sha256 || null,
      cost_estimate: row.cost_estimate_json ? JSON.parse(row.cost_estimate_json) : null,
      status: row.status,
      approved_jti: row.approved_jti,
      approved_token: row.approved_token || null,
      expires_at: row.expires_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function markApprovalRequestApproved(requestId, jti, approvedToken = null) {
    const ts = nowIso();
    db.prepare('UPDATE approval_requests SET status = ?, approved_jti = ?, approved_token = ?, updated_at = ? WHERE request_id = ? AND status = ?')
      .run('approved', jti, approvedToken, ts, requestId, 'pending');
    return getApprovalRequest(requestId);
  }

  function createSyntheticReadyJob({ owner_id, project_id, base_revision = 'concat', scope = 'concat', mode = 'preview', actual_renderer = 'ffmpeg_concat_v5', duration_seconds = null, scene_mix = {}, warnings = [], artifacts = [], metrics = {}, snapshot = {} }) {
    const jobId = opaqueId('job');
    const ts = nowIso();
    return withTx(() => {
      db.prepare(`
        INSERT INTO render_jobs (
          job_id, owner_id, project_id, base_revision, proposal_token, scope, scene_ids_json,
          mode, status, stage, progress, requested_renderer, actual_renderer, renderer_version,
          gpu_device, acceleration_backend, scene_mix_json, duration_seconds, warnings_json,
          artifacts_json, error_json, snapshot_json, dispatch_attempts, claim_nonce, metrics_json,
          created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, NULL, ?, '[]', ?, 'ready', 'done', 1, ?, ?, 'v5-concat', 'cpu_ffmpeg', 'ffmpeg_concat', ?, ?, ?, '[]', NULL, ?, 1, NULL, ?, ?, ?, ?)
      `).run(
        jobId, owner_id, project_id, base_revision, scope, mode,
        actual_renderer, actual_renderer, JSON.stringify(scene_mix || {}), duration_seconds,
        JSON.stringify(warnings || []), JSON.stringify(snapshot || {}), JSON.stringify(metrics || {}),
        ts, ts, ts,
      );
      const artMeta = [];
      for (const a of artifacts || []) {
        const aid = opaqueId('art');
        db.prepare('INSERT INTO artifacts (artifact_id, owner_id, job_id, project_id, kind, mime_type, file_path, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(aid, owner_id, jobId, project_id, a.kind, a.mime_type, a.file_path, a.bytes, a.sha256, ts);
        artMeta.push({ artifact_id: aid, kind: a.kind, mime_type: a.mime_type, bytes: a.bytes, sha256: a.sha256 });
      }
      db.prepare('UPDATE render_jobs SET artifacts_json = ? WHERE job_id = ?').run(JSON.stringify(artMeta), jobId);
      return formatJobRow(db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(jobId));
    });
  }

  function getConsumedApproval(jti) {
    if (!jti) return null;
    return db.prepare('SELECT * FROM consumed_approvals WHERE jti = ?').get(jti) || null;
  }

  function findIdempotentRenderJob(ownerId, projectId, requestId) {
    if (!requestId) return null;
    const idem = db.prepare('SELECT * FROM preview_idempotency WHERE owner_id = ? AND project_id = ? AND request_id = ?')
      .get(ownerId, projectId, String(requestId));
    if (!idem) return null;
    const jobRow = db.prepare('SELECT * FROM render_jobs WHERE job_id = ?').get(idem.job_id);
    return { request_fingerprint: idem.request_fingerprint, job: jobRow ? formatJobRow(jobRow) : null };
  }

  function consumeApprovalJti({ jti, action, owner_id, project_id, base_revision, fingerprint, request_id = null, job_id = null }) {
    if (!jti) throw new V5Error('APPROVAL_REQUIRED', 'Approval token missing jti claim');
    const existing = getConsumedApproval(jti);
    if (existing) {
      if (request_id && existing.request_id === String(request_id) && existing.owner_id === owner_id && existing.project_id === project_id) {
        return { replayed_same_request: true, record: existing };
      }
      throw new V5Error('APPROVAL_REQUIRED', 'Approval token has already been used (single-use jti replay rejected)');
    }
    const ts = nowIso();
    db.prepare(`
      INSERT INTO consumed_approvals (jti, action, owner_id, project_id, base_revision, fingerprint, request_id, job_id, consumed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jti, action, owner_id, project_id, base_revision, fingerprint, request_id ? String(request_id) : null, job_id, ts);
    return { replayed_same_request: false };
  }

  function close() {
    db.close();
  }

  return {
    dbPath,
    createProject,
    getProject,
    listRevisions,
    getRevisionSpec,
    setProjectRenderActive,
    saveProposal,
    getProposal,
    expireProposalForTest,
    applyProposalAtomic,
    replaceProjectTimelineAtomic,
    rollbackProject,
    reservePreviewJobAtomic,
    getRenderJobReadOnly,
    getJobInternal,
    claimJobForDispatch,
    updateJobProgress,
    commitJobResultAtomic,
    getArtifact,
    getCacheEntry,
    touchCacheHit,
    putCacheEntry,
    listCacheEntriesOldest,
    deleteCacheEntry,
    recoverOnStartup,
    recordSegmentCheckpoint,
    listJobSegments,
    updateJobHeartbeat,
    cancelJobAtomic,
    createResumedJobAtomic,
    getWorkerStatsReadOnly,
    getCacheStatsReadOnly,
    listJobArtifacts,
    getJobArtifactById,
    listOwnerCompletedJobs,
    countJobsForProject,
    saveStoryboard,
    getStoryboard,
    listStoryboards,
    findAssetVersionBySha,
    saveAssetVersion,
    getAsset,
    getAssetVersion,
    findAssetByName,
    listAssets,
    replaceProjectAssetDeps,
    listProjectAssetDeps,
    saveReferenceAnalysis,
    getReferenceAnalysis,
    getPolishPassCount,
    incrementPolishPassCount,
    registerInspectionArtifact,
    createApprovalRequest,
    getApprovalRequest,
    markApprovalRequestApproved,
    getConsumedApproval,
    findIdempotentRenderJob,
    consumeApprovalJti,
    createSyntheticReadyJob,
    close,
  };
}
