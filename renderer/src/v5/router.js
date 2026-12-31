// Video Studio V5 REST router (8 authoritative n8n adapter routes + supporting V5 endpoints) and MCP tool registration.
import fs from 'node:fs';
import path from 'node:path';
import { checkColabAvailability, estimateRenderCost } from './colab_bridge.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  jobVideoUri,
  jobArtifactUri,
  getServerMaxResourceBytes,
  resolveClientProfile,
  assembleMultimodalResponse,
  computeSceneTransitionFrames,
} from './mcp_multimodal.js';
import { V5Error, sendV5Error } from './errors.js';
import { SCHEMA_VERSION, getTimelineSchemaPayload, ANIMATABLE_KEYFRAME_PROPERTIES, COORDINATE_AND_TIMING_RULES, AUDIO_SFX_PRESETS, AUDIO_MUSIC_BEDS, REUSABLE_COMPONENT_EXAMPLES } from './schema.js';
import { classifySceneMix, validateTimelineSpec } from './validator.js';
import { applyScenePatch, canonicalProposalFingerprint, computeEditImpact } from './patch_impact.js';
import { spawnSync } from 'node:child_process';
import { StoryboardV5, validateStoryboard, compileStoryboardToTimeline, MOTION_LANGUAGES, CAMERA_MOVES } from './creative_director.js';
import { createAssetService } from './assets_v5.js';
import { buildQualityReport } from './feedback.js';
import { LAYER_TYPES, EASING_TYPES, RENDERER_TYPES, TRANSITION_TYPES, BLEND_MODES } from './schema.js';
import { timelineUsesAudioReactive } from './cache.js';
import {
  LIMITS_TABLE,
  getStartHereGuide,
  getRecipesPayload,
  renderStartDocMarkdown,
  renderV5RulesMarkdown,
  renderRecipesMarkdown,
  buildV5VideoPromptText,
} from './ai_guide.js';

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(obj, null, 2));
}

function readRawBody(req, max = 4e6) {
  return new Promise((ok, bad) => {
    let n = 0;
    const chunks = [];
    req.on('data', (d) => {
      n += d.length;
      if (n > max) {
        bad(new V5Error('INVALID_INPUT', 'Request body too large'));
        req.destroy();
      } else {
        chunks.push(d);
      }
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (e) => bad(e));
  });
}

function parseJsonBody(raw) {
  if (!raw.trim()) return {};
  try {
    const val = JSON.parse(raw);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new V5Error('INVALID_INPUT', 'JSON body must be an object');
    }
    return val;
  } catch (e) {
    if (e instanceof V5Error) throw e;
    throw new V5Error('INVALID_INPUT', 'Invalid JSON body');
  }
}

