// AI Visual Feedback & Bounded Correction Loop (Phase 11F, default max_polish_passes = 2).
// Strictly separates objective technical QC checks from subjective AI critique.
// Never auto-applies edits or starts billable GPU renders.
import fs from 'node:fs';
import { runLayoutAndContrastAudit } from './validator.js';

export function checkPositionJumps(timeline) {
  const issues = [];
  const w = Number(timeline?.width || 1920);
  const jumpPx = w * 0.25;
  for (const sc of timeline?.scenes || []) {
    for (const ly of sc.layers || []) {
      for (const prop of ['x', 'transform.x']) {
        const tr = ly.keyframes?.[prop];
        const kfs = [...(tr?.keyframes || [])].sort((a, b) => a.frame - b.frame);
        for (let i = 1; i < kfs.length; i++) {
          const prev = kfs[i - 1];
          const cur = kfs[i];
          const df = cur.frame - prev.frame;
          if (df <= 1 && !cur.hold && cur.easing?.type !== 'step' && typeof prev.value === 'number' && typeof cur.value === 'number') {
            if (Math.abs(cur.value - prev.value) > jumpPx) {
              issues.push({
                code: 'UNINTENDED_POSITION_JUMP',
                severity: 'warning',
                path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.keyframes.${prop}`,
                message: `Single-frame jump of ${Math.round(Math.abs(cur.value - prev.value))}px (>25% width) without step/hold`,
              });
            }
          }
        }
      }
    }
  }
  return issues;
}

export function checkExcessiveMotionBlur(timeline) {
  const issues = [];
  for (const sc of timeline?.scenes || []) {
    for (const ly of sc.layers || []) {
      const sh = Number(ly.motion_blur?.shutter_angle || 0);
      if (ly.motion_blur?.enabled && sh > 270) {
        issues.push({
          code: 'EXCESSIVE_MOTION_BLUR',
          severity: 'warning',
          path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.motion_blur.shutter_angle`,
          message: `shutter_angle ${sh} exceeds recommended crisp threshold (270)`,
        });
      }
      if (Number(ly.blur || 0) > 40) {
        issues.push({
          code: 'EXCESSIVE_LAYER_BLUR',
          severity: 'warning',
          path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.blur`,
          message: `blur radius ${ly.blur}px may degrade readability`,
        });
      }
    }
  }
  return issues;
}

function isUnexpectedRendererFallback(requested, actual) {
  if (!requested || !actual) return false;
  const req3d = requested.includes('3d');
  const act2d = actual.includes('2d') && !actual.includes('3d') && !actual.includes('hybrid') && !actual.includes('moderngl_3d') && !actual.includes('blender');
  return req3d && act2d;
}

export function inspectQcReport(qcReportPath, { maxPolishPasses = 2, currentPass = 0 } = {}) {
  const report = JSON.parse(fs.readFileSync(qcReportPath, 'utf8'));
  const objectiveIssues = [];

  if (!report.decode_check_passed) objectiveIssues.push({ code: 'DECODE_FAILED', severity: 'error', message: 'FFmpeg decode verification failed' });
  if (report.empty_frames > 0) objectiveIssues.push({ code: 'EMPTY_FRAMES', severity: 'warning', count: report.empty_frames, message: `${report.empty_frames} near-blank frames detected` });
  if (report.small_text_count > 0) objectiveIssues.push({ code: 'SMALL_TEXT', severity: 'warning', count: report.small_text_count, message: `${report.small_text_count} text draws below 14px minimum` });
  if (report.margin_warnings > 0) objectiveIssues.push({ code: 'SAFE_MARGIN_OVERFLOW', severity: 'warning', count: report.margin_warnings, message: `${report.margin_warnings} text lines crossed safe screen margin` });
  if (report.audio?.clipping_detected) objectiveIssues.push({ code: 'AUDIO_CLIPPING', severity: 'warning', message: 'Audio clipping detected (peak >= -0.1 dB)' });
  if (isUnexpectedRendererFallback(report.requested_renderer, report.actual_renderer)) {
    objectiveIssues.push({ code: 'UNEXPECTED_RENDERER_FALLBACK', severity: 'error', message: `Requested ${report.requested_renderer}, got ${report.actual_renderer}` });
  }

  return {
    objective_issues: objectiveIssues,
    subjective_review_limitations: [
      'Automated QC checks objective metrics only (decode, empty/frozen frames, text size, safe margins, audio clipping, renderer parity).',
      'Motion aesthetics, pacing, and audio nuance require external AI/human inspection of the MP4 and extracted frames.',
    ],
    renderer_verified: {
      requested_renderer: report.requested_renderer,
      actual_renderer: report.actual_renderer,
      renderer_version: report.renderer_version,
      acceleration_backend: report.acceleration_backend,
    },
    can_propose_polish: objectiveIssues.length > 0 && currentPass < maxPolishPasses,
    current_pass: currentPass,
    max_polish_passes: maxPolishPasses,
  };
}

export function buildQualityReport({
  job = null,
  qcReportPath = null,
  timeline = null,
  assetService = null,
  ownerId = null,
  currentPass = 0,
  maxPolishPasses = 2,
  audioPreview = null,
  pixelAudit = null,
  pixelAuditPath = null,
} = {}) {
  const issues = [];
  const metrics = {};

  if (timeline) {
    const la = runLayoutAndContrastAudit(timeline);
    for (const w of la.warnings || []) issues.push({ ...w, source: 'layout_audit' });
    for (const j of checkPositionJumps(timeline)) issues.push({ ...j, source: 'motion_audit' });
    for (const b of checkExcessiveMotionBlur(timeline)) issues.push({ ...b, source: 'blur_audit' });
    if (assetService && ownerId) {
      const miss = assetService.detectMissingAssets(ownerId, timeline);
      metrics.asset_refs_total = miss.total_refs;
      metrics.missing_assets_count = miss.missing.length;
      for (const m of miss.missing) {
        issues.push({ code: 'MISSING_ASSET', severity: 'error', path: m.ref, message: `Missing asset '${m.ref}'`, source: 'asset_audit' });
      }
    }
  }

  if (qcReportPath && fs.existsSync(qcReportPath)) {
    const rep = JSON.parse(fs.readFileSync(qcReportPath, 'utf8'));
    const qc = inspectQcReport(qcReportPath, { maxPolishPasses, currentPass });
    for (const qi of qc.objective_issues) issues.push({ ...qi, source: 'render_qc' });
    metrics.empty_frames = rep.empty_frames ?? null;
    metrics.identical_adjacent_frames = rep.identical_adjacent_frames ?? null;
    metrics.decode_check_passed = rep.decode_check_passed ?? null;
    metrics.audio_clipping = rep.audio?.clipping_detected ?? null;
    metrics.av_sync_drift_ms = rep.audio?.av_sync_drift_ms ?? audioPreview?.av_sync_drift_ms ?? null;
    metrics.requested_renderer = rep.requested_renderer ?? job?.requested_renderer ?? null;
    metrics.actual_renderer = rep.actual_renderer ?? job?.actual_renderer ?? null;
  } else if (job) {
    metrics.requested_renderer = job.requested_renderer ?? null;
    metrics.actual_renderer = job.actual_renderer ?? null;
    if (isUnexpectedRendererFallback(job.requested_renderer, job.actual_renderer)) {
      issues.push({ code: 'UNEXPECTED_RENDERER_FALLBACK', severity: 'error', message: `Requested ${job.requested_renderer}, got ${job.actual_renderer}`, source: 'job_status' });
    }
  }

  if (audioPreview?.av_sync_drift_ms != null && Math.abs(audioPreview.av_sync_drift_ms) > 80) {
    issues.push({ code: 'AV_SYNC_DRIFT', severity: 'warning', message: `Audio/video drift ${audioPreview.av_sync_drift_ms}ms exceeds 80ms threshold`, source: 'audio_probe' });
  }

  const pa = pixelAudit || (pixelAuditPath && fs.existsSync(pixelAuditPath) ? JSON.parse(fs.readFileSync(pixelAuditPath, 'utf8')) : null);
  if (pa) {
    metrics.pixel_audit_sampled_frames = pa.sampled_frames ?? 0;
    metrics.pixel_audit_issue_count = pa.issue_count ?? 0;
    metrics.pixel_edge_clip_events = pa.edge_clip_events ?? 0;
    for (const pi of pa.issues || []) {
      issues.push({ ...pi, source: 'pixel_audit' });
    }
  }
  const hasError = issues.some((i) => i.severity === 'error');
  return {
    job_id: job?.job_id || null,
    objective_checks: {
      passed: !hasError && issues.length === 0,
      has_errors: hasError,
      issue_count: issues.length,
      issues,
      metrics,
    },
    subjective_critique_slot: {
      provided_by: 'external_ai_agent',
      automated_subjective_claims: false,
      limitations: [
        'Objective checks measure geometry, contrast, clipping, blank/duplicate frames, blur limits, A/V sync, assets, and renderer parity.',
        'Storytelling, taste, visual polish, and audio mix feel must be critiqued by inspecting extracted frames and previews.',
      ],
    },
    polish_budget: {
      current_pass: currentPass,
      max_polish_passes: maxPolishPasses,
      remaining_passes: Math.max(0, maxPolishPasses - currentPass),
      can_propose_polish: issues.length > 0 && currentPass < maxPolishPasses,
    },
  };
}

export function compareFrameHashes(hashesPathA, hashesPathB) {
  const a = JSON.parse(fs.readFileSync(hashesPathA, 'utf8'));
  const b = JSON.parse(fs.readFileSync(hashesPathB, 'utf8'));
  const len = Math.max(a.hashes.length, b.hashes.length);
  const changed = [];
  let unchangedCount = 0;

  for (let i = 0; i < len; i++) {
    if (a.hashes[i] === b.hashes[i]) unchangedCount += 1;
    else changed.push(i);
  }

  const ranges = [];
  for (const f of changed) {
    if (!ranges.length || f > ranges.at(-1).end_frame + 1) {
      ranges.push({ start_frame: f, end_frame: f, count: 1 });
    } else {
      ranges.at(-1).end_frame = f;
      ranges.at(-1).count += 1;
    }
  }

  return {
    total_frames_before: a.hashes.length,
    total_frames_after: b.hashes.length,
    unchanged_frames: unchangedCount,
    changed_frames: changed.length,
    changed_ratio: Number((changed.length / Math.max(1, len)).toFixed(4)),
    changed_ranges: ranges,
    first_changed_frame: changed.length ? changed[0] : null,
    last_changed_frame: changed.length ? changed.at(-1) : null,
  };
}
