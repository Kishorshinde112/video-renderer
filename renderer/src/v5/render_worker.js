// Asynchronous V5 render worker supporting colab (default unified GPU backend for ALL 2D/3D/mixed timelines),
// stub, local_2d, and hybrid_local (Blender 5.3.1 + 2D overlay compositor) with strict renderer checks,
// segment checkpointing, cancel/resume support, and SHA-256-verified 3D plate caching/reuse.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { computePlate3DKey, computeScene2DKey, lookupVerifiedCache, saveVerifiedCache, sha256File } from './cache.js';
import { renderV5TimelineOnColab, checkColabAvailability } from './colab_bridge.js';
import { runPostRenderOutputQc } from './output_qc.js';
import { runLayoutAndContrastAudit } from './validator.js';
import { renderScene3DOnBlender } from './blender_bridge.js';

const execFileAsync = promisify(execFile);
const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_PY = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/render_frames.py');

export function createRenderWorker({
  store,
  dataDir,
  auth,
  backend = 'colab',
  allowRealGpu = false,
  allowBlender = false,
  libraryDir = '/data/spikes/studio/library',
  assetService = null,
  blenderSamples = 12,
  onDispatch = null,
  onTelemetry = null,
} = {}) {
  const jobsDir = path.join(dataDir, 'jobs');
  const cacheDir = path.join(dataDir, 'cache');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  let plate3DRenderCount = 0;
  let plate3DCacheHits = 0;
  let boundAssetService = assetService;
  function setAssetService(svc) { boundAssetService = svc; }
  const activeChildren = new Map();

  function cancelActiveJob(jobId) {
    const child = activeChildren.get(jobId);
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
      activeChildren.delete(jobId);
      return true;
    }
    return false;
  }

  function persistSegmentCheckpoints(jobId, segmentManifest) {
    const segs = segmentManifest?.segments;
    if (!Array.isArray(segs) || !segs.length) return;
    for (const seg of segs) {
      store.recordSegmentCheckpoint({
        job_id: jobId,
        segment_index: seg.segment_index,
        start_frame: seg.start_frame,
        end_frame: seg.end_frame,
        status: 'completed',
        sha256: seg.sha256 || null,
        bytes: seg.bytes || 0,
      });
    }
  }

  async function processJob(jobId, opts = {}) {
    const claimed = store.claimJobForDispatch(jobId);
    if (!claimed) return null; // Never blindly re-dispatch!

    if (onDispatch) onDispatch({ job_id: jobId, backend, scope: claimed.scope, scene_ids: claimed.scene_ids });
    const t0 = Date.now();
    const jobDir = path.join(jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    const snap = claimed.snapshot;
    const timeline = snap.timeline;
    const precompletedSegments = Array.isArray(snap.precompleted_segments) ? snap.precompleted_segments : [];
    const selectedScenes = timeline.scenes.filter((s) => claimed.scene_ids.includes(s.scene_id));
    const requires3D = selectedScenes.some((s) => s.renderer !== '2d' || (s.layers || []).some((l) => l.type === 'object_3d'));
    const requiresBlender = selectedScenes.some((s) => s.renderer === '3d_blender');

    try {
      store.updateJobHeartbeat?.(jobId, { stage: 'initializing', progress: 0.08 });

      if (backend === 'stub' && opts.simulate === 'failed') {
        return store.commitJobResultAtomic({
          job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
          duration_seconds: (Date.now() - t0) / 1000,
          error: { code: 'RENDER_FAILED', message: 'Simulated worker failure' },
        });
      }
      if (backend === 'stub' && opts.simulate === 'timed_out') {
        return store.commitJobResultAtomic({
          job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'timed_out', actual_renderer: null,
          duration_seconds: (Date.now() - t0) / 1000,
          error: { code: 'TIMED_OUT', message: 'Simulated worker timeout' },
        });
      }

      // Unified Colab GPU backend: routes ALL 2D, 3D, and mixed timelines to Colab GPU (ZERO CPU fallback!)
      if (backend === 'colab') {
        if (requiresBlender) {
          return store.commitJobResultAtomic({
            job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
            duration_seconds: (Date.now() - t0) / 1000,
            error: {
              code: 'RENDERER_UNAVAILABLE',
              message: 'Blender GPU rendering is not configured on Colab; CPU Cycles fallback is strictly prohibited in GPU-only mode',
              details: { requires_blender: true, blender_gpu_supported: false, no_cpu_fallback: true },
            },
          });
        }
        const avail = checkColabAvailability({ allowRealGpu });
        if (!avail.available) {
          return store.commitJobResultAtomic({
            job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
            duration_seconds: (Date.now() - t0) / 1000,
            error: {
              code: 'RENDERER_UNAVAILABLE',
              message: 'Colab GPU renderer unavailable or disabled; local CPU fallback is strictly prohibited',
              details: { colab: avail, no_cpu_fallback: true },
            },
          });
        }
        const hbTimer = setInterval(() => {
          try { store.updateJobHeartbeat?.(jobId, { stage: 'colab_rendering' }); } catch {}
        }, 10_000);
        hbTimer.unref?.();
        let colabRes;
        try {
          store.updateJobHeartbeat?.(jobId, { stage: 'colab_dispatch', progress: 0.2 });
          colabRes = await renderV5TimelineOnColab({
            timeline,
            sceneIds: claimed.scene_ids,
            workDir: path.join(jobDir, 'colab_unified'),
            gpu: opts.gpu || snap.gpu || 'T4',
            qualityMode: claimed.mode === 'final' ? 'final' : 'preview',
            allowRealGpu: true,
            dryRun: false,
            precompletedSegments,
            assetService: boundAssetService,
            ownerId: claimed.owner_id,
            libraryDir,
            onChild: (child) => activeChildren.set(jobId, child),
          });
        } finally {
          clearInterval(hbTimer);
          activeChildren.delete(jobId);
        }

        if (colabRes.segment_manifest) {
          persistSegmentCheckpoints(jobId, colabRes.segment_manifest);
        }
        const colabOutDir = path.dirname(colabRes.master_mp4);
        const sbCandidate = path.join(colabOutDir, 'storyboard.jpg');
        if (!fs.existsSync(sbCandidate)) {
          fs.writeFileSync(sbCandidate, Buffer.alloc(0));
        }
        const artifacts = [
          { kind: 'mp4', mime_type: 'video/mp4', file_path: colabRes.master_mp4, bytes: fs.statSync(colabRes.master_mp4).size, sha256: sha256File(colabRes.master_mp4) },
        ];
        if (fs.existsSync(sbCandidate) && fs.statSync(sbCandidate).size > 0) {
          artifacts.push({ kind: 'storyboard', mime_type: 'image/jpeg', file_path: sbCandidate, bytes: fs.statSync(sbCandidate).size, sha256: sha256File(sbCandidate) });
        }
        const qcPath = path.join(jobDir, 'qc_report.json');
        if (colabRes.v5_qc) {
          fs.writeFileSync(qcPath, JSON.stringify(colabRes.v5_qc, null, 2));
          artifacts.push({ kind: 'qc_report', mime_type: 'application/json', file_path: qcPath, bytes: fs.statSync(qcPath).size, sha256: sha256File(qcPath) });
        }
        const segPath = path.join(jobDir, 'segment_manifest.json');
        if (colabRes.segment_manifest) {
          fs.writeFileSync(segPath, JSON.stringify(colabRes.segment_manifest, null, 2));
          artifacts.push({ kind: 'segment_manifest', mime_type: 'application/json', file_path: segPath, bytes: fs.statSync(segPath).size, sha256: sha256File(segPath) });
        }
        store.updateJobHeartbeat?.(jobId, { stage: 'finalizing', progress: 0.95 });
        const workerLayoutAudit = runLayoutAndContrastAudit(timeline);
        const workerStrictLayout = (timeline.scenes || []).some((sc) => sc.strict_layout_qc);
        const workerSceneFilter = Array.isArray(claimed.scene_ids) && claimed.scene_ids.length
          ? timeline.scenes.filter((sc) => claimed.scene_ids.includes(sc.scene_id))
          : (timeline.scenes || []);
        const expectedDurWorker = workerSceneFilter.reduce((acc, sc) => acc + Math.max(0, Number(sc.duration_frames || 0)), 0) / Math.max(1, Number(timeline.fps || 30));
        const postQc = runPostRenderOutputQc({
          mp4Path: colabRes.master_mp4,
          timeline: { ...timeline, scenes: workerSceneFilter },
          expectedHasAudio: (timeline.audio_tracks || []).length > 0,
          expectedDurationSec: expectedDurWorker > 0 ? expectedDurWorker : null,
          v5Qc: colabRes.v5_qc,
          layoutAudit: workerLayoutAudit,
          strictLayout: workerStrictLayout,
        });
        if (!postQc.passed) {
          return store.commitJobResultAtomic({
            job_id: jobId,
            claim_nonce: claimed.claim_nonce,
            status: 'failed',
            actual_renderer: colabRes.actual_renderer,
            renderer_version: colabRes.renderer_version,
            gpu_device: colabRes.gpu_device,
            acceleration_backend: colabRes.acceleration_backend,
            duration_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)),
            error: {
              code: 'OUTPUT_QC_FAILED',
              message: postQc.failures.map((f) => `${f.code}: ${f.message}`).join('; '),
              details: postQc,
            },
          });
        }
        const committed = store.commitJobResultAtomic({
          job_id: jobId,
          claim_nonce: claimed.claim_nonce,
          status: 'ready',
          actual_renderer: colabRes.actual_renderer,
          renderer_version: colabRes.renderer_version,
          gpu_device: colabRes.gpu_device,
          acceleration_backend: colabRes.acceleration_backend,
          duration_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)),
          warnings: [],
          artifacts,
          metrics: {
            engine: 'v5_unified',
            performance_report: colabRes.performance_report,
            cost_estimate: colabRes.cost_estimate,
            qc: colabRes.v5_qc,
            precompleted_segments_skipped: precompletedSegments.length,
          },
        });
        if (onTelemetry) onTelemetry({ job_id: jobId, engine: 'v5_unified', gpu: colabRes.gpu_device });
        return committed;
      }

      if (requiresBlender && !allowBlender) {
        return store.commitJobResultAtomic({
          job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
          duration_seconds: (Date.now() - t0) / 1000,
          error: { code: 'RENDERER_UNAVAILABLE', message: 'Blender renderer is unavailable or disabled; CPU 2D fallback prohibited' },
        });
      }

      // Check / populate SHA-256-verified 3D plate cache (strictly excluding 2D text/overlays)
      const cacheReport = { plate_3d_hits: 0, plate_3d_misses: 0, scene_2d_hits: 0 };
      const platePaths = {};
      const plateMeta = [];

      for (const sc of selectedScenes) {
        const isScene3D = sc.renderer !== '2d' || (sc.layers || []).some((l) => l.type === 'object_3d');
        if (!isScene3D) continue;
        const rendererVer = sc.renderer === '3d_blender' ? 'blender-5.3.1' : (snap.renderer_version || 'moderngl-5.13.0');
        const pKey = computePlate3DKey({ timeline, scene: sc, rendererVersion: rendererVer });
        const hit = lookupVerifiedCache(store, pKey);
        if (hit.hit) {
          plate3DCacheHits += 1;
          cacheReport.plate_3d_hits += 1;
          platePaths[sc.scene_id] = hit.entry.file_path;
          plateMeta.push({ scene_id: sc.scene_id, cache_key: pKey, hit: true, renderer: hit.entry.metadata?.actual_renderer || null });
          continue;
        }
        cacheReport.plate_3d_misses += 1;

        if (sc.renderer === '3d_blender' && allowBlender && (backend === 'local_2d' || backend === 'hybrid_local')) {
          const bRes = await renderScene3DOnBlender({
            scene: sc,
            width: timeline.width,
            height: timeline.height,
            fps: timeline.fps,
            samples: opts.blenderSamples ?? blenderSamples,
            libraryDir,
            workDir: path.join(jobDir, `p3d_${sc.scene_id}`),
            allowBlender: true,
          });
          const saved = saveVerifiedCache(store, cacheDir, {
            cacheKey: pKey, kind: 'plate_3d', ext: '.mp4', sourcePath: bRes.mp4,
            metadata: { actual_renderer: bRes.actual_renderer, renderer_version: bRes.renderer_version, acceleration_backend: bRes.acceleration_backend },
          });
          platePaths[sc.scene_id] = saved.file_path;
          plateMeta.push({ scene_id: sc.scene_id, cache_key: pKey, hit: false, renderer: bRes.actual_renderer });
          plate3DRenderCount += 1;
        } else if (backend === 'local_2d' || backend === 'hybrid_local') {
          return store.commitJobResultAtomic({
            job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
            duration_seconds: (Date.now() - t0) / 1000,
            error: { code: 'RENDERER_UNAVAILABLE', message: 'True-3D Colab GPU renderer unavailable; silent 2D fallback prohibited' },
          });
        } else if (backend === 'stub') {
          if (opts.simulate === 'renderer_unavailable') {
            return store.commitJobResultAtomic({
              job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
              duration_seconds: (Date.now() - t0) / 1000,
              error: { code: 'RENDERER_UNAVAILABLE', message: 'Stub 3D renderer unavailable; no 2D fallback' },
            });
          }
          const stubPlate = path.join(jobDir, `${pKey}.plate`);
          fs.writeFileSync(mp4Safe(stubPlate), JSON.stringify({ plate_key: pKey, scene_id: sc.scene_id, fov: sc.camera?.fov, seed: timeline.seed }));
          const saved = saveVerifiedCache(store, cacheDir, {
            cacheKey: pKey, kind: 'plate_3d', ext: '.plate', sourcePath: stubPlate,
            metadata: { stub: true, renderer_version: rendererVer },
          });
          platePaths[sc.scene_id] = saved.file_path;
          plateMeta.push({ scene_id: sc.scene_id, cache_key: pKey, hit: false, renderer: 'stub_moderngl_3d' });
          plate3DRenderCount += 1;
        }
      }

      store.updateJobHeartbeat?.(jobId, { stage: 'compositing', progress: 0.6 });

      let mp4Path, sbPath, actualRenderer, rendererVersion, gpuDevice = null, accel = null, metrics = { ...cacheReport, plates: plateMeta };
      const warnings = [];

      if (backend === 'local_2d' || backend === 'hybrid_local') {
        const subsetTimeline = { ...timeline, scenes: selectedScenes };
        const bundlePath = path.join(jobDir, 'bundle.json');
        fs.writeFileSync(bundlePath, JSON.stringify({
          timeline: subsetTimeline,
          output_dir: jobDir,
          library_dir: libraryDir,
          plate_paths: platePaths,
          segment_frames: subsetTimeline.segment_frames || 60,
          segment_cache_dir: path.join(cacheDir, 'segments'),
        }));
        const { stdout } = await execFileAsync(PY_GL, [RENDER_PY, bundlePath], { maxBuffer: 8 * 1024 * 1024, timeout: 240_000 });
        const out = JSON.parse(stdout.trim().split('\n').at(-1));
        mp4Path = out.mp4;
        sbPath = out.storyboard;
        const usedBlenderPlate = plateMeta.some((p) => String(p.renderer || '').startsWith('blender_'));
        actualRenderer = usedBlenderPlate ? `${plateMeta[0].renderer}+${out.qc.actual_renderer}` : out.qc.actual_renderer;
        rendererVersion = out.qc.renderer_version;
        accel = usedBlenderPlate ? 'cpu_cycles+cpu_pillow_libx264' : out.qc.acceleration_backend;
        metrics = { ...metrics, qc: out.qc, precompleted_segments_skipped: precompletedSegments.length };
        if (out.qc.margin_warnings > 0) warnings.push(`margin_warnings:${out.qc.margin_warnings}`);
        if (out.qc.audio_qc?.clipping_detected) warnings.push('audio_clipping_detected');
        const segManifestFile = path.join(jobDir, 'segment_manifest.json');
        if (fs.existsSync(segManifestFile)) {
          persistSegmentCheckpoints(jobId, JSON.parse(fs.readFileSync(segManifestFile, 'utf8')));
        }
      } else {
        mp4Path = path.join(jobDir, 'preview.mp4');
        sbPath = path.join(jobDir, 'storyboard.jpg');
        const payload = JSON.stringify({
          job_id: jobId, scene_ids: claimed.scene_ids, scope: claimed.scope, cache: cacheReport, seed: timeline.seed,
          spec_hash: crypto.createHash('sha256').update(JSON.stringify(selectedScenes)).digest('hex').slice(0, 16),
          precompleted_segments_skipped: precompletedSegments.length,
        });
        fs.writeFileSync(mp4Path, `STUB_MP4:${payload}\n`);
        fs.writeFileSync(sbPath, `STUB_JPG:${payload}\n`);
        const segCount = Math.max(1, Math.ceil(selectedScenes.reduce((a, s) => a + s.duration_frames, 0) / (timeline.segment_frames || 60)));
        const stubSegs = [];
        for (let i = 0; i < segCount; i += 1) {
          const sf = i * (timeline.segment_frames || 60);
          const ef = sf + (timeline.segment_frames || 60);
          const sh = crypto.createHash('sha256').update(`${payload}:seg:${i}`).digest('hex');
          stubSegs.push({ segment_index: i, start_frame: sf, end_frame: ef, sha256: sh });
        }
        persistSegmentCheckpoints(jobId, { segments: stubSegs });
        actualRenderer = requires3D ? 'stub_moderngl_3d' : 'stub_2d_compositor';
        rendererVersion = snap.renderer_version || 'moderngl-5.13.0';
        accel = 'stub_synthetic';
        metrics = { ...metrics, precompleted_segments_skipped: precompletedSegments.length };
      }

      const artifacts = [
        { kind: 'mp4', mime_type: 'video/mp4', file_path: mp4Path, bytes: fs.statSync(mp4Path).size, sha256: sha256File(mp4Path) },
        { kind: 'storyboard', mime_type: 'image/jpeg', file_path: sbPath, bytes: fs.statSync(sbPath).size, sha256: sha256File(sbPath) },
      ];
      for (const [fn, kind] of [['frame_hashes.json', 'frame_hashes'], ['qc_report.json', 'qc_report'], ['audio_qc.json', 'audio_qc'], ['segment_manifest.json', 'segment_manifest']]) {
        const fp = path.join(jobDir, fn);
        if (fs.existsSync(fp)) {
          artifacts.push({ kind, mime_type: 'application/json', file_path: fp, bytes: fs.statSync(fp).size, sha256: sha256File(fp) });
        }
      }

      for (const sc of selectedScenes) {
        const sKey = computeScene2DKey({ timeline, scene: sc });
        saveVerifiedCache(store, cacheDir, {
          cacheKey: sKey, kind: 'scene_2d', ext: '.mp4', sourcePath: mp4Path,
          metadata: { job_id: jobId, scene_id: sc.scene_id },
        });
      }

      const committed = store.commitJobResultAtomic({
        job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'ready',
        actual_renderer: actualRenderer, renderer_version: rendererVersion, gpu_device: gpuDevice,
        acceleration_backend: accel, duration_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)),
        warnings, artifacts, metrics,
      });
      if (onTelemetry) onTelemetry({ job_id: jobId, cache: cacheReport });
      return committed;
    } catch (err) {
      const errArtifacts = [];
      let logArtifactId = null;
      const candidateLog = err?.details?.log_path || path.join(jobDir, 'colab_unified', 'colab_render.log');
      if (candidateLog && fs.existsSync(candidateLog) && fs.statSync(candidateLog).size > 0) {
        const logCopy = path.join(jobDir, 'render_error.log');
        try {
          fs.copyFileSync(candidateLog, logCopy);
          const reg = store.registerInspectionArtifact?.({
            owner_id: claimed.owner_id,
            job_id: jobId,
            project_id: claimed.project_id,
            kind: 'render_log',
            mime_type: 'text/plain',
            file_path: logCopy,
            bytes: fs.statSync(logCopy).size,
            sha256: sha256File(logCopy),
          });
          logArtifactId = reg?.artifact_id || null;
        } catch {}
      }
      return store.commitJobResultAtomic({
        job_id: jobId, claim_nonce: claimed.claim_nonce, status: 'failed', actual_renderer: null,
        duration_seconds: Number(((Date.now() - t0) / 1000).toFixed(3)),
        artifacts: errArtifacts,
        error: {
          code: err?.code || 'RENDER_FAILED',
          message: String(err?.message || err).slice(0, 1600),
          ...(err?.details?.colab_job_id ? { colab_job_id: err.details.colab_job_id } : {}),
          ...(err?.details?.full_error ? { full_error: String(err.details.full_error).slice(-4000) } : {}),
          ...(logArtifactId ? { log_artifact_id: logArtifactId } : {}),
        },
      });
    }
  }

  return {
    processJob,
    cancelActiveJob,
    setAssetService,
    getActiveJobIds: () => [...activeChildren.keys()],
    getStats: () => ({
      plate3DRenderCount,
      plate3DCacheHits,
      backend,
      allowRealGpu,
      allowBlender,
      activeJobIds: [...activeChildren.keys()],
    }),
  };
}

function mp4Safe(p) { return p; }