export function createV5Service({ store, auth, worker, publicBaseUrl = '', libraryDir = '/data/spikes/studio/library', cacheDir = null, capabilities = {}, autoDispatch = true } = {}) {
  const dataDir = path.dirname(store.dbPath || '/tmp');
  const assetService = createAssetService({ store, dataDir, libraryDir });
  const PY_GL_BIN = '/data/spikes/studio/.venv-gl/bin/python';
  const INSPECT_PY = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/inspect_media.py');
  const effectiveCaps = {
    scene_preview_isolated: true,
    scene_preview_in_context: true,
    strict_renderer: true,
    frame_based_timeline: true,
    json_patch_proposals: true,
    shared_object_continuity: true,
    plate_3d_caching: true,
    feedback_loop_max_passes: 2,
    default_render_backend: worker?.getStats?.().backend || 'colab',
    colab_gpu_rendering: checkColabAvailability({ allowRealGpu: Boolean(worker?.getStats?.().allowRealGpu) }).available,
    blender_rendering: Boolean(worker?.getStats?.().allowBlender),
    approval_authority_separated: Boolean(auth?.hasApprovalIssuer?.()),
    segmented_rendering: true,
    moderngl_glsl_compositor: true,
    audio_mixing_ffmpeg: true,
    ui_primitives_implemented: 16,
    motion_paths: true,
    parenting_and_constraints: true,
    cross_scene_transitions: true,
    ...capabilities,
  };

  const renderJobPublicView = (job) => ({
    job_id: job.job_id,
    project_id: job.project_id,
    base_revision: job.base_revision,
    scope: job.scope,
    mode: job.mode,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    requested_renderer: job.requested_renderer,
    actual_renderer: job.actual_renderer,
    scene_mix: job.scene_mix,
    duration_seconds: job.duration_seconds,
    warnings: job.warnings || [],
    artifacts: job.artifacts || [],
    ...(job.error ? { error: _attachErrorHint(job.error) } : {}),
  });

  function _attachErrorHint(err) {
    if (!err || typeof err !== 'object') return err;
    if (err.hint) return err;
    const code = String(err.code || '').toUpperCase();
    const msg = String(err.message || '');
    let hint = 'Inspect error.message / details (and render_log artifact, if present) and validate_timeline() before retrying manually.';
    if (/Portable TTS|TTS_SYNTH_FAILED|edge_tts|close code 1006|turn\.start/i.test(msg)) hint = 'External Edge TTS failed transiently (network/voice service). Try again later, switch voice_id (e.g. en-US-GuyNeural), or supply a pre-recorded audio asset_src. No GPU credits were consumed.';
    else if (code === 'ASSET_NOT_FOUND' || /ASSET_NOT_FOUND/i.test(msg)) hint = 'Upload the missing file via POST /api/assets?name=<file> or check get_asset_catalog({ include_library: true }).';
    else if (code === 'APPROVAL_REQUIRED') hint = 'Call request_approval({ project_id, action }) to generate a private one-click approval link, or use the owner MCP identity.';
    else if (code === 'RENDERER_UNAVAILABLE' || /Colab/i.test(msg)) hint = 'Check get_gpu_status(). Colab T4 GPU is required (CPU fallback is disabled). No automatic retries are performed.';
    else if (code === 'TIMED_OUT' || /timeout/i.test(msg)) hint = 'Split long videos into shorter chapters and join with concat_renders_v5, or call resume_render to continue completed segments.';
    else if (/WebSocket|no close frame/i.test(msg)) hint = 'Transient Colab connection drop. Check get_render_result and use resume_render if segments completed.';
    else if (/3d|egl|moderngl|shader/i.test(msg)) hint = 'Verify 3D scene fields with get_timeline_schema({ section: "layer:object_3d" }) and get_recipes({ recipe: "scene_3d_cross_section" }).';
    else if (/INVALID_SPEC|INVALID_TIMELINE/i.test(code)) hint = 'Call validate_timeline({ timeline }) and fix every issue/fix_hint reported.';
    return { ...err, hint };
  }

  function startHere() {
    return getStartHereGuide();
  }

  function getRecipes(body = {}) {
    return getRecipesPayload({ recipe: body?.recipe || null, example: body?.example || null });
  }

  function getTimelineSchema(opts = {}) {
    return getTimelineSchemaPayload(effectiveCaps, { section: opts?.section || null });
  }

  function resolveTimelineFromAsset(principal, timelineAsset) {
    const rawRef = String(timelineAsset || '').trim();
    if (!rawRef) throw new V5Error('INVALID_INPUT', 'timeline_asset must be a non-empty filename or asset ID');
    if (rawRef.includes('..') || rawRef.startsWith('/') || rawRef.startsWith('\\') || /[;&|`$<>]/.test(rawRef)) {
      throw new V5Error('INVALID_INPUT', 'timeline_asset must be a safe library filename or owner asset ID');
    }
    const hit = assetService.resolveAssetFile(principal.owner_id, rawRef, { autoRegister: false });
    if (!hit || !hit.storage_path || !fs.existsSync(hit.storage_path)) {
      throw new V5Error('ASSET_NOT_FOUND', `timeline_asset '${rawRef}' not found in owner catalog or library`);
    }
    const st = fs.statSync(hit.storage_path);
    if (st.size > 15 * 1024 * 1024) {
      throw new V5Error('BUDGET_EXCEEDED', `timeline_asset '${rawRef}' exceeds 15 MB limit (${st.size} bytes)`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(hit.storage_path, 'utf8'));
    } catch (e) {
      throw new V5Error('INVALID_SPEC', `timeline_asset '${rawRef}' is not valid JSON: ${e.message}`);
    }
    const unwrapped = (parsed && typeof parsed === 'object' && parsed.timeline && typeof parsed.timeline === 'object')
      ? parsed.timeline
      : ((parsed && typeof parsed === 'object' && parsed.spec && typeof parsed.spec === 'object') ? parsed.spec : parsed);
    return { timeline: unwrapped, source_ref: rawRef, source_bytes: st.size, source_schema_version: parsed?.schema_version || null };
  }

  function validateTimeline(body, principal = null) {
    let payload = body;
    if (body?.timeline_asset && principal) {
      const loaded = resolveTimelineFromAsset(principal, body.timeline_asset);
      payload = { schema_version: body.schema_version || loaded.source_schema_version || SCHEMA_VERSION, timeline: loaded.timeline };
    }
    const res = validateTimelineSpec(payload, {
      libraryDir,
      assetService,
      ownerId: principal?.owner_id || null,
      requireExistingAssets: false,
      strictCapabilities: effectiveCaps,
    });
    return {
      valid: res.valid,
      issues: res.issues,
      warnings: res.warnings || [],
      warning_count: (res.warnings || []).length,
      layout_audit: res.layout_audit || null,
      total_frames: res.total_frames,
      requested_renderer: res.requested_renderer,
      scene_mix: res.scene_mix,
    };
  }

  function createProject(principal, body) {
    let tlInput = body.spec || body.timeline || body;
    let schemaVer = body.schema_version || SCHEMA_VERSION;
    let loadedAssetMeta = null;
    if (body.timeline_asset) {
      const loaded = resolveTimelineFromAsset(principal, body.timeline_asset);
      tlInput = loaded.timeline;
      schemaVer = body.schema_version || loaded.source_schema_version || SCHEMA_VERSION;
      loadedAssetMeta = { timeline_asset: loaded.source_ref, bytes: loaded.source_bytes };
    }
    const val = validateTimelineSpec({ schema_version: schemaVer, timeline: tlInput }, {
      libraryDir,
      assetService,
      ownerId: principal.owner_id,
      requireExistingAssets: false,
      strictCapabilities: effectiveCaps,
    });
    if (!val.valid) {
      throw new V5Error('INVALID_SPEC', 'Timeline specification failed validation', { details: { issues: val.issues } });
    }
    const p = store.createProject({ owner_id: principal.owner_id, spec: val.normalized });
    const deps = assetService.trackProjectDependencies(principal.owner_id, p.project_id, p.revision, val.normalized);
    const assetCheck = { total_refs: deps.total_refs, resolved_count: deps.resolved?.length || 0, missing: deps.missing || [], ok: !deps.has_missing };
    return {
      project_id: p.project_id,
      revision: p.revision,
      schema_version: p.schema_version,
      scene_ids: p.spec.scenes.map((s) => s.scene_id),
      total_scenes: p.spec.scenes.length,
      total_frames: val.total_frames,
      warnings: val.warnings || [],
      warning_count: (val.warnings || []).length,
      asset_check: assetCheck,
      ...(loadedAssetMeta ? { loaded_from_asset: loadedAssetMeta } : {}),
      render_active: p.render_active,
      ...(body.verbose === true ? { spec: p.spec, asset_dependencies: deps } : {}),
    };
  }

  function appendScenes(principal, projectId, body) {
    const { expected_revision, scenes } = body || {};
    if (!expected_revision || !Array.isArray(scenes) || !scenes.length) {
      throw new V5Error('INVALID_INPUT', 'expected_revision and non-empty scenes array are required');
    }
    if (scenes.length > 60) {
      throw new V5Error('INVALID_INPUT', 'append_scenes_v5 accepts at most 60 scenes per call');
    }
    const project = store.getProject(projectId, principal.owner_id);
    if (project.revision !== expected_revision) {
      throw new V5Error('REVISION_MISMATCH', `Expected revision '${expected_revision}' but current revision is '${project.revision}'`, {
        details: { expected_revision, current_revision: project.revision },
      });
    }
    const existingIds = new Set((project.spec.scenes || []).map((s) => s.scene_id));
    const addedIds = [];
    for (const sc of scenes) {
      if (!sc || typeof sc !== 'object' || !sc.scene_id) {
        throw new V5Error('INVALID_INPUT', 'Each scene in scenes[] must be an object with a scene_id');
      }
      if (existingIds.has(sc.scene_id)) {
        throw new V5Error('REQUEST_CONFLICT', `Duplicate scene_id '${sc.scene_id}' already exists in project`);
      }
      existingIds.add(sc.scene_id);
      addedIds.push(sc.scene_id);
    }
    const nextTimeline = {
      ...project.spec,
      scenes: [...(project.spec.scenes || []), ...scenes],
    };
    const val = validateTimelineSpec({ schema_version: project.schema_version || SCHEMA_VERSION, timeline: nextTimeline }, {
      libraryDir,
      assetService,
      ownerId: principal.owner_id,
      requireExistingAssets: false,
      strictCapabilities: effectiveCaps,
    });
    if (!val.valid) {
      throw new V5Error('INVALID_TIMELINE', 'Appending scenes failed timeline validation', { details: { issues: val.issues } });
    }
    const updated = store.replaceProjectTimelineAtomic({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      expected_revision,
      spec: val.normalized,
    });
    const deps = assetService.trackProjectDependencies(principal.owner_id, project.project_id, updated.revision, val.normalized);
    const assetCheck = { total_refs: deps.total_refs, resolved_count: deps.resolved?.length || 0, missing: deps.missing || [], ok: !deps.has_missing };
    return {
      project_id: project.project_id,
      revision: updated.revision,
      previous_revision: project.revision,
      added_scene_ids: addedIds,
      scene_ids: val.normalized.scenes.map((s) => s.scene_id),
      total_scenes: val.normalized.scenes.length,
      total_frames: val.total_frames,
      warnings: val.warnings || [],
      warning_count: (val.warnings || []).length,
      asset_check: assetCheck,
      ...(body.verbose === true ? { spec: val.normalized, asset_dependencies: deps } : {}),
    };
  }

  function replaceScene(principal, projectId, sceneId, body) {
    const { scene, expected_revision = null } = body || {};
    if (!scene || typeof scene !== 'object') {
      throw new V5Error('INVALID_INPUT', 'scene object is required');
    }
    const project = store.getProject(projectId, principal.owner_id);
    const expRev = expected_revision || project.revision;
    if (project.revision !== expRev) {
      throw new V5Error('REVISION_MISMATCH', `Expected revision '${expRev}' but current revision is '${project.revision}'`, {
        details: { expected_revision: expRev, current_revision: project.revision },
      });
    }
    const scenes = [...(project.spec.scenes || [])];
    const idx = scenes.findIndex((s) => s.scene_id === sceneId);
    if (idx < 0) {
      throw new V5Error('PROJECT_NOT_FOUND', `Scene '${sceneId}' not found in project '${projectId}'`);
    }
    const nextScene = { ...scene, scene_id: scene.scene_id || sceneId };
    if (nextScene.scene_id !== sceneId) {
      throw new V5Error('INVALID_INPUT', `scene.scene_id ('${nextScene.scene_id}') must match path scene_id ('${sceneId}')`);
    }
    scenes[idx] = nextScene;
    const nextTimeline = { ...project.spec, scenes };
    const val = validateTimelineSpec({ schema_version: project.schema_version || SCHEMA_VERSION, timeline: nextTimeline }, {
      libraryDir,
      assetService,
      ownerId: principal.owner_id,
      requireExistingAssets: false,
      strictCapabilities: effectiveCaps,
    });
    if (!val.valid) {
      throw new V5Error('INVALID_TIMELINE', 'Replacement scene failed timeline validation', { details: { issues: val.issues } });
    }
    const updated = store.replaceProjectTimelineAtomic({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      expected_revision: expRev,
      spec: val.normalized,
    });
    const deps = assetService.trackProjectDependencies(principal.owner_id, project.project_id, updated.revision, val.normalized);
    const assetCheck = { total_refs: deps.total_refs, resolved_count: deps.resolved?.length || 0, missing: deps.missing || [], ok: !deps.has_missing };
    return {
      project_id: project.project_id,
      revision: updated.revision,
      previous_revision: project.revision,
      scene_id: sceneId,
      scene_ids: val.normalized.scenes.map((s) => s.scene_id),
      total_scenes: val.normalized.scenes.length,
      total_frames: val.total_frames,
      warnings: val.warnings || [],
      warning_count: (val.warnings || []).length,
      asset_check: assetCheck,
      ...(body.verbose === true ? { spec: val.normalized, asset_dependencies: deps } : {}),
    };
  }

  function getProject(principal, projectId) {
    const p = store.getProject(projectId, principal.owner_id);
    return {
      project_id: p.project_id,
      revision: p.revision,
      schema_version: p.schema_version,
      spec: p.spec,
      scene_ids: p.spec.scenes.map((s) => s.scene_id),
      render_active: p.render_active,
    };
  }

  function proposeSceneEdit(principal, projectId, body) {
    // Never trust owner_id or approval booleans in body!
    const { scene_id, expected_revision, patch } = body || {};
    if (!scene_id || !expected_revision || !Array.isArray(patch)) {
      throw new V5Error('INVALID_INPUT', 'scene_id, expected_revision, and patch array are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    if (p.render_active) throw new V5Error('PROJECT_BUSY', 'Project currently has an active render');
    if (p.revision !== expected_revision) {
      throw new V5Error('STALE_REVISION', 'expected_revision does not match current project revision', {
        details: { expected_revision, current_revision: p.revision },
      });
    }
    const idx = p.spec.scenes.findIndex((s) => s.scene_id === scene_id);
    if (idx < 0) {
      throw new V5Error('INVALID_SPEC', `Scene '${scene_id}' not found in project`, { field: 'scene_id' });
    }

    const { nextScene, diff } = applyScenePatch(p.spec.scenes[idx], patch);
    const candidateSpec = structuredClone(p.spec);
    candidateSpec.scenes[idx] = nextScene;

    const val = validateTimelineSpec({ schema_version: SCHEMA_VERSION, timeline: candidateSpec }, {
      libraryDir,
      requireExistingAssets: false,
      strictCapabilities: effectiveCaps,
    });
    if (!val.valid) {
      throw new V5Error('INVALID_SPEC', 'Proposed edit produces an invalid timeline', { details: { issues: val.issues } });
    }

    const impact = computeEditImpact(p.spec, val.normalized, scene_id, diff);
    const fingerprint = canonicalProposalFingerprint({
      owner_id: principal.owner_id,
      project_id: p.project_id,
      base_revision: p.revision,
      scene_id,
      patch,
      diff,
    });
    const saved = store.saveProposal({
      owner_id: principal.owner_id,
      project_id: p.project_id,
      scene_id,
      base_revision: p.revision,
      patch,
      diff,
      impact,
      candidate_spec: val.normalized,
      fingerprint,
    });

    return {
      proposal_token: saved.proposal_token,
      base_revision: p.revision,
      scene_id,
      diff,
      impact: {
        isolated_safe: impact.isolated_safe,
        reasons: impact.reasons,
        affected_scene_ids: impact.affected_scene_ids,
        full_timeline: impact.full_timeline,
        invalidates_3d_plate: impact.invalidates_3d_plate,
        invalidates_2d_composite: impact.invalidates_2d_composite,
        invalidates_audio: impact.invalidates_audio,
        dirty_frame_ranges: impact.dirty_frame_ranges,
      },
      expires_at: saved.expires_at,
    };
  }

  function renderScenePreview(principal, projectId, body, { idempotencyKey = null, fullPreviewToken = null, dispatchOpts = null } = {}) {
    const { proposal_token, scope = 'isolated', request_id, allow_full_timeline = false } = body || {};
    if (!proposal_token || !request_id) {
      throw new V5Error('INVALID_INPUT', 'proposal_token and request_id are required');
    }
    if (!idempotencyKey || String(idempotencyKey) !== String(request_id)) {
      throw new V5Error('INVALID_INPUT', 'Idempotency-Key header is required and must match request_id', { field: 'Idempotency-Key' });
    }
    if (scope !== 'isolated' && scope !== 'in_context') {
      throw new V5Error('INVALID_INPUT', "scope must be 'isolated' or 'in_context'", { field: 'scope' });
    }
    if (scope === 'in_context' && !effectiveCaps.scene_preview_in_context) {
      throw new V5Error('CONTEXT_UNSUPPORTED', 'in_context scene preview is not supported by this deployment');
    }
    if (scope === 'isolated' && !effectiveCaps.scene_preview_isolated) {
      throw new V5Error('CONTEXT_UNSUPPORTED', 'isolated scene preview is not supported by this deployment');
    }

    const project = store.getProject(projectId, principal.owner_id);
    const prop = store.getProposal(proposal_token, principal.owner_id, project.project_id);

    // Check fingerprint/idempotency BEFORE throwing context errors? We compute fingerprint first:
    const request_fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      proposal_token,
      proposal_fingerprint: prop.fingerprint,
      scope,
      allow_full_timeline: Boolean(allow_full_timeline),
    })).digest('hex');

    // Enforce context & full-timeline requirements before creating a new job
    if (scope === 'isolated' && prop.impact.isolated_safe === false) {
      throw new V5Error('CONTEXT_REQUIRED', 'Edit impacts neighboring scenes or transitions; use scope="in_context"', {
        details: { reasons: prop.impact.reasons, affected_scene_ids: prop.impact.affected_scene_ids },
      });
    }
    if (prop.impact.full_timeline) {
      if (!allow_full_timeline) {
        throw new V5Error('FULL_PREVIEW_REQUIRED', 'Edit affects the full timeline; set allow_full_timeline=true with authorization', {
          details: { affected_scene_ids: prop.impact.affected_scene_ids },
        });
      }
      if (!auth.hasFullPreviewAuth(principal, fullPreviewToken, {
        owner_id: principal.owner_id,
        project_id: project.project_id,
        proposal_fingerprint: prop.fingerprint,
      })) {
        throw new V5Error('APPROVAL_REQUIRED', 'Trusted authorization required for full-timeline preview');
      }
    }

    const scene_ids = scope === 'isolated' ? [prop.scene_id] : prop.impact.affected_scene_ids;
    const subset = { ...prop.candidate_spec, scenes: prop.candidate_spec.scenes.filter((s) => scene_ids.includes(s.scene_id)) };
    const mix = classifySceneMix(subset);

    // Strict renderer check: reject upfront if deployment prohibits this renderer or Colab GPU is unavailable
    const wStats = worker?.getStats?.() || {};
    if (wStats.backend === 'colab') {
      const colabStatus = checkColabAvailability({ allowRealGpu: Boolean(wStats.allowRealGpu) });
      if (!colabStatus.available) {
        throw new V5Error('RENDERER_UNAVAILABLE', 'Colab GPU renderer unavailable or disabled (STUDIO_ALLOW_REAL_GPU=0); local CPU fallback is strictly prohibited', {
          details: { colab: colabStatus, no_cpu_fallback: true, requested_renderer: mix.requested_renderer },
        });
      }
    }
    if (mix.requires_blender && (wStats.backend === 'colab' || !effectiveCaps.blender_rendering)) {
      throw new V5Error('RENDERER_UNAVAILABLE', 'Blender 3D renderer is unavailable; CPU 2D fallback prohibited');
    }
    if (mix.requires_3d && !mix.requires_blender && ['local_2d', 'hybrid_local'].includes(wStats.backend)) {
      throw new V5Error('RENDERER_UNAVAILABLE', 'True-3D Colab GPU renderer unavailable; silent 2D fallback prohibited');
    }

    const reserved = store.reservePreviewJobAtomic({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      request_id: String(request_id),
      request_fingerprint,
      proposal_token,
      scope,
      scene_ids,
      mode: 'preview',
      requested_renderer: mix.requested_renderer,
      scene_mix: mix.scene_mix,
      snapshot: {
        timeline: prop.candidate_spec,
        base_revision: prop.base_revision,
        proposal_fingerprint: prop.fingerprint,
        scope,
        scene_ids,
        reduced_fidelity: true,
        renderer_version: 'moderngl-5.13.0',
      },
    });

    if (!reserved.duplicate && autoDispatch && worker) {
      setImmediate(() => {
        worker.processJob(reserved.job.job_id, dispatchOpts || {}).catch(() => {});
      });
    }

    return {
      job_id: reserved.job.job_id,
      project_id: reserved.job.project_id,
      base_revision: reserved.job.base_revision,
      scope: reserved.job.scope,
      scene_ids: reserved.job.scene_ids,
      mode: reserved.job.mode,
      status: reserved.job.status,
    };
  }

  function _resolveTokenFromRequest(principal, approvalRequestId) {
    if (!approvalRequestId) return null;
    const reqRow = store.getApprovalRequest(approvalRequestId);
    if (!reqRow || reqRow.owner_id !== principal.owner_id) {
      throw new V5Error('APPROVAL_REQUIRED', 'Approval request not found for owner');
    }
    if (reqRow.status !== 'approved' || !reqRow.approved_token) {
      throw new V5Error('APPROVAL_REQUIRED', `Approval request '${approvalRequestId}' is '${reqRow.status}' (not yet approved)`);
    }
    return reqRow.approved_token;
  }

  function applySceneEdit(principal, projectId, body, { approvalToken = null } = {}) {
    // Strictly ignore any body.approved / body.owner_id claims!
    const { proposal_token, expected_revision, approval_request_id = null } = body || {};
    if (!proposal_token || !expected_revision) {
      throw new V5Error('INVALID_INPUT', 'proposal_token and expected_revision are required');
    }
    const project = store.getProject(projectId, principal.owner_id);
    const prop = store.getProposal(proposal_token, principal.owner_id, project.project_id);
    if (Date.parse(prop.expires_at) <= Date.now()) {
      throw new V5Error('PROPOSAL_EXPIRED', 'Proposal token has expired');
    }
    const tok = approvalToken || _resolveTokenFromRequest(principal, approval_request_id);
    const ownerApplyAuthorized = Boolean(principal.scopes?.includes('studio:owner_direct_apply'));
    if (tok) {
      auth.verifyApprovalToken(tok, {
        owner_id: principal.owner_id,
        project_id: project.project_id,
        base_revision: prop.base_revision,
        proposal_fingerprint: prop.fingerprint,
      });
    } else if (!ownerApplyAuthorized) {
      throw new V5Error('APPROVAL_REQUIRED', 'Owner approval required to apply scene edit (pass server-signed approval_token, approved approval_request_id, or use owner key with studio:owner_direct_apply scope)');
    }
    return store.applyProposalAtomic({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      proposal_token,
      expected_revision,
    });
  }

  function rollbackProject(principal, projectId, body, { approvalToken = null } = {}) {
    const { target_revision, expected_revision, approval_request_id = null } = body || {};
    if (!target_revision || !expected_revision) {
      throw new V5Error('INVALID_INPUT', 'target_revision and expected_revision are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    const tok = approvalToken || _resolveTokenFromRequest(principal, approval_request_id);
    const ownerApplyAuthorized = Boolean(principal.scopes?.includes('studio:owner_direct_apply'));
    if (tok) {
      auth.verifyApprovalToken(tok, {
        owner_id: principal.owner_id,
        project_id: p.project_id,
        base_revision: p.revision,
        proposal_fingerprint: `rollback:${target_revision}`,
      });
    } else if (!ownerApplyAuthorized) {
      throw new V5Error('APPROVAL_REQUIRED', 'Owner approval required for rollback (call request_approval with action=rollback for a private one-click approval link, pass approval_token/approval_request_id, or use owner key with studio:owner_direct_apply scope)');
    }
    return store.rollbackProject({
      owner_id: principal.owner_id,
      project_id: p.project_id,
      target_revision,
      expected_revision,
    });
  }

  function getRenderResult(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    const retryAfter = job.status === 'queued' || job.status === 'running' ? 2 : null;
    return { view: renderJobPublicView(job), retryAfter };
  }

  function issueResultLink(principal, jobId, body) {
    _requireDeliver(principal);
    const { artifact_id } = body || {};
    if (!artifact_id) throw new V5Error('INVALID_INPUT', 'artifact_id is required', { field: 'artifact_id' });
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    if (job.status !== 'ready') {
      throw new V5Error('INVALID_INPUT', 'Artifacts are only deliverable when job status is ready');
    }
    const art = store.getArtifact(artifact_id, principal.owner_id, job.job_id);
    const { token, expires_at } = auth.mintDeliveryToken({
      owner_id: principal.owner_id,
      job_id: job.job_id,
      artifact_id: art.artifact_id,
      ttl_seconds: 3600,
    });
    const base = (publicBaseUrl || '').replace(/\/$/, '');
    return {
      artifact_id: art.artifact_id,
      url: `${base}/v1/delivery/${token}`,
      expires_at,
    };
  }


  // ---------------------------------------------------------------------------
  // Phase 4 — Read-Only Control, Cost Estimation, Progress, Cancel, Resume & QC
  // ---------------------------------------------------------------------------


  function issueTimelineReplaceApproval(body) {
    const { owner_id, project_id, base_revision, timeline_sha256, ttl_seconds = 900 } = body || {};
    if (!owner_id || !project_id || !base_revision || !timeline_sha256) {
      throw new V5Error('INVALID_INPUT', 'owner_id, project_id, base_revision, and timeline_sha256 are required');
    }
    const token = auth.mintApprovalToken({
      owner_id, project_id, base_revision,
      proposal_fingerprint: `replace_timeline:${timeline_sha256}`,
      action: 'replace_timeline',
      ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)),
    });
    return { approval_token: token, action: 'replace_timeline', owner_id, project_id, base_revision, timeline_sha256 };
  }

  function _renderSceneHash(sceneIds) {
    return crypto.createHash('sha256').update(JSON.stringify([...sceneIds].sort())).digest('hex').slice(0, 12);
  }

  function _renderApprovalFp({ mode, gpu, sceneIds }) {
    return `render_project:${mode}:${gpu}:${_renderSceneHash(sceneIds)}`;
  }

  function _decodeTokenClaimsUnsafe(token) {
    try {
      const enc = String(token || '').split('.')[0];
      return JSON.parse(Buffer.from(enc, 'base64url').toString('utf8'));
    } catch { return {}; }
  }

  function issueProjectRenderApproval(body) {
    const { owner_id, project_id, base_revision = null, mode = 'final', gpu = 'T4', scene_ids = null, max_estimated_cu = null, ttl_seconds = 300 } = body || {};
    if (!owner_id || !project_id) {
      throw new V5Error('INVALID_INPUT', 'owner_id and project_id are required');
    }
    const project = store.getProject(project_id, owner_id);
    if (base_revision && base_revision !== project.revision) {
      throw new V5Error('STALE_REVISION', `Expected revision ${base_revision}, actual ${project.revision}`, {
        details: { expected_revision: base_revision, actual_revision: project.revision },
      });
    }
    const chosenMode = mode === 'preview' ? 'preview' : 'final';
    const chosenGpu = String(gpu || 'T4').toUpperCase();
    if (!['T4', 'L4', 'A100', 'H100'].includes(chosenGpu)) {
      throw new V5Error('INVALID_INPUT', `Unsupported GPU type: ${chosenGpu}`, { field: 'gpu' });
    }
    const chosenSceneIds = Array.isArray(scene_ids) && scene_ids.length
      ? scene_ids
      : (project.spec.scenes || []).map((s) => s.scene_id);
    const matched = (project.spec.scenes || []).filter((s) => chosenSceneIds.includes(s.scene_id));
    if (!matched.length) {
      throw new V5Error('INVALID_INPUT', 'No matching scenes found for render approval', { field: 'scene_ids' });
    }
    const cost_estimate = estimateRenderCost({ timeline: project.spec, sceneIds: chosenSceneIds, gpu: chosenGpu, mode: chosenMode });
    if (max_estimated_cu != null && Number.isFinite(Number(max_estimated_cu))) {
      if (cost_estimate.estimated_compute_units > Number(max_estimated_cu)) {
        throw new V5Error('BUDGET_EXCEEDED', `Estimated cost ${cost_estimate.estimated_compute_units} CU exceeds max_estimated_cu ${Number(max_estimated_cu)} CU`, {
          details: { estimated_compute_units: cost_estimate.estimated_compute_units, max_estimated_cu: Number(max_estimated_cu) },
        });
      }
    }
    const fp = _renderApprovalFp({ mode: chosenMode, gpu: chosenGpu, sceneIds: chosenSceneIds });
    const boundedTtl = Math.min(900, Math.max(60, Number(ttl_seconds) || 300));
    const token = auth.mintApprovalToken({
      owner_id,
      project_id: project.project_id,
      base_revision: project.revision,
      proposal_fingerprint: fp,
      action: 'render_project',
      ttl_seconds: boundedTtl,
    });
    const decoded = _decodeTokenClaimsUnsafe(token);
    return {
      approval_token: token,
      jti: decoded.jti || null,
      action: 'render_project',
      mode: chosenMode,
      gpu: chosenGpu,
      scene_ids: chosenSceneIds,
      owner_id,
      project_id: project.project_id,
      base_revision: project.revision,
      expires_at: decoded.exp ? new Date(decoded.exp * 1000).toISOString() : null,
      cost_estimate,
      single_use: true,
    };
  }

  function requestRenderApproval(principal, projectId, body) {
    const { mode = 'preview', gpu = 'T4', scene_ids = null, ttl_seconds = 600 } = body || {};
    if (mode !== 'preview' && mode !== 'final') {
      throw new V5Error('INVALID_INPUT', "mode must be 'preview' or 'final'", { field: 'mode' });
    }
    const chosenGpu = String(gpu || 'T4').toUpperCase();
    if (!['T4', 'L4', 'A100', 'H100'].includes(chosenGpu)) {
      throw new V5Error('INVALID_INPUT', `Unsupported GPU type: ${chosenGpu}`, { field: 'gpu' });
    }
    const project = store.getProject(projectId, principal.owner_id);
    const chosenSceneIds = Array.isArray(scene_ids) && scene_ids.length
      ? scene_ids
      : (project.spec.scenes || []).map((s) => s.scene_id);
    const matched = (project.spec.scenes || []).filter((s) => chosenSceneIds.includes(s.scene_id));
    if (!matched.length) {
      throw new V5Error('INVALID_INPUT', 'No matching scenes found for render request', { field: 'scene_ids' });
    }
    const cost_estimate = estimateRenderCost({ timeline: project.spec, sceneIds: chosenSceneIds, gpu: chosenGpu, mode });
    return store.createApprovalRequest({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      base_revision: project.revision,
      mode,
      gpu: chosenGpu,
      scene_ids: chosenSceneIds,
      cost_estimate,
      ttl_seconds,
    });
  }

  function approveRenderRequest(requestId, body = {}) {
    const reqRow = store.getApprovalRequest(requestId);
    if (!reqRow) throw new V5Error('PROJECT_NOT_FOUND', 'Approval request not found');
    if (Date.parse(reqRow.expires_at) <= Date.now()) {
      throw new V5Error('PROPOSAL_EXPIRED', 'Approval request has expired');
    }
    if (reqRow.status !== 'pending') {
      throw new V5Error('REQUEST_CONFLICT', `Approval request is already ${reqRow.status}`);
    }
    const issued = issueProjectRenderApproval({
      owner_id: reqRow.owner_id,
      project_id: reqRow.project_id,
      base_revision: reqRow.base_revision,
      mode: reqRow.mode,
      gpu: reqRow.gpu,
      scene_ids: reqRow.scene_ids,
      max_estimated_cu: body?.max_estimated_cu ?? null,
      ttl_seconds: body?.ttl_seconds ?? 300,
    });
    store.markApprovalRequestApproved(requestId, issued.jti);
    return { approval_request_id: requestId, status: 'approved', ...issued };
  }

  function createOwnerApprovalRequest(principal, body) {
    const {
      project_id,
      action = 'project_render',
      mode = 'preview',
      gpu = 'T4',
      scene_ids = null,
      proposal_token = null,
      target_revision = null,
      timeline_sha256 = null,
      ttl_seconds = 900,
    } = body || {};
    if (!project_id) throw new V5Error('INVALID_INPUT', 'project_id is required');
    const validActions = ['project_render', 'final_render', 'full_preview', 'scene_edit', 'timeline_replace', 'rollback'];
    if (!validActions.includes(action)) {
      throw new V5Error('INVALID_INPUT', `action must be one of: ${validActions.join(', ')}`);
    }
    const project = store.getProject(project_id, principal.owner_id);
    const chosenMode = action === 'final_render' ? 'final' : (mode === 'final' ? 'final' : 'preview');
    const chosenGpu = String(gpu || 'T4').toUpperCase();
    const chosenSceneIds = Array.isArray(scene_ids) && scene_ids.length
      ? scene_ids
      : (project.spec.scenes || []).map((s) => s.scene_id);
    let cost_estimate = null;
    if (action === 'project_render' || action === 'final_render' || action === 'full_preview') {
      cost_estimate = estimateRenderCost({ timeline: project.spec, sceneIds: chosenSceneIds, gpu: chosenGpu, mode: chosenMode });
    }
    const row = store.createApprovalRequest({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      base_revision: project.revision,
      action,
      mode: chosenMode,
      gpu: chosenGpu,
      scene_ids: chosenSceneIds,
      proposal_token,
      target_revision,
      timeline_sha256,
      cost_estimate,
      ttl_seconds,
    });
    const click = auth.mintClickApprovalToken({
      request_id: row.approval_request_id,
      owner_id: principal.owner_id,
      action,
      ttl_seconds,
    });
    const base = (publicBaseUrl || '').replace(/\/$/, '');
    return {
      ...row,
      approval_url: `${base}/v1/approvals/click/${click.token}`,
      instructions: 'Open approval_url to approve with one click, then poll GET /v1/approvals/requests/' + row.approval_request_id + ' or pass approval_request_id directly.',
    };
  }

  function _mintBoundTokenForRequest(reqRow, { max_estimated_cu = null, ttl_seconds = 300 } = {}) {
    if (reqRow.action === 'scene_edit') {
      const prop = store.getProposal(reqRow.proposal_token, reqRow.owner_id, reqRow.project_id);
      const token = auth.mintApprovalToken({
        owner_id: reqRow.owner_id,
        project_id: reqRow.project_id,
        base_revision: prop.base_revision,
        proposal_fingerprint: prop.fingerprint,
        action: 'apply',
        ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 300)),
      });
      const decoded = _decodeTokenClaimsUnsafe(token) || {};
      return { approval_token: token, jti: decoded.jti || null };
    }
    if (reqRow.action === 'timeline_replace') {
      const token = auth.mintApprovalToken({
        owner_id: reqRow.owner_id,
        project_id: reqRow.project_id,
        base_revision: reqRow.base_revision,
        proposal_fingerprint: `replace_timeline:${reqRow.timeline_sha256}`,
        action: 'replace_timeline',
        ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 300)),
      });
      const decoded = _decodeTokenClaimsUnsafe(token) || {};
      return { approval_token: token, jti: decoded.jti || null };
    }
    if (reqRow.action === 'rollback') {
      const token = auth.mintApprovalToken({
        owner_id: reqRow.owner_id,
        project_id: reqRow.project_id,
        base_revision: reqRow.base_revision,
        proposal_fingerprint: `rollback:${reqRow.target_revision}`,
        action: 'rollback',
        target_revision: reqRow.target_revision,
        ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 300)),
      });
      const decoded = _decodeTokenClaimsUnsafe(token) || {};
      return { approval_token: token, jti: decoded.jti || null };
    }
    const issued = issueProjectRenderApproval({
      owner_id: reqRow.owner_id,
      project_id: reqRow.project_id,
      base_revision: reqRow.base_revision,
      mode: reqRow.mode,
      gpu: reqRow.gpu,
      scene_ids: reqRow.scene_ids,
      max_estimated_cu,
      ttl_seconds,
    });
    return issued;
  }

  function approveClickToken(token, { csrf = null } = {}) {
    const claims = auth.verifyClickApprovalToken(token);
    if (csrf && claims.csrf !== csrf) {
      throw new V5Error('APPROVAL_REQUIRED', 'Invalid CSRF confirmation token');
    }
    const reqRow = store.getApprovalRequest(claims.request_id);
    if (!reqRow || reqRow.owner_id !== claims.owner_id) {
      throw new V5Error('PROJECT_NOT_FOUND', 'Approval request not found');
    }
    if (Date.parse(reqRow.expires_at) <= Date.now()) {
      throw new V5Error('PROPOSAL_EXPIRED', 'Approval request has expired');
    }
    if (reqRow.status !== 'pending') {
      return { approval_request_id: reqRow.approval_request_id, status: reqRow.status, already_processed: true };
    }
    const issued = _mintBoundTokenForRequest(reqRow, { ttl_seconds: 900 });
    store.markApprovalRequestApproved(reqRow.approval_request_id, issued.jti || null, issued.approval_token);
    return { approval_request_id: reqRow.approval_request_id, status: 'approved', action: reqRow.action, project_id: reqRow.project_id };
  }

  function getOwnerApprovalRequest(principal, requestId) {
    const reqRow = store.getApprovalRequest(requestId);
    if (!reqRow || reqRow.owner_id !== principal.owner_id) {
      throw new V5Error('PROJECT_NOT_FOUND', 'Approval request not found');
    }
    return reqRow;
  }

  function replaceProjectTimeline(principal, projectId, body) {
    const { expected_revision, timeline, timeline_asset = null, schema_version = SCHEMA_VERSION, approval_token = null, approval_request_id = null } = body || {};
    if (!expected_revision || (!timeline && !timeline_asset)) {
      throw new V5Error('INVALID_INPUT', 'expected_revision and either timeline or timeline_asset are required');
    }
    let tlInput = timeline;
    let schemaVer = schema_version;
    let loadedAssetMeta = null;
    if (timeline_asset) {
      const loaded = resolveTimelineFromAsset(principal, timeline_asset);
      tlInput = loaded.timeline;
      schemaVer = body.schema_version || loaded.source_schema_version || SCHEMA_VERSION;
      loadedAssetMeta = { timeline_asset: loaded.source_ref, bytes: loaded.source_bytes };
    }
    const val = validateTimelineSpec({ schema_version: schemaVer, timeline: tlInput }, {
      libraryDir,
      assetService,
      ownerId: principal.owner_id,
      requireExistingAssets: false,
    });
    if (!val.valid) {
      throw new V5Error('INVALID_TIMELINE', 'Replacement timeline failed validation', { details: { issues: val.issues } });
    }
    const p = store.getProject(projectId, principal.owner_id);
    const tlSha = crypto.createHash('sha256').update(JSON.stringify(val.normalized)).digest('hex');
    const tok = approval_token || _resolveTokenFromRequest(principal, approval_request_id);
    const ownerApplyAuthorized = Boolean(principal.scopes?.includes('studio:owner_direct_apply'));
    if (tok) {
      auth.verifyApprovalToken(tok, {
        owner_id: principal.owner_id,
        project_id: p.project_id,
        base_revision: expected_revision,
        proposal_fingerprint: `replace_timeline:${tlSha}`,
      });
    } else if (!ownerApplyAuthorized) {
      throw new V5Error('APPROVAL_REQUIRED', 'Owner approval token required to replace project timeline');
    }
    const replaced = store.replaceProjectTimelineAtomic({
      owner_id: principal.owner_id,
      project_id: p.project_id,
      expected_revision,
      spec: val.normalized,
    });
    const deps = assetService.trackProjectDependencies(principal.owner_id, p.project_id, replaced.revision, val.normalized);
    return {
      ...replaced,
      timeline_sha256: tlSha,
      warnings: val.warnings || [],
      warning_count: (val.warnings || []).length,
      asset_dependencies: deps,
      ...(loadedAssetMeta ? { loaded_from_asset: loadedAssetMeta } : {}),
    };
  }

  function _stageStillAssets(ownerId, scene, nestedComps, tempLibDir) {
    fs.mkdirSync(tempLibDir, { recursive: true });
    const clone = structuredClone(scene);
    const compsClone = structuredClone(nestedComps || []);
    const linkOne = (ref) => {
      if (!ref || typeof ref !== 'string') return ref;
      const raw = ref.trim();
      if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('synth:') || raw.startsWith('bed:')) return ref;
      const hit = assetService.resolveAssetFile(ownerId, raw, { autoRegister: false });
      if (!hit || !hit.storage_path || !fs.existsSync(hit.storage_path)) return ref;
      const safeBase = path.basename(hit.name || hit.storage_path).replace(/[^A-Za-z0-9._-]/g, '_');
      const dst = path.join(tempLibDir, safeBase);
      if (!fs.existsSync(dst)) {
        try { fs.linkSync(hit.storage_path, dst); } catch { fs.copyFileSync(hit.storage_path, dst); }
      }
      return safeBase;
    };
    for (const ly of clone.layers || []) {
      if (ly.asset_src) ly.asset_src = linkOne(ly.asset_src);
    }
    for (const nc of compsClone) {
      for (const ly of nc.layers || []) {
        if (ly.asset_src) ly.asset_src = linkOne(ly.asset_src);
      }
    }
    return { scene: clone, nested_compositions: compsClone };
  }

  function renderStill(principal, projectId, body = {}) {
    const sceneId = body.scene_id;
    if (!sceneId) throw new V5Error('INVALID_INPUT', 'scene_id is required');
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === sceneId);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${sceneId}' not found in project '${projectId}'`);
    const scale = Number(body.scale) >= 0.75 ? 1 : 0.5;
    let frames = null;
    if (Array.isArray(body.frames) && body.frames.length) {
      if (body.frames.length > 6) throw new V5Error('INVALID_INPUT', 'render_still_v5 supports at most 6 frames per call');
      frames = body.frames.map((f) => Math.max(0, Math.floor(Number(f) || 0)));
    } else if (body.frame !== undefined && body.frame !== null) {
      frames = [Math.max(0, Math.floor(Number(body.frame) || 0))];
    }

    const stillId = `stl_${crypto.randomBytes(6).toString('hex')}`;
    const stillDir = path.join(dataDir, 'stills', stillId);
    const tempLib = path.join(stillDir, 'lib');
    fs.mkdirSync(stillDir, { recursive: true });
    const staged = _stageStillAssets(principal.owner_id, sc, p.spec.nested_compositions || [], tempLib);
    const cfgPath = path.join(stillDir, 'cfg.json');
    const outPng = path.join(stillDir, 'still.png');
    fs.writeFileSync(cfgPath, JSON.stringify({
      timeline: {
        width: p.spec.width,
        height: p.spec.height,
        fps: p.spec.fps,
        background_color: p.spec.background_color,
        nested_compositions: staged.nested_compositions,
        scenes: [staged.scene],
      },
      scene_id: sceneId,
      frames,
      scale,
      library_dir: tempLib,
      output_png: outPng,
    }));
    const pyBin = '/data/spikes/studio/.venv-gl/bin/python';
    const scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/render_still.py');
    const run = spawnSync(pyBin, [scriptPath, cfgPath], { encoding: 'utf8', timeout: 45000 });
    fs.rmSync(tempLib, { recursive: true, force: true });
    if (run.status !== 0) {
      let parsedErr = null;
      try { parsedErr = JSON.parse((run.stdout || '').trim().split('\n').pop() || '{}'); } catch {}
      if (parsedErr?.error_code === '3D_STILL_REQUIRES_GPU_PREVIEW') {
        throw new V5Error('RENDERER_UNAVAILABLE', parsedErr.message, { details: { fix_hint: parsedErr.fix_hint, no_2d_fallback: true } });
      }
      throw new V5Error('RENDER_FAILED', parsedErr?.message || (run.stderr || run.stdout || 'render_still.py failed').slice(0, 500), {
        details: { fix_hint: parsedErr?.fix_hint || 'Validate scene with validate_timeline().' },
      });
    }
    const meta = JSON.parse((run.stdout || '{}').trim().split('\n').pop() || '{}');
    const pngBuf = fs.readFileSync(outPng);
    const sha = crypto.createHash('sha256').update(pngBuf).digest('hex');
    const { token, expires_at } = auth.mintDeliveryToken({
      owner_id: principal.owner_id,
      job_id: stillId,
      artifact_id: 'still.png',
      ttl_seconds: 3600,
    });
    const base = (publicBaseUrl || '').replace(/\/$/, '');
    const payload = {
      still_id: stillId,
      project_id: projectId,
      scene_id: sceneId,
      width: meta.width,
      height: meta.height,
      tile_width: meta.tile_width,
      tile_height: meta.tile_height,
      scale: meta.scale,
      frames: meta.frames,
      timestamps: meta.timestamps,
      grid_cols: meta.grid_cols,
      grid_rows: meta.grid_rows,
      bytes: pngBuf.length,
      sha256: sha,
      elapsed_ms: meta.elapsed_ms,
      ...(body.include_signed_url !== false ? { url: `${base}/v1/stills/${token}`, expires_at } : {}),
    };
    return { payload, pngBuf };
  }

  function concatRenders(principal, body) {
    const { job_ids, title = 'Concatenated Render', crossfade_seconds = 0 } = body || {};
    if (!Array.isArray(job_ids) || job_ids.length < 2 || job_ids.length > 30) {
      throw new V5Error('INVALID_INPUT', 'job_ids must be an array of 2 to 30 completed render job IDs');
    }
    const xf = Math.max(0, Math.min(2.0, Number(crossfade_seconds) || 0));
    const ffmpegBin = process.env.STUDIO_FFMPEG || '/data/video-studio/bin/ffmpeg';
    const ffprobeBin = process.env.STUDIO_FFPROBE || '/data/video-studio/bin/ffprobe';

    const sources = [];
    let projectId = null;
    for (const jid of job_ids) {
      const job = store.getRenderJobReadOnly(jid, principal.owner_id);
      if (job.status !== 'ready') {
        throw new V5Error('INVALID_INPUT', `Render job '${jid}' is not ready (status=${job.status})`);
      }
      const arts = store.listJobArtifacts(jid, principal.owner_id);
      const mp4 = arts.find((a) => a.kind === 'mp4');
      if (!mp4 || !mp4.file_path || !fs.existsSync(mp4.file_path)) {
        throw new V5Error('JOB_NOT_FOUND', `MP4 artifact missing for job '${jid}'`);
      }
      const pr = spawnSync(ffprobeBin, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,r_frame_rate,codec_name:format=duration', '-of', 'json', mp4.file_path], { encoding: 'utf8', timeout: 20000 });
      if (pr.status !== 0) throw new V5Error('RENDER_FAILED', `ffprobe failed on '${jid}'`);
      const info = JSON.parse(pr.stdout || '{}');
      const vStream = (info.streams || []).find((s) => s.codec_type === 'video');
      const aStream = (info.streams || []).find((s) => s.codec_type === 'audio');
      if (!vStream) throw new V5Error('INVALID_INPUT', `Job '${jid}' MP4 has no video stream`);
      const dur = Number(info.format?.duration || job.duration_seconds || 0);
      sources.push({
        job_id: jid,
        project_id: job.project_id,
        file_path: mp4.file_path,
        width: Number(vStream.width),
        height: Number(vStream.height),
        fps_str: String(vStream.r_frame_rate || '30/1'),
        has_audio: Boolean(aStream),
        duration: dur,
      });
      if (!projectId) projectId = job.project_id;
    }

    const tgtW = sources[0].width;
    const tgtH = sources[0].height;
    const [fn, fd] = sources[0].fps_str.split('/').map(Number);
    const tgtFps = fd ? Math.max(1, Math.round(fn / fd)) : 30;
    const concatId = `cat_${crypto.randomBytes(6).toString('hex')}`;
    const outDir = path.join(dataDir, 'concat', concatId);
    fs.mkdirSync(outDir, { recursive: true });
    const outMp4 = path.join(outDir, 'output.mp4');

    const inputArgs = [];
    const fcParts = [];
    const concatPairs = [];
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      inputArgs.push('-i', s.file_path);
      fcParts.push(`[${i}:v]scale=${tgtW}:${tgtH}:force_original_aspect_ratio=decrease,pad=${tgtW}:${tgtH}:(ow-iw)/2:(oh-ih)/2:black,fps=${tgtFps},format=yuv420p,setsar=1[v${i}]`);
      if (s.has_audio) {
        fcParts.push(`[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`);
      } else {
        const dSec = Math.max(0.05, s.duration || 1.0).toFixed(4);
        fcParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${dSec},asetpts=PTS-STARTPTS[a${i}]`);
      }
      concatPairs.push(`[v${i}][a${i}]`);
    }
    fcParts.push(`${concatPairs.join('')}concat=n=${sources.length}:v=1:a=1[vout][aout]`);
    const ffArgs = [
      '-v', 'error', '-y',
      ...inputArgs,
      '-filter_complex', fcParts.join(';'),
      '-map', '[vout]', '-map', '[aout]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
      '-movflags', '+faststart',
      outMp4,
    ];
    const t0 = Date.now();
    const run = spawnSync(ffmpegBin, ffArgs, { encoding: 'utf8', timeout: 300000 });
    if (run.status !== 0 || !fs.existsSync(outMp4)) {
      throw new V5Error('RENDER_FAILED', `FFmpeg concat failed: ${(run.stderr || run.stdout || '').slice(0, 600)}`);
    }
    const prOut = spawnSync(ffprobeBin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', outMp4], { encoding: 'utf8', timeout: 15000 });
    const outDur = Number((prOut.stdout || '').trim()) || sources.reduce((a, b) => a + b.duration, 0);
    const outBytes = fs.statSync(outMp4).size;
    const outSha = crypto.createHash('sha256').update(fs.readFileSync(outMp4)).digest('hex');

    const jobRow = store.createSyntheticReadyJob({
      owner_id: principal.owner_id,
      project_id: projectId,
      base_revision: 'concat',
      scope: 'concat',
      mode: 'preview',
      actual_renderer: 'ffmpeg_concat_v5',
      duration_seconds: outDur,
      scene_mix: { concat_parts: sources.length, gpu_used: false },
      artifacts: [{ kind: 'mp4', mime_type: 'video/mp4', file_path: outMp4, bytes: outBytes, sha256: outSha }],
      metrics: {
        title,
        concat_job_ids: job_ids,
        crossfade_seconds: xf,
        width: tgtW,
        height: tgtH,
        fps: tgtFps,
        duration_seconds: outDur,
        encode_wall_s: Number(((Date.now() - t0) / 1000).toFixed(2)),
        gpu_used: false,
      },
      snapshot: { title, concat_job_ids: job_ids },
    });
    return {
      job_id: jobRow.job_id,
      status: jobRow.status,
      actual_renderer: 'ffmpeg_concat_v5',
      duration_seconds: outDur,
      bytes: outBytes,
      sha256: outSha,
      width: tgtW,
      height: tgtH,
      fps: tgtFps,
      concat_job_ids: job_ids,
      artifacts: jobRow.artifacts,
    };
  }

  function renderProject(principal, projectId, body, { idempotencyKey = null, approvalTokenHeader = null, dispatchOpts = null } = {}) {
    const {
      mode = 'preview',
      scene_ids = null,
      gpu = 'T4',
      request_id,
      approval_token = null,
      approval_request_id = null,
    } = body || {};
    if (!request_id) {
      throw new V5Error('INVALID_INPUT', 'request_id is required');
    }
    if (!idempotencyKey || String(idempotencyKey) !== String(request_id)) {
      throw new V5Error('INVALID_INPUT', 'Idempotency-Key header is required and must match request_id', { field: 'Idempotency-Key' });
    }
    if (mode !== 'preview' && mode !== 'final') {
      throw new V5Error('INVALID_INPUT', "mode must be 'preview' or 'final'", { field: 'mode' });
    }
    const chosenGpu = String(gpu || 'T4').toUpperCase();
    const project = store.getProject(projectId, principal.owner_id);
    const chosenSceneIds = Array.isArray(scene_ids) && scene_ids.length
      ? scene_ids
      : (project.spec.scenes || []).map((s) => s.scene_id);
    const subsetScenes = (project.spec.scenes || []).filter((s) => chosenSceneIds.includes(s.scene_id));
    if (!subsetScenes.length) {
      throw new V5Error('INVALID_INPUT', 'No matching scenes found for render', { field: 'scene_ids' });
    }

    const request_fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      project_id: project.project_id,
      revision: project.revision,
      mode,
      scene_ids: chosenSceneIds,
      gpu: chosenGpu,
    })).digest('hex');

    // Idempotent exact replay check BEFORE single-use jti rejection!
    const existingIdem = store.findIdempotentRenderJob(principal.owner_id, project.project_id, request_id);
    if (existingIdem) {
      if (existingIdem.request_fingerprint !== request_fingerprint) {
        throw new V5Error('REQUEST_CONFLICT', 'request_id already used with different parameters');
      }
      const ej = existingIdem.job;
      return {
        job_id: ej.job_id, project_id: ej.project_id, base_revision: ej.base_revision,
        scope: ej.scope, scene_ids: ej.scene_ids, mode: ej.mode, gpu: chosenGpu,
        status: ej.status, duplicate: true,
      };
    }

    const isFull = subsetScenes.length === (project.spec.scenes || []).length;
    const token = approvalTokenHeader || approval_token || _resolveTokenFromRequest(principal, approval_request_id);
    const expectedFp = _renderApprovalFp({ mode, gpu: chosenGpu, sceneIds: chosenSceneIds });
    let verifiedClaims = null;

    // Never trust caller-provided booleans like approved:true!
    const ownerFinalAllowed = Boolean(principal.scopes?.includes('studio:final_render'));
    const ownerFullPrevAllowed = Boolean(principal.scopes?.includes('studio:full_preview'));
    const needsApproval = mode === 'final' ? !ownerFinalAllowed : (isFull && !ownerFullPrevAllowed);
    if (needsApproval) {
      if (!token) {
        throw new V5Error('APPROVAL_REQUIRED', mode === 'final'
          ? 'Owner approval required for final renders (pass approval_token, approved approval_request_id, or use owner key with studio:final_render scope)'
          : 'Trusted authorization required for full-timeline preview (pass X-Studio-Approval-Token header or request approval via request_approval)');
      }
      verifiedClaims = auth.verifyApprovalToken(token, {
        owner_id: principal.owner_id,
        project_id: project.project_id,
        base_revision: project.revision,
        proposal_fingerprint: expectedFp,
      });
      if (verifiedClaims.jti && store.getConsumedApproval(verifiedClaims.jti)) {
        throw new V5Error('APPROVAL_REQUIRED', 'Approval token has already been used (single-use jti replay rejected)');
      }
    }

    const subset = { ...project.spec, scenes: subsetScenes };
    const mix = classifySceneMix(subset);
    const wStats = worker?.getStats?.() || {};
    if (mix.requires_blender && (wStats.backend === 'colab' || !effectiveCaps.blender_rendering)) {
      throw new V5Error('RENDERER_UNAVAILABLE', 'Blender GPU rendering is not configured on Colab; CPU Cycles fallback is prohibited in GPU-only mode');
    }
    if (wStats.backend === 'colab') {
      const colabStatus = checkColabAvailability({ allowRealGpu: Boolean(wStats.allowRealGpu) });
      if (!colabStatus.available) {
        throw new V5Error('RENDERER_UNAVAILABLE', 'Colab GPU renderer unavailable or disabled; local CPU fallback is strictly prohibited', {
          details: { colab: colabStatus, no_cpu_fallback: true, requested_renderer: mix.requested_renderer },
        });
      }
    }
    const missingAssets = assetService.detectMissingAssets(principal.owner_id, subset);
    if (missingAssets.has_missing) {
      throw new V5Error('ASSET_NOT_FOUND', 'Project references missing assets not found in owner catalog or library', {
        details: { missing: missingAssets.missing },
      });
    }
    const reserved = store.reservePreviewJobAtomic({
      owner_id: principal.owner_id,
      project_id: project.project_id,
      request_id: String(request_id),
      request_fingerprint,
      proposal_token: null,
      scope: isFull ? 'in_context' : 'isolated',
      scene_ids: chosenSceneIds,
      mode,
      requested_renderer: mix.requested_renderer,
      scene_mix: mix.scene_mix,
      snapshot: {
        timeline: project.spec,
        base_revision: project.revision,
        scope: isFull ? 'in_context' : 'isolated',
        scene_ids: chosenSceneIds,
        gpu: chosenGpu,
        reduced_fidelity: mode === 'preview',
        renderer_version: 'moderngl-5.13.0',
      },
    });
    if (!reserved.duplicate && verifiedClaims?.jti) {
      store.consumeApprovalJti({
        jti: verifiedClaims.jti,
        action: 'render_project',
        owner_id: principal.owner_id,
        project_id: project.project_id,
        base_revision: project.revision,
        fingerprint: expectedFp,
        request_id: String(request_id),
        job_id: reserved.job.job_id,
      });
    }
    if (!reserved.duplicate && autoDispatch && worker) {
      setImmediate(() => {
        worker.processJob(reserved.job.job_id, { ...(dispatchOpts || {}), gpu: chosenGpu }).catch(() => {});
      });
    }
    return {
      job_id: reserved.job.job_id,
      project_id: reserved.job.project_id,
      base_revision: reserved.job.base_revision,
      scope: reserved.job.scope,
      scene_ids: reserved.job.scene_ids,
      mode: reserved.job.mode,
      gpu: chosenGpu,
      status: reserved.job.status,
      duplicate: reserved.duplicate,
    };
  }

  function getGpuStatus() {
    const wStats = worker?.getStats?.() || {};
    const colab = checkColabAvailability({ allowRealGpu: Boolean(wStats.allowRealGpu) });
    return {
      default_backend: wStats.backend || 'colab',
      configuration: {
        backend: wStats.backend || 'colab',
        allow_real_gpu: Boolean(wStats.allowRealGpu),
        allow_blender: Boolean(wStats.allowBlender),
        default_gpu: 'T4',
        supported_gpus: ['T4', 'L4', 'A100', 'H100'],
        strict_no_cpu_fallback: true,
        gpu_compositor_required: true,
        nvenc_preferred: true,
        orphan_watchdog_enabled: true,
      },
      runtime_availability: colab.runtime_availability,
      credentials: colab.credentials,
      colab_availability: colab,
      live_api_checked: false,
      manual_startup_required: false,
      strict_no_cpu_fallback: true,
      supported_gpus: ['T4', 'L4', 'A100', 'H100'],
      default_gpu: 'T4',
      note: 'Read-only local status check; configuration and live runtime availability are reported separately. Never allocates a Colab runtime or consumes compute units.',
    };
  }

  function getRenderCapabilities() {
    const wStats = worker?.getStats?.() || {};
    const colab = checkColabAvailability({ allowRealGpu: Boolean(wStats.allowRealGpu) });
    const gpuOnly = (wStats.backend || 'colab') === 'colab';
    return {
      schema_version: SCHEMA_VERSION,
      default_backend: wStats.backend || 'colab',
      colab_gpu_available: colab.available,
      allow_real_gpu: Boolean(wStats.allowRealGpu),
      allow_blender: Boolean(wStats.allowBlender),
      strict_no_cpu_fallback: true,
      approval_authority_separated: auth.hasApprovalIssuer(),
      configuration: {
        backend: wStats.backend || 'colab',
        allow_real_gpu: Boolean(wStats.allowRealGpu),
        allow_blender: Boolean(wStats.allowBlender),
        default_gpu: 'T4',
        nvenc_preferred: true,
        gpu_compositor_required: true,
        orphan_watchdog_enabled: true,
      },
      runtime_availability: colab.runtime_availability,
      credentials: colab.credentials,
      engines: {
        v5_unified_colab: { available: colab.available, allocation_mode: 'on_demand', supports: ['2d', '3d_moderngl', 'hybrid'], gpus: ['T4', 'L4', 'A100', 'H100'] },
        moderngl_3d: { available: colab.available, note: 'Headless NVIDIA EGL on Colab (no llvmpipe fallback)' },
        moderngl_glsl_compositor: { available: colab.available, version: 'v4', note: 'GLSL v4 shaders on Colab NVIDIA EGL (CPU llvmpipe refused when require_gpu=true)' },
        blender_5_3_1: { available: Boolean(wStats.allowBlender) && !gpuOnly, gpu_supported: false, backend: gpuOnly ? 'disabled_no_colab_blender_gpu' : (wStats.allowBlender ? 'cycles_cpu' : 'disabled'), note: 'No Blender GPU worker configured on Colab; rejected explicitly with RENDERER_UNAVAILABLE in GPU-only mode' },
        ffmpeg_audio_mix: { available: true, features: ['sidechain_ducking', 'volume_keyframes', 'loudnorm', 'edge_tts'] },
      },
      features: {
        motion_blur: true,
        frosted_glass: true,
        camera_dof: true,
        shape_morph: true,
        audio_reactive: true,
        supersample_2x: true,
        segmented_rendering: true,
        nvenc_probed_runtime: true,
        strict_no_cpu_fallback: true,
        v5_registered_asset_bundling: true,
        complete_timeline_replace: true,
        complete_project_render: true,
        ui_primitives: 16,
        gpu_3d_tilt: true,
        specular_glass_sheen: true,
        parallax_2_5d: true,
        handheld_camera_shake: true,
        film_post_grade: true,
        cube_lut_3d: true,
        aces_tonemap: true,
        inline_rich_spans: true,
        cursor_choreography: true,
        auto_layout_stack: true,
        svg_route_animation: true,
        archival_paper_texture: true,
        multiband_fft_audio: true,
        beat_detection: true,
        socket_3d_projection: true,
        explode_view_3d: true,
        mechanical_constraints_3d: true,
        layout_contrast_validator: true,
        audio_two_pass_loudnorm: true,
        stereo_pan_automation: true,
        audio_crossfade: true,
        lookahead_music_ducking: true,
        portable_tts_bundling: true,
        shared_object_arc_transition: true,
        velocity_continuous_spring: true,
        track_matte_modes: true,
        auto_fit_text: true,
        cursor_selection_gated_ghost: true,
        persistent_layers_across_scenes: true,
        audio_only_video_stream_copy: true,
      },
    };
  }

  function getWorkerStatus() {
    const wStats = worker?.getStats?.() || {};
    return {
      backend: wStats.backend || 'colab',
      allow_real_gpu: Boolean(wStats.allowRealGpu),
      allow_blender: Boolean(wStats.allowBlender),
      active_job_ids: worker?.getActiveJobIds?.() || [],
      plate_3d_renders: wStats.plate3DRenderCount || 0,
      plate_3d_cache_hits: wStats.plate3DCacheHits || 0,
      ...store.getWorkerStatsReadOnly(),
    };
  }

  function estimateCost(principal, body) {
    let timeline = body?.timeline || null;
    if (!timeline && body?.project_id) {
      timeline = store.getProject(body.project_id, principal.owner_id).spec;
    }
    if (!timeline || !Array.isArray(timeline.scenes)) {
      throw new V5Error('INVALID_INPUT', 'Either timeline object or accessible project_id is required');
    }
    return estimateRenderCost({
      timeline,
      sceneIds: Array.isArray(body.scene_ids) ? body.scene_ids : null,
      gpu: body.gpu || 'T4',
      mode: body.mode || 'preview',
    });
  }

  function getRenderProgress(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    const segments = store.listJobSegments(jobId);
    const retryAfter = job.status === 'queued' || job.status === 'running' ? 3 : null;
    return {
      retryAfter,
      view: {
        job_id: job.job_id,
        project_id: job.project_id,
        status: job.status,
        stage: job.stage,
        progress: job.progress,
        worker_heartbeat_at: job.worker_heartbeat_at,
        parent_job_id: job.parent_job_id,
        segments,
        updated_at: job.updated_at,
      },
    };
  }

  function cancelRender(principal, jobId) {
    store.getRenderJobReadOnly(jobId, principal.owner_id); // owner check -> 404 if missing/cross-owner
    const killedSubprocess = Boolean(worker?.cancelActiveJob?.(jobId));
    const { job, already_terminal } = store.cancelJobAtomic(jobId, principal.owner_id);
    return {
      job_id: job.job_id,
      project_id: job.project_id,
      status: job.status,
      cancelled_at: job.cancelled_at,
      already_terminal,
      subprocess_terminated: killedSubprocess,
    };
  }

  function resumeRender(principal, jobId, body = {}) {
    const wStats = worker?.getStats?.() || {};
    if (wStats.backend === 'colab') {
      const colabStatus = checkColabAvailability({ allowRealGpu: Boolean(wStats.allowRealGpu) });
      if (!colabStatus.available) {
        throw new V5Error('RENDERER_UNAVAILABLE', 'Colab GPU renderer unavailable or disabled; cannot resume without GPU (CPU fallback prohibited)', {
          details: { colab: colabStatus, no_cpu_fallback: true },
        });
      }
    }
    const { job, precompleted_segments } = store.createResumedJobAtomic({
      owner_id: principal.owner_id,
      parent_job_id: jobId,
      request_id: body?.request_id || null,
    });
    if (autoDispatch && worker) {
      setImmediate(() => {
        worker.processJob(job.job_id, {}).catch(() => {});
      });
    }
    return {
      job_id: job.job_id,
      parent_job_id: job.parent_job_id,
      project_id: job.project_id,
      base_revision: job.base_revision,
      scope: job.scope,
      scene_ids: job.scene_ids,
      mode: job.mode,
      status: job.status,
      precompleted_segments_count: precompleted_segments.length,
    };
  }

  function _loadJobJsonArtifact(ownerId, jobId, kind) {
    const arts = store.listJobArtifacts(jobId, ownerId);
    const hit = arts.find((a) => a.kind === kind);
    if (!hit || !fs.existsSync(hit.file_path)) return null;
    try {
      return JSON.parse(fs.readFileSync(hit.file_path, 'utf8'));
    } catch {
      return null;
    }
  }

  function inspectRenderFrames(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    const arts = store.listJobArtifacts(jobId, principal.owner_id);
    const fh = _loadJobJsonArtifact(principal.owner_id, jobId, 'frame_hashes');
    const qc = _loadJobJsonArtifact(principal.owner_id, jobId, 'qc_report');
    const sb = arts.find((a) => a.kind === 'storyboard') || null;
    const hashes = Array.isArray(fh?.hashes) ? fh.hashes : [];
    const fps = Number(fh?.fps || 30);
    const keyframes = hashes.length
      ? [...new Set(Array.from({ length: Math.min(8, hashes.length) }, (_, i) => Math.round((i * (hashes.length - 1)) / Math.max(1, Math.min(8, hashes.length) - 1))))]
          .map((idx) => ({ frame: idx, timecode_seconds: Number((idx / Math.max(1, fps)).toFixed(3)), sha256: hashes[idx] }))
      : [];
    return {
      job_id: job.job_id,
      project_id: job.project_id,
      status: job.status,
      fps,
      frame_count: hashes.length || Number(qc?.frame_count || 0),
      hashes_count: hashes.length,
      frame_hashes: hashes,
      keyframes,
      qc_report: qc,
      storyboard_artifact_id: sb?.artifact_id || null,
    };
  }

  function compareRenderFrames(principal, jobId, body) {
    const baselineJobId = body?.baseline_job_id;
    if (!baselineJobId) throw new V5Error('INVALID_INPUT', 'baseline_job_id is required', { field: 'baseline_job_id' });
    const cand = inspectRenderFrames(principal, jobId);
    const base = inspectRenderFrames(principal, baselineJobId);
    const maxLen = Math.max(cand.frame_hashes.length, base.frame_hashes.length);
    let identical = 0;
    const changedIndices = [];
    for (let i = 0; i < maxLen; i += 1) {
      if (cand.frame_hashes[i] && cand.frame_hashes[i] === base.frame_hashes[i]) {
        identical += 1;
      } else {
        changedIndices.push(i);
      }
    }
    const changed_ranges = [];
    for (const idx of changedIndices) {
      const last = changed_ranges.at(-1);
      if (last && idx === last[1] + 1) last[1] = idx;
      else changed_ranges.push([idx, idx]);
    }
    return {
      job_id: jobId,
      baseline_job_id: baselineJobId,
      compared_frames: maxLen,
      identical_frames: identical,
      changed_frames: changedIndices.length,
      changed_ranges,
      unchanged_ratio: maxLen > 0 ? Number((identical / maxLen).toFixed(4)) : 1,
      hash_match_exact: maxLen > 0 && changedIndices.length === 0,
    };
  }

  function getRenderMetrics(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    const segs = store.listJobSegments(jobId);
    return {
      job_id: job.job_id,
      project_id: job.project_id,
      status: job.status,
      duration_seconds: job.duration_seconds,
      actual_renderer: job.actual_renderer,
      renderer_version: job.renderer_version,
      gpu_device: job.gpu_device,
      acceleration_backend: job.acceleration_backend,
      metrics: job.metrics,
      cost_estimate: job.cost_estimate,
      segments_completed: segs.filter((sg) => sg.status === 'completed').length,
      segments_total: segs.length,
    };
  }

  function _dirSizeBytes(dir) {
    if (!dir || !fs.existsSync(dir)) return 0;
    let total = 0;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isFile()) total += fs.statSync(full).size;
      }
    } catch {}
    return total;
  }

  function getCacheStatus() {
    const dbStats = store.getCacheStatsReadOnly();
    return {
      ...dbStats,
      disk_bytes: _dirSizeBytes(cacheDir),
      read_only: true,
    };
  }

  // ---------------------------------------------------------------------------
  // Phase 5 — Separate Approval Authority Token Issuers
  // ---------------------------------------------------------------------------

  function issueSceneEditApproval(body) {
    const { owner_id, project_id, proposal_token, expected_revision, ttl_seconds = 900 } = body || {};
    if (!owner_id || !project_id || !proposal_token || !expected_revision) {
      throw new V5Error('INVALID_INPUT', 'owner_id, project_id, proposal_token, and expected_revision are required');
    }
    const project = store.getProject(project_id, owner_id);
    const prop = store.getProposal(proposal_token, owner_id, project.project_id);
    if (Date.parse(prop.expires_at) <= Date.now()) {
      throw new V5Error('PROPOSAL_EXPIRED', 'Proposal token has expired');
    }
    if (project.revision !== expected_revision || prop.base_revision !== project.revision) {
      throw new V5Error('STALE_REVISION', 'expected_revision does not match current project revision / proposal base_revision');
    }
    const approval_token = auth.mintApprovalToken({
      owner_id,
      project_id,
      base_revision: prop.base_revision,
      proposal_fingerprint: prop.fingerprint,
      action: 'apply',
      ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)),
    });
    return {
      approval_token,
      action: 'apply',
      owner_id,
      project_id,
      proposal_token,
      base_revision: prop.base_revision,
      proposal_fingerprint: prop.fingerprint,
      expires_at: new Date(Date.now() + Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)) * 1000).toISOString(),
    };
  }

  function issueFullPreviewApproval(body) {
    const { owner_id, project_id, proposal_token, request_id, ttl_seconds = 900 } = body || {};
    if (!owner_id || !project_id || !proposal_token) {
      throw new V5Error('INVALID_INPUT', 'owner_id, project_id, and proposal_token are required');
    }
    const project = store.getProject(project_id, owner_id);
    const prop = store.getProposal(proposal_token, owner_id, project.project_id);
    if (Date.parse(prop.expires_at) <= Date.now()) {
      throw new V5Error('PROPOSAL_EXPIRED', 'Proposal token has expired');
    }
    const full_preview_token = auth.mintFullPreviewToken({
      owner_id,
      project_id,
      proposal_fingerprint: prop.fingerprint,
      ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)),
    });
    return {
      full_preview_token,
      action: 'full_preview',
      owner_id,
      project_id,
      proposal_token,
      request_id: request_id || null,
      base_revision: prop.base_revision,
      proposal_fingerprint: prop.fingerprint,
      expires_at: new Date(Date.now() + Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)) * 1000).toISOString(),
    };
  }

  function issueRollbackApproval(body) {
    const { owner_id, project_id, target_revision, expected_revision, ttl_seconds = 900 } = body || {};
    if (!owner_id || !project_id || !target_revision || !expected_revision) {
      throw new V5Error('INVALID_INPUT', 'owner_id, project_id, target_revision, and expected_revision are required');
    }
    const project = store.getProject(project_id, owner_id);
    if (project.revision !== expected_revision) {
      throw new V5Error('STALE_REVISION', 'expected_revision does not match current project revision');
    }
    const revs = store.listRevisions(project_id, owner_id);
    if (!revs.some((r) => r.revision === target_revision)) {
      throw new V5Error('PROJECT_NOT_FOUND', 'Target revision not found');
    }
    const approval_token = auth.mintApprovalToken({
      owner_id,
      project_id,
      base_revision: expected_revision,
      proposal_fingerprint: `rollback:${target_revision}`,
      action: 'rollback',
      target_revision,
      ttl_seconds: Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)),
    });
    return {
      approval_token,
      action: 'rollback',
      owner_id,
      project_id,
      expected_revision,
      target_revision,
      expires_at: new Date(Date.now() + Math.min(3600, Math.max(60, Number(ttl_seconds) || 900)) * 1000).toISOString(),
    };
  }


  // ---------------- Phase 11G: Universal AI Creative Control Handlers ----------------
  function getCreativeCapabilities() {
    return {
      schema_version: SCHEMA_VERSION,
      layer_types: LAYER_TYPES,
      easings: EASING_TYPES,
      renderers: RENDERER_TYPES,
      transitions: TRANSITION_TYPES,
      blend_modes: BLEND_MODES,
      motion_languages: MOTION_LANGUAGES,
      camera_moves: CAMERA_MOVES,
      procedural_shapes: ['polygon', 'star', 'ring', 'arc', 'wave', 'grid'],
      particle_emitters: ['full_canvas', 'point', 'line', 'box', 'ring'],
      distortion_types: ['none', 'wave', 'ripple', 'turbulence', 'chromatic'],
      text_animation_modes: ['none', 'word', 'character', 'typing', 'kinetic', 'counter', 'word_rise', 'word_pop', 'char_rise', 'char_fade', 'typewriter', 'line_rise', 'line_fade', 'line_mask_reveal', 'tracking_expand', 'path_reveal'],
      reveal_mask_directions: ['up', 'down', 'left', 'right', 'center_split'],
      camera_rigs_3d: ['free', 'dolly', 'truck', 'pedestal', 'orbit', 'track_object'],
      supported_3d_formats: ['obj', 'gltf', 'glb', 'procedural_primitives', 'centrifugal_pump_kit'],
      supported_asset_extensions: ['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.ogg', '.svg', '.ttf', '.otf', '.woff2', '.cube', '.glb', '.gltf', '.obj'],
      objective_qc_checks: ['TEXT_OVERLAP', 'TEXT_OVERFLOW', 'LAYOUT_CLIPPING', 'SAFE_MARGIN', 'LOW_CONTRAST', 'MOBILE_TEXT_TOO_SMALL', 'DEVANAGARI_FONT_FALLBACK_MISSING', 'BLANK_TRANSITION_GAP', 'FRAME_COLLISION', 'DUPLICATE_HANDOFF_OVERLAP', 'UNINTENDED_POSITION_JUMP', 'EXCESSIVE_MOTION_BLUR', 'AUDIO_CLIPPING', 'AV_SYNC_DRIFT', 'MISSING_ASSET', 'UNEXPECTED_RENDERER_FALLBACK'],
      animatable_properties: ANIMATABLE_KEYFRAME_PROPERTIES,
      coordinate_and_timing_rules: COORDINATE_AND_TIMING_RULES,
      audio_sfx_presets: AUDIO_SFX_PRESETS,
      audio_music_beds: AUDIO_MUSIC_BEDS,
      audio_default_ducking: true,
      component_examples: REUSABLE_COMPONENT_EXAMPLES,
      supports_timeline_asset: true,
      supports_chunked_scenes: true,
      supports_render_concat: true,
      capabilities: effectiveCaps,
    };
  }

  function createStoryboard(principal, body) {
    const sbInput = body?.storyboard || body;
    const checked = validateStoryboard(sbInput);
    if (!checked.valid) {
      throw new V5Error('INVALID_SPEC', 'Storyboard validation failed', { details: { issues: checked.issues } });
    }
    const saved = store.saveStoryboard({
      storyboard_id: checked.storyboard.storyboard_id || null,
      owner_id: principal.owner_id,
      project_id: body?.project_id || null,
      creative_direction_id: checked.storyboard.creative_direction_id,
      title: checked.storyboard.brief.title,
      spec: checked.storyboard,
    });
    let compiledProject = null;
    if (body?.compile_timeline) {
      const tl = compileStoryboardToTimeline(saved.spec);
      compiledProject = createProject(principal, { timeline: tl });
    }
    return { ...saved, summary: checked.summary, warnings: checked.issues, compiled_project: compiledProject };
  }

  function getScene(principal, projectId, sceneId) {
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === sceneId);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${sceneId}' not found`);
    return { project_id: p.project_id, revision: p.revision, scene_id: sc.scene_id, layer_ids: (sc.layers || []).map((l) => l.layer_id), scene: sc };
  }

  function getLayer(principal, projectId, sceneId, layerId) {
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === sceneId);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${sceneId}' not found`);
    const ly = (sc.layers || []).find((l) => l.layer_id === layerId);
    if (!ly) throw new V5Error('PROJECT_NOT_FOUND', `Layer '${layerId}' not found`);
    return { project_id: p.project_id, revision: p.revision, scene_id: sceneId, layer_id: layerId, layer: ly };
  }

  function proposeLayerEdit(principal, projectId, body) {
    const { scene_id, layer_id, expected_revision, updates } = body || {};
    if (!scene_id || !layer_id || !updates || typeof updates !== 'object') {
      throw new V5Error('INVALID_INPUT', 'scene_id, layer_id, expected_revision, and updates object are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === scene_id);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${scene_id}' not found`);
    const idx = (sc.layers || []).findIndex((l) => l.layer_id === layer_id);
    if (idx < 0) throw new V5Error('PROJECT_NOT_FOUND', `Layer '${layer_id}' not found`);
    const patch = Object.entries(updates).map(([k, v]) => ({
      op: sc.layers[idx][k] === undefined ? 'add' : 'replace',
      path: `/layers/${idx}/${k}`,
      value: v,
    }));
    return proposeSceneEdit(principal, projectId, { scene_id, expected_revision, patch });
  }

  function proposeKeyframeEdit(principal, projectId, body) {
    const { scene_id, layer_id, property, track, expected_revision, op = 'replace' } = body || {};
    if (!scene_id || !layer_id || !property || !expected_revision) {
      throw new V5Error('INVALID_INPUT', 'scene_id, layer_id, property, and expected_revision are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === scene_id);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${scene_id}' not found`);
    const idx = (sc.layers || []).findIndex((l) => l.layer_id === layer_id);
    if (idx < 0) throw new V5Error('PROJECT_NOT_FOUND', `Layer '${layer_id}' not found`);
    const safeProp = String(property).replace(/~/g, '~0').replace(/\//g, '~1');
    const patchOp = op === 'remove'
      ? { op: 'remove', path: `/layers/${idx}/keyframes/${safeProp}` }
      : { op: sc.layers[idx].keyframes?.[property] ? 'replace' : 'add', path: `/layers/${idx}/keyframes/${safeProp}`, value: track };
    return proposeSceneEdit(principal, projectId, { scene_id, expected_revision, patch: [patchOp] });
  }

  function proposeCameraEdit(principal, projectId, body) {
    const { scene_id, expected_revision, camera_updates } = body || {};
    if (!scene_id || !expected_revision || !camera_updates || typeof camera_updates !== 'object') {
      throw new V5Error('INVALID_INPUT', 'scene_id, expected_revision, and camera_updates object are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    const sc = (p.spec.scenes || []).find((s) => s.scene_id === scene_id);
    if (!sc) throw new V5Error('PROJECT_NOT_FOUND', `Scene '${scene_id}' not found`);
    const patch = Object.entries(camera_updates).map(([k, v]) => ({
      op: sc.camera?.[k] === undefined ? 'add' : 'replace',
      path: `/camera/${k}`,
      value: v,
    }));
    return proposeSceneEdit(principal, projectId, { scene_id, expected_revision, patch });
  }

  function proposeAudioEdit(principal, projectId, body) {
    const { expected_revision, audio_tracks, master_audio } = body || {};
    if (!expected_revision || (audio_tracks === undefined && master_audio === undefined)) {
      throw new V5Error('INVALID_INPUT', 'expected_revision and audio_tracks or master_audio are required');
    }
    const p = store.getProject(projectId, principal.owner_id);
    if (p.revision !== expected_revision) {
      throw new V5Error('STALE_REVISION', `Expected revision '${expected_revision}', current is '${p.revision}'`);
    }
    const candidate = structuredClone(p.spec);
    const diff = [];
    if (audio_tracks !== undefined) {
      diff.push({ op: 'replace', path: '/audio_tracks', before_exists: true, after_exists: true, before_count: (p.spec.audio_tracks || []).length, after_count: Array.isArray(audio_tracks) ? audio_tracks.length : 0 });
      candidate.audio_tracks = audio_tracks;
    }
    if (master_audio !== undefined) {
      diff.push({ op: p.spec.master_audio ? 'replace' : 'add', path: '/master_audio', before_exists: Boolean(p.spec.master_audio), after_exists: true, before: p.spec.master_audio ?? null, after: master_audio });
      candidate.master_audio = master_audio;
    }
    const val = validateTimelineSpec({ schema_version: candidate.schema_version || SCHEMA_VERSION, timeline: candidate }, { requireExistingAssets: false, strictCapabilities: effectiveCaps });
    if (!val.valid) throw new V5Error('INVALID_SPEC', 'Proposed audio edit produces an invalid timeline', { details: { issues: val.issues } });

    const audioReactive = timelineUsesAudioReactive(val.normalized);
    const impact = {
      isolated_safe: true,
      reasons: audioReactive ? ['audio_reactive_layers_present'] : ['audio_only_remux_eligible'],
      affected_scene_ids: audioReactive ? val.normalized.scenes.map((s) => s.scene_id) : [],
      full_timeline: audioReactive,
      invalidates_3d_plate: false,
      invalidates_2d_composite: audioReactive,
      invalidates_audio: true,
      audio_only_remux_eligible: !audioReactive,
      dirty_frame_ranges: [],
    };
    const patch = diff.map((d) => ({ op: d.op, path: d.path, value: d.path === '/audio_tracks' ? audio_tracks : master_audio }));
    const fingerprint = canonicalProposalFingerprint({
      owner_id: principal.owner_id, project_id: p.project_id, base_revision: p.revision, scene_id: '_audio', patch, diff,
    });
    const saved = store.saveProposal({
      owner_id: principal.owner_id, project_id: p.project_id, scene_id: '_audio',
      base_revision: p.revision, patch, diff, impact, candidate_spec: val.normalized, fingerprint,
    });
    return { proposal_token: saved.proposal_token, base_revision: p.revision, scene_id: '_audio', diff, impact, expires_at: saved.expires_at };
  }

  function _canRead(principal) {
    if (!auth?.hasScope || !Array.isArray(principal?.scopes)) return true;
    return auth.hasScope(principal, 'studio:read') || auth.hasScope(principal, 'studio:inspect');
  }
  function _canWrite(principal) {
    if (!auth?.hasScope || !Array.isArray(principal?.scopes)) return true;
    return auth.hasScope(principal, 'studio:write');
  }
  function _canPreview(principal) {
    if (!auth?.hasScope || !Array.isArray(principal?.scopes)) return true;
    return auth.hasScope(principal, 'studio:preview');
  }
  function _canDeliver(principal) {
    if (!auth?.hasScope || !Array.isArray(principal?.scopes)) return true;
    return (
      auth.hasScope(principal, 'studio:write') ||
      auth.hasScope(principal, 'studio:preview') ||
      auth.hasScope(principal, 'studio:delivery')
    );
  }
  function _requireRead(principal) {
    if (!_canRead(principal)) throw new V5Error('FORBIDDEN', 'Credential lacks studio:read or studio:inspect scope');
  }
  function _requireWrite(principal) {
    if (!_canWrite(principal)) throw new V5Error('FORBIDDEN', 'Inspection-only credential lacks studio:write scope');
  }
  function _requirePreview(principal) {
    if (!_canPreview(principal)) throw new V5Error('FORBIDDEN', 'Inspection-only credential lacks studio:preview scope');
  }
  function _requireDeliver(principal) {
    if (!_canDeliver(principal)) throw new V5Error('FORBIDDEN', 'Inspection-only credential lacks delivery link scope');
  }

  function _stripPath(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const { file_path: _fp, output_path: _op, path: _p, ...rest } = obj;
    return rest;
  }

  function _probeMediaQuick(mp4Path) {
    const p = spawnSync(PY_GL_BIN, ['-c', `import json,sys; sys.path.insert(0,${JSON.stringify(path.join(path.dirname(INSPECT_PY)))}); import inspect_media as im; print(json.dumps(im._probe_media(sys.argv[1])))`, mp4Path], { encoding: 'utf8', timeout: 15000 });
    if (p.status !== 0) return null;
    try { return JSON.parse(p.stdout.trim()); } catch { return null; }
  }

  function _findJobMp4(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    if (!job) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
    const arts = store.listJobArtifacts(jobId, principal.owner_id);
    const mp4Art = arts.find((a) => a.kind === 'mp4' && fs.existsSync(a.file_path));
    if (!mp4Art) throw new V5Error('JOB_NOT_FOUND', 'No playable MP4 artifact available for this job');
    return { job, mp4Art };
  }

  function _mintSignedInspectionUrl(ownerId, jobId, artifactId, ttlSeconds = 3600) {
    const { token, expires_at } = auth.mintDeliveryToken({
      owner_id: ownerId,
      job_id: jobId,
      artifact_id: artifactId,
      ttl_seconds: ttlSeconds,
    });
    const base = (publicBaseUrl || '').replace(/\/$/, '');
    return { url: `${base}/v1/delivery/${token}`, expires_at };
  }

  function _validateInspectRangeBody(body) {
    const b = body && typeof body === 'object' ? body : {};
    const hasFrames = b.frames !== undefined && b.frames !== null;
    const hasFrameRange = (b.start_frame !== undefined && b.start_frame !== null) || (b.end_frame !== undefined && b.end_frame !== null);
    const hasSecRange = (b.start_seconds !== undefined && b.start_seconds !== null) || (b.end_seconds !== undefined && b.end_seconds !== null);
    if ([hasFrames, hasFrameRange, hasSecRange].filter(Boolean).length > 1) {
      throw new V5Error('INVALID_INPUT', 'Conflicting selection modes: supply at most one of frames, start_frame/end_frame, or start_seconds/end_seconds');
    }
    if (hasFrames && ((b.step !== undefined && b.step !== null) || (b.sample_count !== undefined && b.sample_count !== null))) {
      throw new V5Error('INVALID_INPUT', 'Conflicting selection modes: frames cannot be combined with step or sample_count');
    }
    if (b.step !== undefined && b.step !== null && b.sample_count !== undefined && b.sample_count !== null) {
      throw new V5Error('INVALID_INPUT', 'Conflicting selection modes: step cannot be combined with sample_count');
    }
    if (b.contact_sheet !== undefined && typeof b.contact_sheet !== 'boolean') {
      throw new V5Error('INVALID_INPUT', 'contact_sheet must be a boolean', { field: 'contact_sheet' });
    }
    if (b.sample_count !== undefined && b.sample_count !== null) {
      if (!Number.isInteger(b.sample_count) || b.sample_count < 1 || b.sample_count > 36) {
        throw new V5Error('INVALID_INPUT', 'sample_count must be an integer between 1 and 36', { field: 'sample_count' });
      }
    }
    if (hasFrames) {
      if (!Array.isArray(b.frames) || b.frames.length < 1 || b.frames.length > 36) {
        throw new V5Error('INVALID_INPUT', 'frames must be an array of 1 to 36 non-negative integers', { field: 'frames' });
      }
      for (const fi of b.frames) {
        if (!Number.isInteger(fi) || fi < 0) {
          throw new V5Error('INVALID_INPUT', 'Each entry in frames must be a non-negative integer', { field: 'frames' });
        }
      }
    }
    if (b.start_frame !== undefined && b.start_frame !== null && (!Number.isInteger(b.start_frame) || b.start_frame < 0)) {
      throw new V5Error('INVALID_INPUT', 'start_frame must be a non-negative integer', { field: 'start_frame' });
    }
    if (b.end_frame !== undefined && b.end_frame !== null && (!Number.isInteger(b.end_frame) || b.end_frame < 0)) {
      throw new V5Error('INVALID_INPUT', 'end_frame must be a non-negative integer', { field: 'end_frame' });
    }
    if (b.start_frame != null && b.end_frame != null && b.end_frame < b.start_frame) {
      throw new V5Error('INVALID_INPUT', 'end_frame must be >= start_frame', { field: 'end_frame' });
    }
    if (b.step !== undefined && b.step !== null && (!Number.isInteger(b.step) || b.step < 1)) {
      throw new V5Error('INVALID_INPUT', 'step must be a positive integer', { field: 'step' });
    }
    if (b.start_seconds !== undefined && b.start_seconds !== null && (typeof b.start_seconds !== 'number' || !Number.isFinite(b.start_seconds) || b.start_seconds < 0)) {
      throw new V5Error('INVALID_INPUT', 'start_seconds must be a non-negative finite number', { field: 'start_seconds' });
    }
    if (b.end_seconds !== undefined && b.end_seconds !== null && (typeof b.end_seconds !== 'number' || !Number.isFinite(b.end_seconds) || b.end_seconds < 0)) {
      throw new V5Error('INVALID_INPUT', 'end_seconds must be a non-negative finite number', { field: 'end_seconds' });
    }
    if (b.start_seconds != null && b.end_seconds != null && b.end_seconds < b.start_seconds) {
      throw new V5Error('INVALID_INPUT', 'end_seconds must be >= start_seconds', { field: 'end_seconds' });
    }
    if (b.include_audio !== undefined && typeof b.include_audio !== 'boolean') {
      throw new V5Error('INVALID_INPUT', 'include_audio must be a boolean', { field: 'include_audio' });
    }
    if (b.include_signed_url !== undefined && typeof b.include_signed_url !== 'boolean') {
      throw new V5Error('INVALID_INPUT', 'include_signed_url must be a boolean', { field: 'include_signed_url' });
    }
    if (b.inspection_bundle !== undefined && typeof b.inspection_bundle !== 'boolean') {
      throw new V5Error('INVALID_INPUT', 'inspection_bundle must be a boolean', { field: 'inspection_bundle' });
    }
    if (b.preview_resolution !== undefined && b.preview_resolution !== null) {
      const pr = String(b.preview_resolution).toLowerCase();
      if (!['source', '1080p', '720p', '480p', '360p'].includes(pr)) {
        throw new V5Error('INVALID_INPUT', 'preview_resolution must be one of source, 1080p, 720p, 480p, 360p', { field: 'preview_resolution' });
      }
    }
    if (b.max_width !== undefined && b.max_width !== null && (!Number.isInteger(b.max_width) || b.max_width < 160 || b.max_width > 2160)) {
      throw new V5Error('INVALID_INPUT', 'max_width must be an integer between 160 and 2160', { field: 'max_width' });
    }
    if (b.clip_duration_seconds !== undefined && b.clip_duration_seconds !== null && (typeof b.clip_duration_seconds !== 'number' || !Number.isFinite(b.clip_duration_seconds) || b.clip_duration_seconds < 0.2 || b.clip_duration_seconds > 10)) {
      throw new V5Error('INVALID_INPUT', 'clip_duration_seconds must be a number between 0.2 and 10', { field: 'clip_duration_seconds' });
    }
    if (b.max_response_bytes !== undefined && b.max_response_bytes !== null && (!Number.isInteger(b.max_response_bytes) || b.max_response_bytes < 65536)) {
      throw new V5Error('INVALID_INPUT', 'max_response_bytes must be an integer >= 65536', { field: 'max_response_bytes' });
    }
    if (b.audio_format !== undefined && b.audio_format !== null && !['mp3', 'wav'].includes(String(b.audio_format).toLowerCase())) {
      throw new V5Error('INVALID_INPUT', 'audio_format must be mp3 or wav', { field: 'audio_format' });
    }
    if (b.highlight_frames !== undefined && b.highlight_frames !== null) {
      if (!Array.isArray(b.highlight_frames) || b.highlight_frames.length > 4 || b.highlight_frames.some((x) => !Number.isInteger(x) || x < 0)) {
        throw new V5Error('INVALID_INPUT', 'highlight_frames must be an array of up to 4 non-negative integers', { field: 'highlight_frames' });
      }
    }
    if (b.transition_frames !== undefined && b.transition_frames !== null) {
      if (!Array.isArray(b.transition_frames) || b.transition_frames.length > 3 || b.transition_frames.some((x) => !Number.isInteger(x) || x < 0)) {
        throw new V5Error('INVALID_INPUT', 'transition_frames must be an array of up to 3 non-negative integers', { field: 'transition_frames' });
      }
    }
    return b;
  }

  function inspectFrame(principal, jobId, body, { defaultIncludeSignedUrl = true, includeMediaBuffer = false } = {}) {
    _requireRead(principal);
    const { job, mp4Art } = _findJobMp4(principal, jobId);
    const includeSignedUrl = body?.include_signed_url !== undefined ? Boolean(body.include_signed_url) : defaultIncludeSignedUrl;
    const outDir = path.join(dataDir, 'inspections', jobId);
    fs.mkdirSync(outDir, { recursive: true });
    const outPng = path.join(outDir, `frame_${Date.now()}_${crypto.randomBytes(2).toString('hex')}.png`);
    const pyArgs = {
      input: mp4Art.file_path,
      output: outPng,
      frame: body?.frame,
      timestamp_seconds: body?.timestamp_seconds,
      ...(body?.preview_resolution ? { preview_resolution: body.preview_resolution } : {}),
      ...(body?.max_width ? { max_width: body.max_width } : {}),
    };
    const proc = spawnSync(PY_GL_BIN, [INSPECT_PY, 'frame', JSON.stringify(pyArgs)], { encoding: 'utf8', timeout: 25000 });
    if (proc.status !== 0) throw new V5Error('INVALID_INPUT', `Frame extraction failed: ${(proc.stderr || proc.stdout).slice(0, 200)}`);
    const rawInfo = JSON.parse(proc.stdout.trim());
    const buf = fs.readFileSync(outPng);
    const art = store.registerInspectionArtifact({
      owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
      kind: 'png_frame', mime_type: 'image/png', file_path: outPng, bytes: buf.length, sha256: rawInfo.metrics.sha256,
    });
    const resUri = jobArtifactUri(jobId, art.artifact_id);
    const artOut = { ...art, resource_uri: resUri };
    if (includeSignedUrl) {
      const signed = _mintSignedInspectionUrl(principal.owner_id, jobId, art.artifact_id, 3600);
      artOut.url = signed.url;
      artOut.expires_at = signed.expires_at;
    }
    const { output_path: _dropPath, ...info } = rawInfo;
    const payload = { job_id: jobId, ...info, artifact: artOut };
    if (includeMediaBuffer) {
      return {
        payload,
        mediaBlocks: [{
          label: `frame_${rawInfo.frame}`,
          kind: 'image',
          rawBytes: buf.length,
          mime_type: 'image/png',
          resource_uri: resUri,
          block: { type: 'image', data: buf.toString('base64'), mimeType: 'image/png' },
        }],
        resourceLinks: [{
          type: 'resource_link',
          uri: resUri,
          name: `frame-${rawInfo.frame}.png`,
          description: `Rendered frame ${rawInfo.frame} (${rawInfo.timecode})`,
          mimeType: 'image/png',
          size: buf.length,
        }],
      };
    }
    return payload;
  }

  function inspectFrameRange(
    principal,
    jobId,
    body,
    {
      includeInlineImage = false,
      defaultIncludeSignedUrl = true,
      forceBundle = false,
      maxEmbeddedVideoBytes = 4 * 1024 * 1024,
      profileCaps = null,
    } = {},
  ) {
    _requireRead(principal);
    const { job, mp4Art } = _findJobMp4(principal, jobId);
    const b = _validateInspectRangeBody(body);
    const includeSignedUrl = b.include_signed_url !== undefined ? Boolean(b.include_signed_url) : defaultIncludeSignedUrl;
    const bundleActive = Boolean(b.inspection_bundle) || Boolean(forceBundle);
    const outDir = path.join(dataDir, 'inspections', jobId, `rng_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);

    // Probe media when building an automatic fallback bundle so we can pick sensible highlights & scene boundaries
    let snapshot = null;
    try {
      snapshot = typeof job.snapshot === 'object' && job.snapshot ? job.snapshot : (job.snapshot_json ? JSON.parse(job.snapshot_json) : null);
      if (!snapshot && job.project_id) {
        snapshot = (job.base_revision && store.getRevisionSpec?.(job.project_id, job.base_revision, principal.owner_id))
          || store.getProject?.(job.project_id, principal.owner_id)?.spec
          || null;
      }
    } catch { snapshot = null; }
    let hlFrames = Array.isArray(b.highlight_frames) ? b.highlight_frames.slice(0, 4) : null;
    let trFrames = Array.isArray(b.transition_frames) ? b.transition_frames.slice(0, 3) : null;
    let quickMeta = null;
    if (bundleActive && (!hlFrames || !trFrames)) {
      quickMeta = _probeMediaQuick(mp4Art.file_path);
      const nb = Math.max(1, Number(quickMeta?.nb_frames || 1));
      const maxIdx = Math.max(0, nb - 1);
      const fpsVal = Number(quickMeta?.fps || 30);
      if (!hlFrames) {
        if (Array.isArray(b.highlight_seconds) && b.highlight_seconds.length) {
          hlFrames = b.highlight_seconds.slice(0, 4).map((s) => Math.max(0, Math.min(maxIdx, Math.round(Number(s) * fpsVal))));
        } else {
          const rf0 = b.start_frame != null ? b.start_frame : (b.start_seconds != null ? Math.round(b.start_seconds * fpsVal) : 0);
          const rf1 = b.end_frame != null ? b.end_frame : (b.end_seconds != null ? Math.round(b.end_seconds * fpsVal) : maxIdx);
          const lo = Math.max(0, Math.min(maxIdx, rf0));
          const hi = Math.max(lo, Math.min(maxIdx, rf1));
          hlFrames = lo === hi ? [lo] : [lo, Math.round((lo + hi) / 2), hi];
        }
      }
      if (!trFrames) {
        if (Array.isArray(b.transition_seconds) && b.transition_seconds.length) {
          trFrames = b.transition_seconds.slice(0, 3).map((s) => Math.max(0, Math.min(maxIdx, Math.round(Number(s) * fpsVal))));
        } else {
          trFrames = computeSceneTransitionFrames(snapshot, maxIdx, 2);
        }
      }
    }

    const wantContactSheet = bundleActive ? (b.contact_sheet !== false) : b.contact_sheet;
    const pyArgs = {
      input: mp4Art.file_path,
      out_dir: outDir,
      include_clip: Boolean(b.include_clip),
      ...(wantContactSheet !== undefined ? { contact_sheet: wantContactSheet } : {}),
      ...(b.sample_count !== undefined ? { sample_count: b.sample_count } : {}),
      ...(b.start_frame !== undefined ? { start_frame: b.start_frame } : {}),
      ...(b.end_frame !== undefined ? { end_frame: b.end_frame } : {}),
      ...(b.step !== undefined ? { step: b.step } : {}),
      ...(b.start_seconds !== undefined ? { start_seconds: b.start_seconds } : {}),
      ...(b.end_seconds !== undefined ? { end_seconds: b.end_seconds } : {}),
      ...(b.frames !== undefined ? { frames: b.frames } : {}),
      ...(b.include_audio !== undefined ? { include_audio: b.include_audio } : {}),
      ...(b.preview_resolution !== undefined ? { preview_resolution: b.preview_resolution } : {}),
      ...(b.max_width !== undefined ? { max_width: b.max_width } : {}),
      ...(b.clip_duration_seconds !== undefined ? { clip_duration_seconds: b.clip_duration_seconds } : {}),
      ...(hlFrames && hlFrames.length ? { highlight_frames: hlFrames } : {}),
      ...(trFrames && trFrames.length ? { transition_frames: trFrames } : {}),
    };
    const proc = spawnSync(PY_GL_BIN, [INSPECT_PY, 'range', JSON.stringify(pyArgs)], { encoding: 'utf8', timeout: 120000 });
    if (proc.status !== 0) {
      const errTxt = (proc.stderr || proc.stdout || '').trim();
      const tail = errTxt.split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'unknown';
      throw new V5Error('INVALID_INPUT', `Range extraction failed: ${tail.slice(0, 260)}`);
    }
    const rawInfo = JSON.parse(proc.stdout.trim());

    const mediaBlocks = [];
    const resourceLinks = [];

    let sheetArt = null;
    let contactSheet = null;
    let inlineImage = null;
    if (rawInfo.sheet_path && fs.existsSync(rawInfo.sheet_path)) {
      const sheetBuf = fs.readFileSync(rawInfo.sheet_path);
      const sheetSha = crypto.createHash('sha256').update(sheetBuf).digest('hex');
      sheetArt = store.registerInspectionArtifact({
        owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
        kind: 'contact_sheet', mime_type: 'image/png', file_path: rawInfo.sheet_path, bytes: sheetBuf.length,
        sha256: sheetSha,
      });
      const sheetUri = jobArtifactUri(jobId, sheetArt.artifact_id);
      const csm = rawInfo.contact_sheet_meta || {};
      contactSheet = {
        artifact_id: sheetArt.artifact_id,
        resource_uri: sheetUri,
        mime_type: 'image/png',
        bytes: sheetBuf.length,
        sha256: sheetSha,
        width: csm.width ?? null,
        height: csm.height ?? null,
        grid: csm.grid ?? null,
        fps: csm.fps ?? {
          rational: rawInfo.media?.fps_rational ?? null,
          value: rawInfo.media?.fps ?? null,
          is_vfr: Boolean(rawInfo.media?.is_vfr),
          timestamp_source: rawInfo.media?.timestamp_source ?? 'rational_fps',
        },
        frame_indices: csm.frame_indices ?? rawInfo.frames?.map((f) => f.frame) ?? [],
        timestamps: csm.timestamps ?? rawInfo.frames?.map((f) => f.timecode) ?? [],
        timestamp_seconds: csm.timestamp_seconds ?? rawInfo.frames?.map((f) => f.timestamp_seconds) ?? [],
      };
      if (includeSignedUrl) {
        const signedSheet = _mintSignedInspectionUrl(principal.owner_id, jobId, sheetArt.artifact_id, 3600);
        contactSheet.url = signedSheet.url;
        contactSheet.expires_at = signedSheet.expires_at;
      }
      if (includeInlineImage && sheetBuf.length <= 4 * 1024 * 1024) {
        inlineImage = { type: 'image', data: sheetBuf.toString('base64'), mimeType: 'image/png' };
      }
      mediaBlocks.push({
        label: 'contact_sheet',
        kind: 'image',
        rawBytes: sheetBuf.length,
        mime_type: 'image/png',
        resource_uri: sheetUri,
        block: { type: 'image', data: sheetBuf.toString('base64'), mimeType: 'image/png' },
      });
      resourceLinks.push({
        type: 'resource_link',
        uri: sheetUri,
        name: `contact-sheet-${jobId}.png`,
        description: `Labeled contact sheet (${contactSheet.frame_indices.length} frames)`,
        mimeType: 'image/png',
        size: sheetBuf.length,
      });
    }

    let clipArt = null;
    let clipObj = null;
    if (rawInfo.clip_path && fs.existsSync(rawInfo.clip_path)) {
      const cb = fs.readFileSync(rawInfo.clip_path);
      const clipSha = crypto.createHash('sha256').update(cb).digest('hex');
      clipArt = store.registerInspectionArtifact({
        owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
        kind: 'mp4_clip', mime_type: 'video/mp4', file_path: rawInfo.clip_path, bytes: cb.length,
        sha256: clipSha,
      });
      const clipUri = jobArtifactUri(jobId, clipArt.artifact_id);
      const cm = rawInfo.clip_meta || {};
      clipObj = {
        artifact_id: clipArt.artifact_id,
        resource_uri: clipUri,
        mime_type: 'video/mp4',
        bytes: cb.length,
        sha256: clipSha,
        include_audio: Boolean(cm.include_audio),
        has_audio: Boolean(cm.has_audio),
        start_seconds: cm.start_seconds ?? null,
        duration_seconds: cm.duration_seconds ?? null,
      };
      if (includeSignedUrl) {
        const signedClip = _mintSignedInspectionUrl(principal.owner_id, jobId, clipArt.artifact_id, 3600);
        clipObj.url = signedClip.url;
        clipObj.expires_at = signedClip.expires_at;
      }
      mediaBlocks.push({
        label: 'range_clip',
        kind: 'embedded_video',
        rawBytes: cb.length,
        mime_type: 'video/mp4',
        resource_uri: clipUri,
        block: {
          type: 'resource',
          resource: { uri: clipUri, mimeType: 'video/mp4', blob: cb.toString('base64') },
        },
      });
      resourceLinks.push({
        type: 'resource_link',
        uri: clipUri,
        name: `clip-${jobId}.mp4`,
        description: `Motion clip ${clipObj.start_seconds ?? 0}s (+${clipObj.duration_seconds ?? 0}s)${clipObj.has_audio ? ' with audio' : ''}`,
        mimeType: 'video/mp4',
        size: cb.length,
      });
    }

    let transitionStrip = null;
    if (rawInfo.transition_strip_path && fs.existsSync(rawInfo.transition_strip_path)) {
      const tb = fs.readFileSync(rawInfo.transition_strip_path);
      const tSha = crypto.createHash('sha256').update(tb).digest('hex');
      const tArt = store.registerInspectionArtifact({
        owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
        kind: 'transition_strip', mime_type: 'image/png', file_path: rawInfo.transition_strip_path, bytes: tb.length,
        sha256: tSha,
      });
      const tUri = jobArtifactUri(jobId, tArt.artifact_id);
      const tsm = rawInfo.transition_strip_meta || {};
      transitionStrip = {
        artifact_id: tArt.artifact_id,
        resource_uri: tUri,
        mime_type: 'image/png',
        bytes: tb.length,
        sha256: tSha,
        width: tsm.width ?? null,
        height: tsm.height ?? null,
        center_frames: tsm.center_frames ?? [],
        frame_indices: tsm.frame_indices ?? [],
        timestamps: tsm.timestamps ?? [],
      };
      if (includeSignedUrl) {
        const signedT = _mintSignedInspectionUrl(principal.owner_id, jobId, tArt.artifact_id, 3600);
        transitionStrip.url = signedT.url;
        transitionStrip.expires_at = signedT.expires_at;
      }
      mediaBlocks.push({
        label: 'transition_strip',
        kind: 'image',
        rawBytes: tb.length,
        mime_type: 'image/png',
        resource_uri: tUri,
        block: { type: 'image', data: tb.toString('base64'), mimeType: 'image/png' },
      });
      resourceLinks.push({
        type: 'resource_link',
        uri: tUri,
        name: `transition-strip-${jobId}.png`,
        description: `Transition motion sequence strip (${transitionStrip.frame_indices.length} frames)`,
        mimeType: 'image/png',
        size: tb.length,
      });
    }

    const highlightFramesOut = [];
    if (Array.isArray(rawInfo.highlight_paths)) {
      for (const h of rawInfo.highlight_paths) {
        if (!h?.path || !fs.existsSync(h.path)) continue;
        const hb = fs.readFileSync(h.path);
        const hSha = h.sha256 || crypto.createHash('sha256').update(hb).digest('hex');
        const hArt = store.registerInspectionArtifact({
          owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
          kind: 'png_highlight', mime_type: 'image/png', file_path: h.path, bytes: hb.length, sha256: hSha,
        });
        const hUri = jobArtifactUri(jobId, hArt.artifact_id);
        const hObj = {
          artifact_id: hArt.artifact_id,
          resource_uri: hUri,
          frame: h.frame,
          timestamp_seconds: h.timestamp_seconds,
          timecode: h.timecode,
          width: h.width,
          height: h.height,
          bytes: hb.length,
          sha256: hSha,
        };
        if (includeSignedUrl) {
          const sh = _mintSignedInspectionUrl(principal.owner_id, jobId, hArt.artifact_id, 3600);
          hObj.url = sh.url;
          hObj.expires_at = sh.expires_at;
        }
        highlightFramesOut.push(hObj);
        mediaBlocks.push({
          label: `highlight_frame_${h.frame}`,
          kind: 'image',
          rawBytes: hb.length,
          mime_type: 'image/png',
          resource_uri: hUri,
          block: { type: 'image', data: hb.toString('base64'), mimeType: 'image/png' },
        });
      }
    }

    let audioPreviewOut = null;
    let qcReportOut = null;
    if (bundleActive) {
      const aStart = b.audio_start_seconds !== undefined ? b.audio_start_seconds : (b.start_seconds ?? 0);
      const aDur = b.audio_duration_seconds !== undefined ? b.audio_duration_seconds : 5;
      const aFmt = b.audio_format || 'mp3';
      try {
        const aRes = getAudioPreview(principal, jobId, {
          start_seconds: aStart,
          duration_seconds: aDur,
          audio_format: aFmt,
          include_signed_url: includeSignedUrl,
        }, { defaultIncludeSignedUrl: includeSignedUrl, includeMediaBuffer: true });
        audioPreviewOut = aRes.payload;
        if (Array.isArray(aRes.mediaBlocks) && aRes.mediaBlocks.length) {
          mediaBlocks.splice(Math.min(2, mediaBlocks.length), 0, ...aRes.mediaBlocks);
        }
        if (Array.isArray(aRes.resourceLinks)) resourceLinks.push(...aRes.resourceLinks);
      } catch (ae) {
        audioPreviewOut = { error: String(ae?.message || ae) };
      }
      try {
        qcReportOut = getQualityReport(principal, jobId);
      } catch (qe) {
        qcReportOut = { error: String(qe?.message || qe) };
      }
    }

    const sheetArtOut = sheetArt ? {
      ...sheetArt,
      resource_uri: contactSheet?.resource_uri,
      ...(includeSignedUrl ? { url: contactSheet?.url, expires_at: contactSheet?.expires_at } : {}),
    } : null;
    const clipArtOut = clipArt ? {
      ...clipArt,
      resource_uri: clipObj?.resource_uri,
      ...(includeSignedUrl ? { url: clipObj?.url, expires_at: clipObj?.expires_at } : {}),
    } : null;

    // Never expose internal filesystem paths
    const payload = {
      job_id: jobId,
      inspection_bundle: bundleActive,
      start_frame: rawInfo.start_frame,
      end_frame: rawInfo.end_frame,
      sampled_count: rawInfo.sampled_count,
      frames: rawInfo.frames,
      media: rawInfo.media,
      sheet_artifact: sheetArtOut,
      clip_artifact: clipArtOut,
      contact_sheet: contactSheet,
      clip: clipObj,
      ...(transitionStrip ? { transition_strip: transitionStrip } : {}),
      ...(highlightFramesOut.length ? { highlight_frames: highlightFramesOut } : {}),
      ...(audioPreviewOut ? { audio_preview: audioPreviewOut } : {}),
      ...(qcReportOut ? { quality_report: qcReportOut } : {}),
    };
    if (includeInlineImage || profileCaps) {
      return { payload, inlineImage, mediaBlocks, resourceLinks };
    }
    return payload;
  }

  function getAudioPreview(principal, jobId, body, { defaultIncludeSignedUrl = true, includeMediaBuffer = false } = {}) {
    _requireRead(principal);
    const { job, mp4Art } = _findJobMp4(principal, jobId);
    const includeSignedUrl = body?.include_signed_url !== undefined ? Boolean(body.include_signed_url) : defaultIncludeSignedUrl;
    const fmt = String(body?.audio_format || body?.format || 'mp3').toLowerCase() === 'wav' ? 'wav' : 'mp3';
    const mime = fmt === 'wav' ? 'audio/wav' : 'audio/mpeg';
    const outDir = path.join(dataDir, 'inspections', jobId);
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `audio_${Date.now()}_${crypto.randomBytes(2).toString('hex')}.${fmt}`);
    const proc = spawnSync(PY_GL_BIN, [INSPECT_PY, 'audio', JSON.stringify({
      input: mp4Art.file_path,
      output: outFile,
      start_seconds: body?.start_seconds ?? 0,
      duration_seconds: body?.duration_seconds ?? 5,
      audio_format: fmt,
    })], { encoding: 'utf8', timeout: 25000 });
    if (proc.status !== 0) throw new V5Error('INVALID_INPUT', `Audio preview failed: ${(proc.stderr || proc.stdout).slice(0, 200)}`);
    const rawInfo = JSON.parse(proc.stdout.trim());
    let art = null;
    let ab = null;
    const mediaBlocks = [];
    const resourceLinks = [];
    if (rawInfo.output_path && fs.existsSync(rawInfo.output_path)) {
      ab = fs.readFileSync(rawInfo.output_path);
      const saved = store.registerInspectionArtifact({
        owner_id: principal.owner_id, job_id: jobId, project_id: job.project_id,
        kind: 'audio_preview', mime_type: mime, file_path: rawInfo.output_path, bytes: ab.length,
        sha256: crypto.createHash('sha256').update(ab).digest('hex'),
      });
      const aUri = jobArtifactUri(jobId, saved.artifact_id);
      art = { ...saved, resource_uri: aUri };
      if (includeSignedUrl) {
        const signed = _mintSignedInspectionUrl(principal.owner_id, jobId, saved.artifact_id, 3600);
        art.url = signed.url;
        art.expires_at = signed.expires_at;
      }
      mediaBlocks.push({
        label: 'audio_preview',
        kind: 'audio',
        rawBytes: ab.length,
        mime_type: mime,
        resource_uri: aUri,
        block: { type: 'audio', data: ab.toString('base64'), mimeType: mime },
      });
      resourceLinks.push({
        type: 'resource_link',
        uri: aUri,
        name: `audio-${jobId}.${fmt}`,
        description: `Audio preview ${rawInfo.start_seconds ?? 0}s (+${rawInfo.duration_seconds ?? 0}s, ${fmt})`,
        mimeType: mime,
        size: ab.length,
      });
    }
    const { output_path: _dropPath, ...info } = rawInfo;
    const payload = { job_id: jobId, ...info, artifact: art };
    if (includeMediaBuffer) {
      return { payload, mediaBlocks, resourceLinks };
    }
    return payload;
  }

  function getQualityReport(principal, jobId) {
    const job = store.getRenderJobReadOnly(jobId, principal.owner_id);
    if (!job) throw new V5Error('JOB_NOT_FOUND', 'Render job not found');
    const p = store.getProject(job.project_id, principal.owner_id);
    const arts = store.listJobArtifacts(jobId, principal.owner_id);
    const qcArt = arts.find((a) => a.kind === 'qc_report');
    const currentPass = store.getPolishPassCount(principal.owner_id, p.project_id);
    const maxPolishPasses = p.spec?.budgets?.max_polish_passes ?? 2;
    return buildQualityReport({
      job,
      qcReportPath: qcArt?.file_path || null,
      pixelAuditPath: qcArt?.file_path ? path.join(path.dirname(qcArt.file_path), 'pixel_audit.json') : null,
      timeline: p.spec,
      assetService,
      ownerId: principal.owner_id,
      currentPass,
      maxPolishPasses,
    });
  }

  function compareRevisions(principal, projectId, body) {
    const { from_revision, to_revision } = body || {};
    const p = store.getProject(projectId, principal.owner_id);
    const revs = store.listRevisions(projectId, principal.owner_id);
    const rA = revs.find((r) => r.revision === from_revision);
    const rB = revs.find((r) => r.revision === to_revision);
    if (!rA || !rB) throw new V5Error('PROJECT_NOT_FOUND', 'Requested revision not found');
    const sA = store.getRevisionSpec(projectId, from_revision, principal.owner_id) || p.spec;
    const sB = store.getRevisionSpec(projectId, to_revision, principal.owner_id) || p.spec;
    const scenesA = new Map((sA.scenes || []).map((s) => [s.scene_id, s]));
    const scenesB = new Map((sB.scenes || []).map((s) => [s.scene_id, s]));
    const changedScenes = [];
    for (const sid of new Set([...scenesA.keys(), ...scenesB.keys()])) {
      if (JSON.stringify(scenesA.get(sid)) !== JSON.stringify(scenesB.get(sid))) changedScenes.push(sid);
    }
    return {
      project_id: projectId,
      from_revision,
      to_revision,
      changed_scene_ids: changedScenes,
      audio_changed: JSON.stringify(sA.audio_tracks || []) !== JSON.stringify(sB.audio_tracks || []) || JSON.stringify(sA.master_audio || null) !== JSON.stringify(sB.master_audio || null),
      metadata_changed: JSON.stringify({ w: sA.width, h: sA.height, fps: sA.fps, title: sA.title }) !== JSON.stringify({ w: sB.width, h: sB.height, fps: sB.fps, title: sB.title }),
    };
  }

  async function handleHttp(req, res, pathname) {
    const requestId = req.headers['x-request-id'] ? String(req.headers['x-request-id']) : `req_${crypto.randomBytes(6).toString('hex')}`;
    try {
      // Public read-only V5 health check (never wakes renderer or GPU)
      if (pathname === '/v1/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          service: 'video-studio-v5',
          schema_version: SCHEMA_VERSION,
          v5_enabled: true,
          uptime_seconds: Number(process.uptime().toFixed(2)),
        });
        return true;
      }

      let m;
      // Signed still PNG delivery (uses expiring HMAC token, no API key required on URL)
      if ((m = pathname.match(/^\/v1\/stills\/([^/]+)$/)) && req.method === 'GET') {
        const claims = auth.verifyDeliveryToken(m[1]);
        const safeStill = path.basename(String(claims.job_id || ''));
        if (!/^stl_[a-f0-9]+$/.test(safeStill)) throw new V5Error('UNAUTHENTICATED', 'Invalid still token');
        const fp = path.join(dataDir, 'stills', safeStill, 'still.png');
        if (!fs.existsSync(fp)) throw new V5Error('JOB_NOT_FOUND', 'Still PNG expired or missing');
        const sz = fs.statSync(fp).size;
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': sz, 'content-disposition': `inline; filename="${safeStill}.png"` });
        fs.createReadStream(fp).pipe(res);
        return true;
      }

      // Signed delivery download (uses expiring single-artifact token, no API key required on signed URL)
      if ((m = pathname.match(/^\/v1\/delivery\/([^/]+)$/)) && req.method === 'GET') {
        const claims = auth.verifyDeliveryToken(m[1]);
        const art = store.getArtifact(claims.artifact_id, claims.owner_id, claims.job_id);
        if (!fs.existsSync(art.file_path)) throw new V5Error('JOB_NOT_FOUND', 'Artifact file missing');
        res.writeHead(200, {
          'content-type': art.mime_type,
          'content-length': art.bytes,
          'content-disposition': `inline; filename="${art.artifact_id}"`,
          'x-artifact-sha256': art.sha256,
        });
        fs.createReadStream(art.file_path).pipe(res);
        return true;
      }

      // One-click owner approval browser endpoint (HMAC-signed token + CSRF confirmation, no issuer secret exposed)
      if ((m = pathname.match(/^\/v1\/approvals\/click\/([^/]+)$/)) && req.method === 'GET') {
        const claims = auth.verifyClickApprovalToken(decodeURIComponent(m[1]));
        const reqRow = store.getApprovalRequest(claims.request_id);
        if (!reqRow || reqRow.owner_id !== claims.owner_id) {
          throw new V5Error('PROJECT_NOT_FOUND', 'Approval request not found');
        }
        const expired = Date.parse(reqRow.expires_at) <= Date.now();
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>Video Studio Approval</title></head><body style="font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0;padding:40px;max-width:600px;margin:auto">` +
          `<h2>Approve Studio Action</h2>` +
          `<p><strong>Request:</strong> ${reqRow.approval_request_id}</p>` +
          `<p><strong>Action:</strong> ${reqRow.action} (${reqRow.mode}, GPU ${reqRow.gpu})</p>` +
          `<p><strong>Project:</strong> ${reqRow.project_id} @ ${reqRow.base_revision}</p>` +
          `<p><strong>Status:</strong> ${expired ? 'expired' : reqRow.status}</p>` +
          (reqRow.status === 'pending' && !expired
            ? `<form method="POST"><input type="hidden" name="csrf" value="${claims.csrf}"><button type="submit" style="background:#10b981;color:#fff;border:0;padding:12px 24px;font-size:16px;border-radius:8px;cursor:pointer">Approve Now</button></form>`
            : `<p>No further action required.</p>`) +
          `</body></html>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return true;
      }
      if ((m = pathname.match(/^\/v1\/approvals\/click\/([^/]+)$/)) && req.method === 'POST') {
        const raw = await readRawBody(req);
        let csrf = null;
        if (String(req.headers['content-type'] || '').includes('application/json')) {
          csrf = parseJsonBody(raw)?.csrf || null;
        } else {
          csrf = new URLSearchParams(raw.toString('utf8')).get('csrf');
        }
        const out = approveClickToken(decodeURIComponent(m[1]), { csrf });
        if (String(req.headers.accept || '').includes('text/html')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0b1220;color:#e2e8f0;padding:40px;max-width:600px;margin:auto"><h2>Approved</h2><p>Request ${out.approval_request_id} is now <strong>${out.status}</strong>. You may return to your AI chat.</p></body></html>`);
        } else {
          sendJson(res, 200, out);
        }
        return true;
      }

      // Worker HMAC-authenticated callback endpoint
      if ((m = pathname.match(/^\/v1\/internal\/render-jobs\/([^/]+)\/callback$/)) && req.method === 'POST') {
        const raw = await readRawBody(req);
        auth.verifyCallbackSignature(raw, req.headers['x-studio-callback-timestamp'], req.headers['x-studio-callback-signature']);
        const b = parseJsonBody(raw);
        const committed = store.commitJobResultAtomic({
          job_id: m[1],
          claim_nonce: b.claim_nonce || null,
          status: b.status || 'failed',
          actual_renderer: b.actual_renderer || null,
          renderer_version: b.renderer_version || null,
          gpu_device: b.gpu_device || null,
          acceleration_backend: b.acceleration_backend || null,
          duration_seconds: b.duration_seconds ?? null,
          warnings: b.warnings || [],
          artifacts: b.artifacts || [],
          error: b.error || null,
          metrics: b.metrics || {},
        });
        sendJson(res, 200, renderJobPublicView(committed));
        return true;
      }

      // All public /v1/* endpoints require verified server-side credentials
      const isStatusPoll = /^\/v1\/render-jobs\/[^/]+$/.test(pathname) && req.method === 'GET';
      // Phase 5 — Separate Approval Authority endpoints (reject ordinary MCP keys with 403 APPROVAL_REQUIRED)
      if (pathname === '/v1/approvals/scene-edit' && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueSceneEditApproval(b));
        return true;
      }
      if (pathname === '/v1/approvals/full-preview' && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueFullPreviewApproval(b));
        return true;
      }
      if (pathname === '/v1/approvals/rollback' && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueRollbackApproval(b));
        return true;
      }
      if (pathname === '/v1/approvals/timeline-replace' && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueTimelineReplaceApproval(b));
        return true;
      }
      if (pathname === '/v1/approvals/project-render' && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueProjectRenderApproval(b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/approvals\/requests\/([^/]+):approve$/)) && req.method === 'POST') {
        auth.requireApprovalIssuer(req);
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, approveRenderRequest(decodeURIComponent(m[1]), b));
        return true;
      }

      const principal = auth.authenticateRequest(req, { skipRateLimit: false });
      // Prevent the dedicated approval issuer credential from acting as a project owner on MCP/data routes
      if (principal.is_approval_issuer) {
        throw new V5Error('APPROVAL_REQUIRED', 'Approval issuer credential is restricted to /v1/approvals/* endpoints');
      }

      // Least-privilege scope enforcement on REST endpoints
      const isPublicMeta = pathname === '/v1/guide' || pathname === '/v1/recipes' || pathname === '/v1/openapi.json' || pathname === '/v1/timeline-schema' || pathname === '/v1/creative/capabilities' || pathname === '/v1/gpu/status' || pathname === '/v1/render/capabilities' || pathname === '/v1/worker/status' || pathname === '/v1/cache/status';
      const isRenderDispatch = req.method === 'POST' && (
        /^\/v1\/projects\/[^/]+\/renders$/.test(pathname) ||
        /^\/v1\/projects\/[^/]+\/scene-previews$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/cancel$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/resume$/.test(pathname)
      );
      const isDeliveryMint = req.method === 'POST' && /^\/v1\/render-jobs\/[^/]+\/delivery$/.test(pathname);
      const isReadOnlyPost = req.method === 'POST' && (
        /^\/v1\/projects\/[^/]+\/scenes\/[^/]+\/still$/.test(pathname) ||
        pathname === '/v1/timelines:validate' ||
        pathname === '/v1/storyboards:validate' ||
        pathname === '/v1/render/estimate-cost' ||
        /^\/v1\/projects\/[^/]+\/revisions:compare$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/compare$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/inspect-frame$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/inspect-range$/.test(pathname) ||
        /^\/v1\/render-jobs\/[^/]+\/audio-preview$/.test(pathname)
      );
      if (isRenderDispatch) {
        _requirePreview(principal);
      } else if (isDeliveryMint) {
        _requireDeliver(principal);
      } else if (req.method === 'POST' && !isReadOnlyPost) {
        _requireWrite(principal);
      } else if (!isPublicMeta) {
        _requireRead(principal);
      }

      if (pathname === '/v1/openapi.json' && req.method === 'GET') {
        const oaPath = new URL('../../docs/v5/openapi-v5.json', import.meta.url);
        if (fs.existsSync(oaPath)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(fs.readFileSync(oaPath, 'utf8'));
        } else {
          sendJson(res, 404, { error: { code: 'JOB_NOT_FOUND', message: 'OpenAPI spec not found' } });
        }
        return true;
      }
      if (pathname === '/v1/guide' && req.method === 'GET') {
        sendJson(res, 200, startHere());
        return true;
      }
      if (pathname === '/v1/recipes' && req.method === 'GET') {
        const u = new URL(req.url || pathname, 'http://local');
        sendJson(res, 200, getRecipes({ recipe: u.searchParams.get('recipe'), example: u.searchParams.get('example') }));
        return true;
      }
      if (pathname === '/v1/timeline-schema' && req.method === 'GET') {
        const u = new URL(req.url || pathname, 'http://local');
        sendJson(res, 200, getTimelineSchema({ section: u.searchParams.get('section') }));
        return true;
      }
      if (pathname === '/v1/timelines:validate' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, validateTimeline(b, principal));
        return true;
      }
      if (pathname === '/v1/render-jobs:concat' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 201, concatRenders(principal, b));
        return true;
      }
      if (pathname === '/v1/approvals/requests' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 201, createOwnerApprovalRequest(principal, b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/approvals\/requests\/([^/]+)$/)) && req.method === 'GET') {
        sendJson(res, 200, getOwnerApprovalRequest(principal, decodeURIComponent(m[1])));
        return true;
      }
      if (pathname === '/v1/projects:from-asset' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        if (!b.timeline_asset) throw new V5Error('INVALID_INPUT', 'timeline_asset is required');
        sendJson(res, 201, createProject(principal, { timeline_asset: b.timeline_asset, schema_version: b.schema_version }));
        return true;
      }
      if (pathname === '/v1/projects' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req, 15e6));
        sendJson(res, 201, createProject(principal, b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)$/)) && req.method === 'GET') {
        sendJson(res, 200, getProject(principal, decodeURIComponent(m[1])));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/revisions$/)) && req.method === 'GET') {
        sendJson(res, 200, { project_id: decodeURIComponent(m[1]), revisions: store.listRevisions(decodeURIComponent(m[1]), principal.owner_id) });
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scenes\/([^/]+)\/still$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        const { payload } = renderStill(principal, decodeURIComponent(m[1]), { ...b, scene_id: decodeURIComponent(m[2]) });
        sendJson(res, 200, payload);
        return true;
      }
            if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scenes:append$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req, 15e6));
        sendJson(res, 200, appendScenes(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scenes\/([^/]+)$/)) && req.method === 'PUT') {
        _requireWrite(principal);
        const b = parseJsonBody(await readRawBody(req, 8e6));
        sendJson(res, 200, replaceScene(principal, decodeURIComponent(m[1]), decodeURIComponent(m[2]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/timeline:replace$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req, 15e6));
        sendJson(res, 200, replaceProjectTimeline(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/render-approvals:request$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 201, requestRenderApproval(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/renders$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        const outR = renderProject(principal, decodeURIComponent(m[1]), b, { idempotencyKey: req.headers['idempotency-key'] || null, approvalTokenHeader: req.headers['x-studio-approval-token'] || req.headers['x-studio-full-preview-token'] || null });
        sendJson(res, 202, outR);
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/rollback$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        const approvalToken = req.headers['x-studio-approval-token'] ? String(req.headers['x-studio-approval-token']) : (typeof b.approval_token === 'string' ? b.approval_token : null);
        sendJson(res, 200, rollbackProject(principal, decodeURIComponent(m[1]), b, { approvalToken }));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scene-edits:propose$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, proposeSceneEdit(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scene-previews$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null;
        const fullPreviewToken = req.headers['x-studio-full-preview-token'] ? String(req.headers['x-studio-full-preview-token']) : null;
        sendJson(res, 202, renderScenePreview(principal, decodeURIComponent(m[1]), b, { idempotencyKey, fullPreviewToken }));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scene-edits:apply$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        const approvalToken = req.headers['x-studio-approval-token'] ? String(req.headers['x-studio-approval-token']) : null;
        sendJson(res, 200, applySceneEdit(principal, decodeURIComponent(m[1]), b, { approvalToken }));
        return true;
      }
      if (isStatusPoll) {
        const jobId = decodeURIComponent(pathname.split('/')[3]);
        const { view, retryAfter } = getRenderResult(principal, jobId);
        const hdrs = retryAfter != null ? { 'retry-after': String(retryAfter) } : {};
        sendJson(res, 200, view, hdrs);
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/delivery$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, issueResultLink(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      // Phase 4 — 11 Control, Telemetry, Cancel, Resume, Inspection & Cache Endpoints
      if (pathname === '/v1/gpu/status' && req.method === 'GET') {
        sendJson(res, 200, getGpuStatus());
        return true;
      }
      if (pathname === '/v1/render/capabilities' && req.method === 'GET') {
        sendJson(res, 200, getRenderCapabilities());
        return true;
      }
      if (pathname === '/v1/worker/status' && req.method === 'GET') {
        sendJson(res, 200, getWorkerStatus());
        return true;
      }
      if (pathname === '/v1/render/estimate-cost' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, estimateCost(principal, b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/progress$/)) && req.method === 'GET') {
        const { view, retryAfter } = getRenderProgress(principal, decodeURIComponent(m[1]));
        const hdrs = retryAfter != null ? { 'retry-after': String(retryAfter) } : {};
        sendJson(res, 200, view, hdrs);
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/cancel$/)) && req.method === 'POST') {
        sendJson(res, 200, cancelRender(principal, decodeURIComponent(m[1])));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/resume$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 202, resumeRender(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/frames$/)) && req.method === 'GET') {
        sendJson(res, 200, inspectRenderFrames(principal, decodeURIComponent(m[1])));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/compare$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, compareRenderFrames(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/metrics$/)) && req.method === 'GET') {
        sendJson(res, 200, getRenderMetrics(principal, decodeURIComponent(m[1])));
        return true;
      }
      if (pathname === '/v1/cache/status' && req.method === 'GET') {
        sendJson(res, 200, getCacheStatus());
        return true;
      }
      // Phase 11G — Universal AI Creative Control Routes
      if (pathname === '/v1/creative/capabilities' && req.method === 'GET') {
        sendJson(res, 200, getCreativeCapabilities());
        return true;
      }
      if (pathname === '/v1/storyboards' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 201, createStoryboard(principal, b));
        return true;
      }
      if (pathname === '/v1/storyboards' && req.method === 'GET') {
        sendJson(res, 200, { storyboards: store.listStoryboards(principal.owner_id) });
        return true;
      }
      if (pathname === '/v1/storyboards:validate' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, validateStoryboard(b?.storyboard || b));
        return true;
      }
      if (pathname === '/v1/assets' && req.method === 'GET') {
        const u = new URL(req.url || pathname, 'http://local');
        sendJson(res, 200, assetService.getAssetCatalog(principal.owner_id, { kind: u.searchParams.get('kind'), query: u.searchParams.get('query'), tag: u.searchParams.get('tag'), include_library: u.searchParams.get('include_library') !== 'false' }));
        return true;
      }
      if (pathname === '/v1/assets' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req, 70e6));
        sendJson(res, 201, assetService.registerAsset(principal.owner_id, b));
        return true;
      }
      if (pathname === '/v1/references:analyze' && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, assetService.analyzeReference(principal.owner_id, b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scenes\/([^/]+)\/layers\/([^/]+)$/)) && req.method === 'GET') {
        sendJson(res, 200, getLayer(principal, decodeURIComponent(m[1]), decodeURIComponent(m[2]), decodeURIComponent(m[3])));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/scenes\/([^/]+)$/)) && req.method === 'GET') {
        sendJson(res, 200, getScene(principal, decodeURIComponent(m[1]), decodeURIComponent(m[2])));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/layer-edits:propose$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, proposeLayerEdit(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/keyframe-edits:propose$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, proposeKeyframeEdit(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/camera-edits:propose$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, proposeCameraEdit(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/audio-edits:propose$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, proposeAudioEdit(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/projects\/([^/]+)\/revisions:compare$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, compareRevisions(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/inspect-frame$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, inspectFrame(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/inspect-range$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, inspectFrameRange(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/audio-preview$/)) && req.method === 'POST') {
        const b = parseJsonBody(await readRawBody(req));
        sendJson(res, 200, getAudioPreview(principal, decodeURIComponent(m[1]), b));
        return true;
      }
      if ((m = pathname.match(/^\/v1\/render-jobs\/([^/]+)\/quality-report$/)) && req.method === 'GET') {
        sendJson(res, 200, getQualityReport(principal, decodeURIComponent(m[1])));
        return true;
      }
      return false;
    } catch (err) {
      sendV5Error(res, err, requestId);
      return true;
    }
  }

  function registerMcpTools(mcpServer, principal, mcpCtx = {}) {
    const canWrite = _canWrite(principal);
    const canPreview = _canPreview(principal);
    const canDeliver = _canDeliver(principal);
    const out = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });
    const fail = (e) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: e?.code || 'INVALID_INPUT', message: String(e?.message || e), ...(e?.details?.fix_hint ? { hint: e.details.fix_hint } : {}) } }) }] });

    const clientProfileEnum = z.enum(['auto', 'gemini', 'claude', 'chatgpt', 'raw_mcp', 'links_only']).optional();
    const previewResEnum = z.enum(['source', '1080p', '720p', '480p', '360p']).optional();

    // Read-only / inspection tools (available to both full and inspection-only credentials)
    mcpServer.tool('start_here', 'START HERE: Short routing guide showing which tools to use for V5 vs LEGACY catalog, single-scene edits, long videos, 3D scenes, assets, approvals, and limits table.', {}, async () => out(startHere()));
    mcpServer.tool('get_recipes', 'Return tested copy-paste V5 recipes (title_card, lower_third, callout_leader, gauge, ripple_ring, counter_stat, route_marker, split_screen, photo_push_in, scene_3d_cross_section, music_sfx_layout) or 3 complete 30-45s example timelines. Call with no args for compact index.',
      { recipe: z.string().optional(), example: z.string().optional() },
      async (args) => { try { return out(getRecipes(args)); } catch (e) { return fail(e); } });
    mcpServer.tool('render_still_v5', 'FAST 2D VISUAL CHECK (~1-3s, no full GPU job): render 1-6 frames of a 2D scene at scale 0.5 or 1.0 as native ImageContent + private PNG URL. Refuses 3D scenes (use a single-scene T4 preview instead).',
      { project_id: z.string(), scene_id: z.string(), frame: z.number().int().min(0).optional(), frames: z.array(z.number().int().min(0)).min(1).max(6).optional(), scale: z.number().optional(), include_signed_url: z.boolean().optional() },
      async ({ project_id, ...body }) => {
        try {
          const { payload, pngBuf } = renderStill(principal, project_id, body);
          return {
            content: [
              { type: 'text', text: JSON.stringify(payload, null, 2) },
              { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
            ],
          };
        } catch (e) { return fail(e); }
      });
    mcpServer.tool('get_timeline_schema', 'Return a compact index of V5 schema sections by default. Pass section (e.g. "layer:text", "layer:object_3d", "audio", "camera", "post_grade", "keyframes", "limits", "rules", or "full") to fetch only that section.',
      { section: z.string().optional() },
      async ({ section }) => out(getTimelineSchema({ section })));
    mcpServer.tool('validate_timeline', 'Validate a V5 timeline specification (inline timeline OR timeline_asset filename) and return issues + warnings for unknown keyframe properties or missing assets.',
      { schema_version: z.string().optional(), timeline: z.record(z.any()).optional(), timeline_asset: z.string().optional() },
      async (args) => { try { return out(validateTimeline(args, principal)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_project_v5', 'Read a V5 project with stable scene IDs and current revision (also lazily imports legacy 12-char IDs).',
      { project_id: z.string() },
      async ({ project_id }) => { try { return out(getProject(principal, project_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_render_result', 'Read-only render job status (queued|running|ready|failed|cancelled|timed_out — "ready" is success), committed artifacts, error.hint, and lazy MCP ResourceLink to the rendered MP4 (include_signed_url defaults to false).',
      { job_id: z.string(), include_signed_url: z.boolean().optional() },
      async ({ job_id, include_signed_url }) => {
        try {
          const { view } = getRenderResult(principal, job_id);
          const wantUrl = Boolean(include_signed_url);
          const arts = store.listJobArtifacts(job_id, principal.owner_id);
          const mp4Art = arts.find((a) => a.kind === 'mp4');
          const content = [];
          const payload = {
            ...view,
            artifacts: (view.artifacts || []).map((a) => {
              const outA = { ...a, resource_uri: a.kind === 'mp4' ? jobVideoUri(job_id) : jobArtifactUri(job_id, a.artifact_id) };
              if (wantUrl && view.status === 'ready' && _canDeliver(principal)) {
                try {
                  const s = _mintSignedInspectionUrl(principal.owner_id, job_id, a.artifact_id, 3600);
                  outA.url = s.url;
                  outA.expires_at = s.expires_at;
                } catch {}
              }
              return outA;
            }),
            mcp_video_resource_uri: mp4Art ? jobVideoUri(job_id) : null,
          };
          content.push({ type: 'text', text: JSON.stringify(payload, null, 2) });
          if (mp4Art && view.status === 'ready') {
            content.push({
              type: 'resource_link',
              uri: jobVideoUri(job_id),
              name: `${job_id}.mp4`,
              description: `Full rendered video (${mp4Art.bytes} bytes). Read via resources/read if within client cap, or use inspect_frame_range for clips/bundles.`,
              mimeType: 'video/mp4',
              size: mp4Art.bytes,
            });
          }
          return { content };
        } catch (e) { return fail(e); }
      });
    mcpServer.tool('get_gpu_status', 'Read-only local GPU and Colab availability status (never starts a GPU).', {}, async () => out(getGpuStatus()));
    mcpServer.tool('get_render_capabilities', 'Return verified V5 rendering engines, features, and backend configuration.', {}, async () => out(getRenderCapabilities()));
    mcpServer.tool('get_worker_status', 'Return read-only render worker queue, active jobs, and status counts.', {}, async () => out(getWorkerStatus()));
    mcpServer.tool('estimate_render_cost', 'Estimate Colab render duration and compute units (estimated: true).',
      { project_id: z.string().optional(), timeline: z.record(z.any()).optional(), scene_ids: z.array(z.string()).optional(), gpu: z.enum(['T4', 'L4', 'A100', 'H100']).optional(), mode: z.enum(['preview', 'final']).optional() },
      async (args) => { try { return out(estimateCost(principal, args)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_render_progress', 'Read-only render job progress, heartbeat, and segment checkpoints.',
      { job_id: z.string() },
      async ({ job_id }) => { try { return out(getRenderProgress(principal, job_id).view); } catch (e) { return fail(e); } });
    mcpServer.tool('inspect_render_frames', 'Inspect committed frame hashes, keyframe timecodes, and QC report for a job.',
      { job_id: z.string() },
      async ({ job_id }) => { try { return out(inspectRenderFrames(principal, job_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_frame_comparison', 'Compare frame hashes between a candidate job and a baseline job.',
      { job_id: z.string(), baseline_job_id: z.string() },
      async ({ job_id, baseline_job_id }) => { try { return out(compareRenderFrames(principal, job_id, { baseline_job_id })); } catch (e) { return fail(e); } });
    mcpServer.tool('get_render_metrics', 'ADVANCED: Return read-only telemetry, hardware info, and cost estimate for a render job.',
      { job_id: z.string() },
      async ({ job_id }) => { try { return out(getRenderMetrics(principal, job_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_cache_status', 'ADVANCED: Return read-only 3D plate and 2D scene cache statistics.', {}, async () => out(getCacheStatus()));
    mcpServer.tool('get_creative_capabilities', 'Return the full machine-readable catalog of supported layer types, easings, procedural shapes, emitters, typography, 3D rigs, distortions, and QC checks.', {}, async () => out(getCreativeCapabilities()));
    mcpServer.tool('validate_storyboard', 'ADVANCED: Read-only validation of a declarative StoryboardV5 specification.',
      { storyboard: z.record(z.any()) },
      async (args) => { try { return out(validateStoryboard(args.storyboard)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_asset_catalog', 'Search owner-private registered assets AND available Studio library files (use query="HC_VO05-" to filter instead of listing all files).',
      { kind: z.string().optional(), query: z.string().optional(), tag: z.string().optional(), include_library: z.boolean().optional() },
      async (args) => { try { return out(assetService.getAssetCatalog(principal.owner_id, { include_library: true, ...args })); } catch (e) { return fail(e); } });
    mcpServer.tool('get_scene', 'Read a single scene specification and its layer IDs.',
      { project_id: z.string(), scene_id: z.string() },
      async ({ project_id, scene_id }) => { try { return out(getScene(principal, project_id, scene_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('get_layer', 'Read a single layer specification, keyframes, and constraints.',
      { project_id: z.string(), scene_id: z.string(), layer_id: z.string() },
      async ({ project_id, scene_id, layer_id }) => { try { return out(getLayer(principal, project_id, scene_id, layer_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('inspect_frame', 'Extract an exact rendered frame PNG returned as native MCP ImageContent (include_signed_url defaults to false).',
      {
        job_id: z.string(),
        frame: z.number().int().min(0).optional(),
        timestamp_seconds: z.number().min(0).optional(),
        preview_resolution: previewResEnum,
        max_width: z.number().int().min(160).max(2160).optional(),
        include_signed_url: z.boolean().optional(),
        client_profile: clientProfileEnum,
        max_response_bytes: z.number().int().min(65536).optional(),
      },
      async ({ job_id, client_profile, max_response_bytes, ...body }) => {
        try {
          const profileCaps = resolveClientProfile(client_profile, mcpCtx);
          const { payload, mediaBlocks, resourceLinks } = inspectFrame(principal, job_id, body, { defaultIncludeSignedUrl: false, includeMediaBuffer: true });
          return assembleMultimodalResponse({ payload, mediaBlocks, resourceLinks, profileCaps, maxBytes: max_response_bytes });
        } catch (e) { return fail(e); }
      });
    mcpServer.tool('inspect_frame_range', 'Extract native MCP ImageContent contact sheets, optional transition strips, high-res keyframes, short clips (EmbeddedResource/ResourceLink), audio preview, and automatic fallback bundles for non-video clients (include_signed_url defaults to false).',
      {
        job_id: z.string(),
        contact_sheet: z.boolean().optional(),
        sample_count: z.number().int().min(1).max(36).optional(),
        start_frame: z.number().int().min(0).optional(),
        end_frame: z.number().int().min(0).optional(),
        step: z.number().int().min(1).optional(),
        start_seconds: z.number().min(0).optional(),
        end_seconds: z.number().min(0).optional(),
        frames: z.array(z.number().int().min(0)).min(1).max(36).optional(),
        include_clip: z.boolean().optional(),
        include_audio: z.boolean().optional(),
        clip_duration_seconds: z.number().min(0.2).max(10).optional(),
        preview_resolution: previewResEnum,
        max_width: z.number().int().min(160).max(2160).optional(),
        inspection_bundle: z.boolean().optional(),
        highlight_frames: z.array(z.number().int().min(0)).max(4).optional(),
        highlight_seconds: z.array(z.number().min(0)).max(4).optional(),
        transition_frames: z.array(z.number().int().min(0)).max(3).optional(),
        transition_seconds: z.array(z.number().min(0)).max(3).optional(),
        audio_start_seconds: z.number().min(0).optional(),
        audio_duration_seconds: z.number().min(0.2).max(15).optional(),
        audio_format: z.enum(['mp3', 'wav']).optional(),
        include_signed_url: z.boolean().optional(),
        client_profile: clientProfileEnum,
        max_response_bytes: z.number().int().min(65536).optional(),
      },
      async ({ job_id, client_profile, max_response_bytes, ...body }) => {
        try {
          const profileCaps = resolveClientProfile(client_profile, mcpCtx);
          const autoFallback = Boolean(body.include_clip) && !profileCaps.embeddedVideo && profileCaps.autoFallbackBundle;
          const { payload, mediaBlocks, resourceLinks } = inspectFrameRange(
            principal,
            job_id,
            body,
            {
              includeInlineImage: true,
              defaultIncludeSignedUrl: false,
              forceBundle: Boolean(body.inspection_bundle) || autoFallback,
              maxEmbeddedVideoBytes: profileCaps.maxEmbeddedVideoBytes,
              profileCaps,
            },
          );
          if (autoFallback) payload.auto_fallback_bundle_reason = `client_profile:${profileCaps.name}_no_native_video`;
          return assembleMultimodalResponse({ payload, mediaBlocks, resourceLinks, profileCaps, maxBytes: max_response_bytes });
        } catch (e) { return fail(e); }
      });
    mcpServer.tool('get_audio_preview', 'Extract a short MP3 or WAV audio preview returned as native MCP AudioContent (when supported by client profile) with peak/RMS/clipping and A/V sync drift metrics (include_signed_url defaults to false).',
      {
        job_id: z.string(),
        start_seconds: z.number().min(0).optional(),
        duration_seconds: z.number().min(0.2).max(15).optional(),
        audio_format: z.enum(['mp3', 'wav']).optional(),
        include_signed_url: z.boolean().optional(),
        client_profile: clientProfileEnum,
        max_response_bytes: z.number().int().min(65536).optional(),
      },
      async ({ job_id, client_profile, max_response_bytes, ...body }) => {
        try {
          const profileCaps = resolveClientProfile(client_profile, mcpCtx);
          const { payload, mediaBlocks, resourceLinks } = getAudioPreview(principal, job_id, body, { defaultIncludeSignedUrl: false, includeMediaBuffer: true });
          return assembleMultimodalResponse({ payload, mediaBlocks, resourceLinks, profileCaps, maxBytes: max_response_bytes });
        } catch (e) { return fail(e); }
      });
    mcpServer.tool('get_quality_report', 'Return objective QC checks strictly separated from the subjective AI critique slot plus polish pass budget (max 2).',
      { job_id: z.string() },
      async ({ job_id }) => { try { return out(getQualityReport(principal, job_id)); } catch (e) { return fail(e); } });
    mcpServer.tool('compare_revisions', 'Compare two saved project revisions and return changed scenes, audio, and metadata flags.',
      { project_id: z.string(), from_revision: z.string(), to_revision: z.string() },
      async ({ project_id, ...body }) => { try { return out(compareRevisions(principal, project_id, body)); } catch (e) { return fail(e); } });

    // Delivery link tool (non-inspect-only credentials)
    if (canDeliver) {
      mcpServer.tool('issue_result_link', 'Mint an expiring owner-authorized download link for a committed artifact.',
        { job_id: z.string(), artifact_id: z.string() },
        async ({ job_id, artifact_id }) => { try { return out(issueResultLink(principal, job_id, { artifact_id })); } catch (e) { return fail(e); } });
    }

    // Mutating authoring tools (requires studio:write)
    if (canWrite) {
      mcpServer.tool('propose_scene_edit', 'Propose a non-destructive scene-relative JSON Patch edit and return diff + impact.',
        { project_id: z.string(), scene_id: z.string(), expected_revision: z.string(), patch: z.array(z.record(z.any())) },
        async ({ project_id, scene_id, expected_revision, patch }) => { try { return out(proposeSceneEdit(principal, project_id, { scene_id, expected_revision, patch })); } catch (e) { return fail(e); } });
      mcpServer.tool('apply_scene_edit', 'Atomically apply a proposal (owner keys with studio:apply scope may apply directly; otherwise pass approval_token or approved approval_request_id).',
        { project_id: z.string(), proposal_token: z.string(), expected_revision: z.string(), approval_token: z.string().optional(), approval_request_id: z.string().optional() },
        async ({ project_id, proposal_token, expected_revision, approval_token, approval_request_id }) => { try { return out(applySceneEdit(principal, project_id, { proposal_token, expected_revision, approval_request_id }, { approvalToken: approval_token || null })); } catch (e) { return fail(e); } });
      mcpServer.tool('request_approval', 'Create a pending owner approval request with a private one-click approval_url for scene_edit, final_render, full_preview, timeline_replace, or rollback.',
        { project_id: z.string(), action: z.enum(['project_render', 'final_render', 'full_preview', 'scene_edit', 'timeline_replace', 'rollback']), mode: z.enum(['preview', 'final']).optional(), gpu: z.enum(['T4', 'L4', 'A100', 'H100']).optional(), scene_ids: z.array(z.string()).optional(), proposal_token: z.string().optional(), target_revision: z.string().optional(), timeline_sha256: z.string().optional(), ttl_seconds: z.number().int().min(60).max(3600).optional() },
        async (args) => { try { return out(createOwnerApprovalRequest(principal, args)); } catch (e) { return fail(e); } });
      mcpServer.tool('append_scenes_v5', 'Append 1..60 scenes to an existing V5 project atomically with optimistic expected_revision check.',
        { project_id: z.string(), expected_revision: z.string(), scenes: z.array(z.record(z.any())).min(1).max(60), verbose: z.boolean().optional() },
        async ({ project_id, expected_revision, scenes, verbose }) => { try { return out(appendScenes(principal, project_id, { expected_revision, scenes, verbose })); } catch (e) { return fail(e); } });
      mcpServer.tool('replace_scene_v5', 'Replace a single scene by scene_id inside an existing V5 project atomically with optional expected_revision check.',
        { project_id: z.string(), scene_id: z.string(), scene: z.record(z.any()), expected_revision: z.string().optional(), verbose: z.boolean().optional() },
        async ({ project_id, scene_id, scene, expected_revision, verbose }) => { try { return out(replaceScene(principal, project_id, scene_id, { scene, expected_revision, verbose })); } catch (e) { return fail(e); } });
      mcpServer.tool('concat_renders_v5', 'Join 2..30 completed owner render job MP4s into one MP4 with audio continuity (zero GPU usage).',
        { job_ids: z.array(z.string()).min(2).max(30), title: z.string().optional(), crossfade_seconds: z.number().min(0).max(2).optional() },
        async (args) => { try { return out(concatRenders(principal, args)); } catch (e) { return fail(e); } });
      mcpServer.tool('create_storyboard', 'ADVANCED: Validate and persist an owner-private declarative StoryboardV5, optionally compiling it to an editable TimelineV5 project.',
        { storyboard: z.record(z.any()), project_id: z.string().optional(), compile_timeline: z.boolean().optional() },
        async (args) => { try { return out(createStoryboard(principal, args)); } catch (e) { return fail(e); } });
      mcpServer.tool('register_asset', 'Register an owner-private asset with SHA-256 deduplication and metadata extraction.',
        { name: z.string(), kind: z.string().optional(), tags: z.array(z.string()).optional(), content_base64: z.string().optional(), library_filename: z.string().optional() },
        async (args) => { try { return out(assetService.registerAsset(principal.owner_id, args)); } catch (e) { return fail(e); } });
      mcpServer.tool('analyze_reference', 'ADVANCED: Analyze a reference video for pacing, palette, shot boundaries, motion, camera estimates, and beats (no reconstruction).',
        { asset_id: z.string().optional(), library_filename: z.string().optional() },
        async (args) => { try { return out(assetService.analyzeReference(principal.owner_id, args)); } catch (e) { return fail(e); } });
      mcpServer.tool('propose_layer_edit', 'ADVANCED: Propose targeted non-destructive updates to a single layer (requires separate approval token to apply).',
        { project_id: z.string(), scene_id: z.string(), layer_id: z.string(), expected_revision: z.string(), updates: z.record(z.any()) },
        async ({ project_id, ...body }) => { try { return out(proposeLayerEdit(principal, project_id, body)); } catch (e) { return fail(e); } });
      mcpServer.tool('propose_keyframe_edit', 'ADVANCED: Propose a non-destructive keyframe track add/replace/remove on a single layer property.',
        { project_id: z.string(), scene_id: z.string(), layer_id: z.string(), property: z.string(), expected_revision: z.string(), op: z.enum(['add', 'replace', 'remove']).optional(), track: z.record(z.any()).optional() },
        async ({ project_id, ...body }) => { try { return out(proposeKeyframeEdit(principal, project_id, body)); } catch (e) { return fail(e); } });
      mcpServer.tool('propose_camera_edit', 'ADVANCED: Propose non-destructive camera/rig/fov/dof edits for a scene.',
        { project_id: z.string(), scene_id: z.string(), expected_revision: z.string(), camera_updates: z.record(z.any()) },
        async ({ project_id, ...body }) => { try { return out(proposeCameraEdit(principal, project_id, body)); } catch (e) { return fail(e); } });
      mcpServer.tool('propose_audio_edit', 'ADVANCED: Propose non-destructive audio_tracks or master_audio edits (reports audio_only_remux_eligible).',
        { project_id: z.string(), expected_revision: z.string(), audio_tracks: z.array(z.record(z.any())).optional(), master_audio: z.record(z.any()).optional() },
        async ({ project_id, ...body }) => { try { return out(proposeAudioEdit(principal, project_id, body)); } catch (e) { return fail(e); } });
      mcpServer.tool('rollback_project', 'Create a new revision rolling back a project to target_revision (owner keys with studio:owner_direct_apply apply directly; otherwise pass approval_token or approved approval_request_id).',
        { project_id: z.string(), target_revision: z.string(), expected_revision: z.string(), approval_token: z.string().optional(), approval_request_id: z.string().optional() },
        async ({ project_id, target_revision, expected_revision, approval_token, approval_request_id }) => {
          try {
            return out(rollbackProject(principal, project_id, { target_revision, expected_revision, approval_request_id }, { approvalToken: approval_token || null }));
          } catch (e) { return fail(e); }
        });
      mcpServer.tool('create_project_v5_from_asset', 'Create a complete editable V5 project from a .json timeline file uploaded to the Studio library (POST /api/assets?name=) or registered as a V5 asset (for large >=100KB timelines).',
        { timeline_asset: z.string().describe('Library filename (e.g. module5.json) or V5 asset ID (ast_...) of a valid TimelineV5 JSON file.'), schema_version: z.string().optional(), verbose: z.boolean().optional() },
        async ({ timeline_asset, schema_version, verbose }) => { try { return out(createProject(principal, { timeline_asset, schema_version, verbose })); } catch (e) { return fail(e); } });
      mcpServer.tool('create_project_v5', 'Create an editable V5 project (returns compact summary by default; pass verbose=true for full spec).',
        { timeline: z.record(z.any()).optional(), timeline_asset: z.string().optional(), schema_version: z.string().optional(), verbose: z.boolean().optional() },
        async ({ timeline, timeline_asset, schema_version, verbose }) => { try { return out(createProject(principal, { timeline, timeline_asset, schema_version, verbose })); } catch (e) { return fail(e); } });
      mcpServer.tool('replace_project_timeline', 'Atomically replace a saved V5 project timeline (inline timeline OR timeline_asset filename; preserves previous revision; owner studio:owner_direct_apply keys do not need a separate token).',
        { project_id: z.string(), expected_revision: z.string(), timeline: z.record(z.any()).optional(), timeline_asset: z.string().optional(), schema_version: z.string().optional(), approval_token: z.string().optional(), approval_request_id: z.string().optional() },
        async ({ project_id, ...body }) => { try { return out(replaceProjectTimeline(principal, project_id, body)); } catch (e) { return fail(e); } });
    }

    // Render dispatch / control tools (requires studio:preview)
    if (canPreview) {
      mcpServer.tool('render_scene_preview', 'ADVANCED: Queue an isolated or in_context preview render from a proposal token.',
        { project_id: z.string(), proposal_token: z.string(), scope: z.enum(['isolated', 'in_context']), request_id: z.string(), allow_full_timeline: z.boolean().optional() },
        async ({ project_id, ...body }) => { try { return out(renderScenePreview(principal, project_id, body, { idempotencyKey: body.request_id })); } catch (e) { return fail(e); } });
      mcpServer.tool('cancel_render', 'Cancel an active or queued render job owned by the caller.',
        { job_id: z.string() },
        async ({ job_id }) => { try { return out(cancelRender(principal, job_id)); } catch (e) { return fail(e); } });
      mcpServer.tool('resume_render', 'Create a resumed render job from a failed/timed_out/cancelled job skipping completed segments.',
        { job_id: z.string(), request_id: z.string().optional() },
        async ({ job_id, request_id }) => { try { return out(resumeRender(principal, job_id, { request_id })); } catch (e) { return fail(e); } });
      mcpServer.tool('render_project_v5', 'Queue a Colab GPU-only preview or final (1080p T4, no auto-retry) render for a saved V5 project (auto-bundles registered owner assets and bare library filenames). Owner keys with studio:final_render scope may request mode=final directly.',
        { project_id: z.string(), mode: z.enum(['preview', 'final']).default('preview'), scene_ids: z.array(z.string()).optional(), gpu: z.enum(['T4', 'L4', 'A100', 'H100']).default('T4'), request_id: z.string(), approval_token: z.string().optional(), approval_request_id: z.string().optional() },
        async ({ project_id, ...body }) => { try { return out(renderProject(principal, project_id, body, { idempotencyKey: body.request_id })); } catch (e) { return fail(e); } });
    }
  }

  function registerMcpResources(mcpServer, principal) {
    const maxResourceBytes = getServerMaxResourceBytes();

    const readBlobSafely = (uriStr, art, jobId) => {
      if (!art?.file_path || !fs.existsSync(art.file_path)) {
        throw new V5Error('JOB_NOT_FOUND', `Artifact file missing for ${jobId}`);
      }
      const sz = fs.statSync(art.file_path).size;
      if (sz > maxResourceBytes) {
        throw new V5Error(
          'BUDGET_EXCEEDED',
          `Resource size (${sz} bytes) exceeds MCP resources/read limit (${maxResourceBytes} bytes). Use inspect_frame_range with include_clip=true (<=5s clip) or inspection_bundle=true for multimodal AI inspection.`,
          { details: { job_id: jobId, artifact_id: art.artifact_id, bytes: sz, max_bytes: maxResourceBytes, recommended_tool: 'inspect_frame_range' } },
        );
      }
      const buf = fs.readFileSync(art.file_path);
      return {
        contents: [{
          uri: uriStr,
          mimeType: art.mime_type || 'application/octet-stream',
          blob: buf.toString('base64'),
        }],
      };
    };

    mcpServer.registerResource(
      'job_video',
      new ResourceTemplate('studio://jobs/{job_id}/video', {
        list: async () => {
          const rows = store.listOwnerCompletedJobs(principal.owner_id, 25);
          return {
            resources: rows.map((row) => ({
              uri: jobVideoUri(row.job_id),
              name: `${row.project_title || row.job_id} (${row.job_id})`,
              description: `Rendered MP4 video (${row.mp4_bytes} bytes, renderer=${row.actual_renderer || 'unknown'})`,
              mimeType: 'video/mp4',
              size: row.mp4_bytes,
            })),
          };
        },
      }),
      {
        title: 'Rendered Job MP4 Video',
        description: 'Owner-isolated rendered MP4 artifact. Enforces server resource byte cap.',
        mimeType: 'video/mp4',
      },
      async (uri, vars) => {
        _requireRead(principal);
        const jobId = decodeURIComponent(String(vars?.job_id || ''));
        const { mp4Art } = _findJobMp4(principal, jobId);
        return readBlobSafely(uri.toString(), mp4Art, jobId);
      },
    );

    mcpServer.registerResource(
      'job_artifact',
      new ResourceTemplate('studio://jobs/{job_id}/artifacts/{artifact_id}', {
        list: undefined,
      }),
      {
        title: 'Rendered Job Inspection Artifact',
        description: 'Owner-isolated PNG frame, contact sheet, transition strip, MP3/WAV audio preview, or MP4 clip.',
      },
      async (uri, vars) => {
        _requireRead(principal);
        const jobId = decodeURIComponent(String(vars?.job_id || ''));
        const artId = decodeURIComponent(String(vars?.artifact_id || ''));
        const art = store.getJobArtifactById(jobId, artId, principal.owner_id);
        return readBlobSafely(uri.toString(), art, jobId);
      },
    );

    for (const [resName, uri, title, desc, fn] of [
      ['docs_start', 'studio://docs/start', 'Video Studio Start Here Guide', 'Routing table (V5 vs LEGACY catalog), workflow steps, and limits table.', renderStartDocMarkdown],
      ['docs_v5_rules', 'studio://docs/v5-rules', 'Video Studio V5 Authoring Rules', 'Coordinate, timing, audio, gradient, 3D, and single-asset rules.', renderV5RulesMarkdown],
      ['docs_recipes', 'studio://docs/recipes', 'Video Studio V5 Recipes Index', 'Index of 11 tested component recipes and 3 complete 30-45s example timelines.', renderRecipesMarkdown],
    ]) {
      mcpServer.registerResource(
        resName,
        uri,
        { title, description: desc, mimeType: 'text/markdown' },
        async () => ({ contents: [{ uri, mimeType: 'text/markdown', text: fn() }] }),
      );
    }
  }

  function registerMcpPrompts(mcpServer) {
    if (typeof mcpServer.prompt !== 'function') return;
    mcpServer.prompt(
      'build_v5_video',
      'Step-by-step workflow to design, validate, still-check, render, and inspect a Video Studio V5 video on the first try.',
      {
        topic: z.string().optional(),
        duration_seconds: z.string().optional(),
        aspect_preset: z.string().optional(),
      },
      async (args) => ({
        messages: [{ role: 'user', content: { type: 'text', text: buildV5VideoPromptText(args || {}) } }],
      }),
    );
  }

  return {
    effectiveCaps,
    getTimelineSchema,
    validateTimeline,
    createProject,
    replaceProjectTimeline,
    appendScenes,
    replaceScene,
    concatRenders,
    createOwnerApprovalRequest,
    getOwnerApprovalRequest,
    approveClickToken,
    renderProject,
    issueTimelineReplaceApproval,
    issueProjectRenderApproval,
    requestRenderApproval,
    approveRenderRequest,
    getProject,
    proposeSceneEdit,
    renderScenePreview,
    applySceneEdit,
    rollbackProject,
    getRenderResult,
    issueResultLink,
    getGpuStatus,
    getRenderCapabilities,
    getWorkerStatus,
    estimateCost,
    getRenderProgress,
    cancelRender,
    resumeRender,
    inspectRenderFrames,
    compareRenderFrames,
    getRenderMetrics,
    getCacheStatus,
    getCreativeCapabilities,
    createStoryboard,
    getScene,
    getLayer,
    proposeLayerEdit,
    proposeKeyframeEdit,
    proposeCameraEdit,
    proposeAudioEdit,
    inspectFrame,
    inspectFrameRange,
    getAudioPreview,
    getQualityReport,
    compareRevisions,
    assetService,
    handleHttp,
    registerMcpTools,
    startHere,
    getRecipes,
    renderStill,
    registerMcpResources,
    registerMcpPrompts,
  };
}
