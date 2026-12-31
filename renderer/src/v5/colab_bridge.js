// Complete V5 bridge to Google Colab T4 ModernGL renderer (/data/video-studio/colab_render/render-colab.sh).
// Translates full V5 scene specs (camera keyframes, mechanical joints, cutaway, PBR materials, flows, parenting)
// into engine3d/scene.py shots and supports selective uncached batch rendering.
// Never falls back to local CPU 2D when Colab GPU is required and unavailable.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyOutput } from '../colab-v4.js';
import { splitBatch } from '../colab-scene.js';
import crypto from 'node:crypto';
import { V5Error, sanitizeMultiline } from './errors.js';

const execFileAsync = promisify(execFile);
const COLAB_CLI = '/data/video-studio/colab_render/render-colab.sh';
const COLAB_ADC = '/data/state/secrets/colab_adc.json';

export function checkColabAvailability({ allowRealGpu = false } = {}) {
  const cliPresent = fs.existsSync(COLAB_CLI);
  let adcReady = false;
  try {
    if (fs.existsSync(COLAB_ADC)) {
      const st = fs.lstatSync(COLAB_ADC);
      adcReady = st.isFile() && (st.mode & 0o077) === 0;
    }
  } catch {
    adcReady = false;
  }
  const canAllocateOnDemand = Boolean(allowRealGpu && cliPresent && adcReady);
  return {
    cli_present: cliPresent,
    adc_ready: adcReady,
    real_gpu_enabled: Boolean(allowRealGpu),
    available: canAllocateOnDemand,
    configuration: {
      backend: 'colab',
      allow_real_gpu: Boolean(allowRealGpu),
      default_gpu: 'T4',
      strict_no_cpu_fallback: true,
      nvenc_preferred: true,
      gpu_compositor_required: true,
    },
    credentials: {
      cli_present: cliPresent,
      adc_ready: adcReady,
      auth_mode: adcReady ? 'adc_refresh_token' : 'missing',
    },
    runtime_availability: {
      allocation_mode: 'on_demand',
      live_api_checked: false,
      status: canAllocateOnDemand ? 'ready_on_demand' : 'unavailable',
      active_runtimes: null,
      note: 'Status check is read-only; live Colab runtime allocation happens only on render request.',
    },
  };
}

function translateLayerKeyframes(layer, fps) {
  const kfs = layer.keyframes || {};
  const frameSet = new Set();
  for (const tr of Object.values(kfs)) {
    for (const k of tr?.keyframes || []) frameSet.add(Number(k.frame));
  }
  if (!frameSet.size) return undefined;
  const pickAt = (trackName, frame, defVal) => {
    const tr = kfs[trackName];
    if (!tr?.keyframes?.length) return defVal;
    const hit = tr.keyframes.find((k) => Number(k.frame) === frame);
    return hit ? hit.value : defVal;
  };
  const exp = layer.object_3d?.exploded_offset || [0, 0, 0];
  return [...frameSet].sort((a, b) => a - b).map((f) => ({
    t: Number((f / Math.max(1, fps)).toFixed(4)),
    position: [
      Number(pickAt('transform.x', f, layer.transform?.x || 0)) + Number(exp[0] || 0),
      Number(pickAt('transform.y', f, layer.transform?.y || 0)) + Number(exp[1] || 0),
      Number(pickAt('transform.z', f, layer.transform?.z || 0)) + Number(exp[2] || 0),
    ],
    rotation: [
      Number(pickAt('transform.rotation_x', f, layer.transform?.rotation_x || 0)),
      Number(pickAt('transform.rotation_y', f, layer.transform?.rotation_y || 0)),
      Number(pickAt('transform.rotation_z', f, layer.transform?.rotation_z || 0)),
    ],
    scale: [
      Number(pickAt('transform.scale_x', f, layer.transform?.scale_x ?? 1)),
      Number(pickAt('transform.scale_y', f, layer.transform?.scale_y ?? 1)),
      Number(pickAt('transform.scale_z', f, layer.transform?.scale_z ?? 1)),
    ],
    opacity: Number(pickAt('opacity', f, layer.opacity ?? 1)),
  }));
}

function translateCameraKeyframes(scene, fps, duration) {
  const cam = scene.camera || { pos: [0, 1.8, 5], target: [0, 0, 0], fov: 55 };
  const ckfs = cam.keyframes || {};
  const frameSet = new Set([0]);
  for (const tr of Object.values(ckfs)) {
    for (const k of tr?.keyframes || []) frameSet.add(Number(k.frame));
  }
  const pick = (name, frame, defVal) => {
    const tr = ckfs[name];
    if (!tr?.keyframes?.length) return defVal;
    const hit = tr.keyframes.find((k) => Number(k.frame) === frame);
    return hit ? hit.value : defVal;
  };
  return [...frameSet].sort((a, b) => a - b).map((f) => ({
    t: Math.min(duration, Number((f / Math.max(1, fps)).toFixed(4))),
    pos: pick('pos', f, cam.pos || [0, 1.8, 5]),
    target: pick('target', f, cam.target || [0, 0, 0]),
    fov: Number(pick('fov', f, cam.fov ?? 55)),
  }));
}

/**
 * Translate a V5 3d_moderngl / hybrid scene into the exact engine3d/scene.py shot schema.
 * Note: kit-only layers are expressed via `dynamic.kit`, so `objects` only includes
 * non-kit layers that explicitly carry a valid `shape` or `mesh_asset`.
 */
export function buildColabScene3DShot(
  scene,
  fps = 30,
  { width = 1280, height = 720, seed = 11, targetFps = 25, qualityMode = 'preview' } = {},
) {
  const rawDur = scene.duration_frames / Math.max(1, fps);
  const duration = Math.max(0.2, Math.round(rawDur * targetFps) / targetFps);
  const layers3d = (scene.layers || []).filter((l) => l.type === 'object_3d');
  const kitLayer = layers3d.find((l) => l.object_3d?.kit);
  const cutLayer = layers3d.find((l) => l.object_3d?.cutaway?.enabled);

  // Only emit objects that have a concrete shape or mesh_asset (kit owns its own internal parts)
  const objects = layers3d
    .filter((l) => !l.object_3d?.kit && (l.object_3d?.shape || l.object_3d?.mesh_asset))
    .map((l) => {
      const o = l.object_3d || {};
      const exp = o.exploded_offset || [0, 0, 0];
      const params = { ...(o.params || {}) };
      if (o.mesh_asset) params.path = path.basename(o.mesh_asset);
      return {
        id: l.layer_id,
        shape: o.mesh_asset ? (/\.(glb|gltf)$/i.test(o.mesh_asset) ? 'glb' : 'mesh') : o.shape,
        params,
        material: o.material,
        metallic: o.metallic,
        roughness: o.roughness,
        position: o.position || [l.transform?.x || 0, l.transform?.y || 0, l.transform?.z || 0],
        rotation: o.rotation || [l.transform?.rotation_x || 0, l.transform?.rotation_y || 0, l.transform?.rotation_z || 0],
        scale: o.scale ?? [l.transform?.scale_x ?? 1, l.transform?.scale_y ?? 1, l.transform?.scale_z ?? 1],
        parent: o.parent || l.parent_id,
        emissive: o.emissive,
        exploded_offset: o.exploded_offset,
        explode_factor: o.explode_factor ?? 0,
        explode_keys: o.explode_keyframes?.keyframes?.map((k) => ({ t: Number((Number(k.frame) / Math.max(1, fps)).toFixed(4)), value: Number(k.value) })),
        mechanical_constraint: o.mechanical_constraint,
        cutaway_hatch_color: o.cutaway_hatch_color,
        material_keys: o.material_keys,
        cross_section: o.cross_section,
        assembly_keys: o.assembly_keys,
        spin: o.spin || (o.joint?.rpm ? { axis: o.joint.axis || [0, 0, 1], rpm: o.joint.rpm } : undefined),
        keys: translateLayerKeyframes(l, fps),
      };
    });

  // For kit layers, also expose spin/joint reference metadata on returned shot for inspection
  const kitMeta = kitLayer
    ? {
        kit_name: kitLayer.object_3d.kit,
        spin: kitLayer.object_3d.spin || (kitLayer.object_3d.joint?.rpm ? { axis: kitLayer.object_3d.joint.axis || [0, 0, 1], rpm: kitLayer.object_3d.joint.rpm } : undefined),
      }
    : null;

  const flows = (scene.layers || [])
      .filter((l) => l.type === 'particles')
      .map((l) => {
        const rawSz = Number(l.particles?.size || 0.04);
        const worldSz = rawSz > 0.2 ? Math.min(0.06, Math.max(0.015, rawSz * 0.008)) : rawSz;
        return {
          path: [[-1.5, 0, 0], [0, 0.25, 0], [1.5, 0, 0]],
          count: l.particles?.count || 60,
          speed: l.particles?.speed || 1,
          size: worldSz,
          start: Number((l.start_frame / Math.max(1, fps)).toFixed(4)),
          end: Math.min(duration, Number((l.end_frame / Math.max(1, fps)).toFixed(4))),
        };
      });

  const cut = cutLayer?.object_3d?.cutaway
    ? {
        start: Number(((cutLayer.object_3d.cutaway.start_frame ?? 0) / Math.max(1, fps)).toFixed(4)),
        end: Math.min(duration, Number(((cutLayer.object_3d.cutaway.end_frame ?? scene.duration_frames) / Math.max(1, fps)).toFixed(4))),
      }
    : 'default';

  const quality = qualityMode === 'final'
    ? { msaa: 4, shadow: 2048, crf: 14, preset: 'medium', trail: 7 }
    : { msaa: 2, shadow: 1024, crf: 20, preset: 'veryfast', trail: 5 };

  const skyPreset = scene.lighting?.preset || 'studio_dark';
  return {
    seconds: duration,
    scene_id: scene.scene_id,
    kit_meta: kitMeta,
    dynamic: {
      width,
      height,
      fps: targetFps,
      duration,
      seed,
      anchors: Object.fromEntries(
        layers3d.flatMap((l) => Object.entries(l.object_3d?.anchors || {}).map(([an, pt]) => [an, { object: l.object_3d?.part_id || (l.object_3d?.kit ? null : l.layer_id), point: pt }]))
      ),
      style: kitLayer?.object_3d?.look || layers3d.find((l) => l.object_3d?.look)?.object_3d?.look || 'technical',
      quality,
      environment: {
        background: skyPreset === 'studio_light' ? 'light' : 'dark',
        ...(scene.metadata?.environment_3d?.ground_color ? { ground_color: scene.metadata.environment_3d.ground_color } : {}),
        ...(scene.metadata?.environment_3d?.ground_roughness !== undefined ? { ground_roughness: scene.metadata.environment_3d.ground_roughness } : {}),
        ...(scene.metadata?.environment_3d?.ground_metallic !== undefined ? { ground_metallic: scene.metadata.environment_3d.ground_metallic } : {}),
        ...(scene.metadata?.environment_3d?.exposure !== undefined ? { exposure: scene.metadata.environment_3d.exposure } : {}),
      },
      ...(kitLayer?.object_3d?.kit_options?.flow_preroll !== undefined ? { flow_preroll: Boolean(kitLayer.object_3d.kit_options.flow_preroll) } : {}),
      ...(scene.metadata?.environment_3d?.flow_preroll !== undefined ? { flow_preroll: Boolean(scene.metadata.environment_3d.flow_preroll) } : {}),
      ...(kitLayer?.object_3d?.kit_options?.flow_density !== undefined ? { flow_density: Number(kitLayer.object_3d.kit_options.flow_density) } : {}),
      ...(scene.metadata?.environment_3d?.flow_density !== undefined ? { flow_density: Number(scene.metadata.environment_3d.flow_density) } : {}),
      sky: skyPreset,
      ...(kitLayer?.object_3d?.kit ? { kit: { name: kitLayer.object_3d.kit, options: kitLayer.object_3d.kit_options || {} } } : {}),
      objects,
      hide: [],
      actors: [],
      flows,
      camera: translateCameraKeyframes(scene, fps, duration),
      camera_spec: scene.camera || undefined,
      lighting: scene.lighting || undefined,
      cut,
      flow: 'default',
    },
  };
}

/** Selective batch render: submits ONLY uncached 3D scenes in a single Colab T4 job. */
export async function renderSelective3DBatch({
  scenes,
  width = 1280,
  height = 720,
  fps = 30,
  seed = 11,
  qualityMode = 'preview',
  workDir,
  allowRealGpu = false,
  dryRun = false,
  timeoutSeconds = 600,
}) {
  const status = checkColabAvailability({ allowRealGpu });
  if (!dryRun && !status.available) {
    throw new V5Error(
      'RENDERER_UNAVAILABLE',
      'Colab GPU 3D renderer unavailable or disabled; local CPU fallback is strictly prohibited',
      { details: { colab: status } },
    );
  }
  if (!Array.isArray(scenes) || !scenes.length) {
    return { shots: [], skipped: true, dry_run: dryRun };
  }
  fs.mkdirSync(workDir, { recursive: true });
  const boardPath = path.join(workDir, 'board.json');
  const outDir = path.join(workDir, 'colab_out');
  const shots = scenes.map((sc) => buildColabScene3DShot(sc, fps, { width, height, seed, targetFps: 25, qualityMode }));
  const counts = shots.map((s) => Math.max(1, Math.round(s.seconds * 25)));
  fs.writeFileSync(boardPath, JSON.stringify({
    size: [width, height],
    fps: 25,
    engine: 'scene3d',
    shots: shots.map(({ seconds, dynamic }) => ({ seconds, dynamic })),
  }));
  const args = [
    '--board', boardPath, '--gpu', 'T4', '--transfer', 'jupyter',
    '--timeout', String(timeoutSeconds), '--no-retry', '--no-gpu-upgrade', '--output-dir', outDir,
  ];
  if (dryRun) args.push('--dry-run');
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, COLAB_ADC_PATH: COLAB_ADC };
  const { stdout } = await execFileAsync(COLAB_CLI, args, {
    cwd: workDir,
    env,
    maxBuffer: 8 * 1024 * 1024,
    timeout: (timeoutSeconds + 60) * 1000,
  });
  if (dryRun) {
    return {
      ...JSON.parse(stdout),
      translated_scene_ids: shots.map((s) => s.scene_id),
      translated_shot_count: shots.length,
      translated_shots: shots,
    };
  }

  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'performance_report.json'), 'utf8'));
  const probe = JSON.parse(fs.readFileSync(path.join(outDir, 'probe.json'), 'utf8'));
  const master = path.join(outDir, 'master.mp4');
  await verifyOutput(report, master, counts.reduce((a, b) => a + b, 0));
  const clips = await splitBatch(master, workDir, probe.scene_tracks, counts);
  return {
    master_mp4: master,
    performance_report: report,
    report,
    probe,
    clips: clips.map((c, i) => ({ scene_id: shots[i].scene_id, mp4: c.mp4, track: c.track, frames: counts[i] })),
    actual_renderer: `colab_t4_moderngl (${report.egl_renderer})`,
    gpu_device: report.gpu_name,
    acceleration_backend: report.egl_version,
  };
}

export async function renderScene3DOnColab({ scene, width, height, fps, seed = 11, workDir, allowRealGpu = false, dryRun = false }) {
  const res = await renderSelective3DBatch({ scenes: [scene], width, height, fps, seed, workDir, allowRealGpu, dryRun });
  if (dryRun) return res;
  return {
    master_mp4: res.clips[0]?.mp4 || res.master_mp4,
    report: res.report,
    probe: res.probe,
    actual_renderer: res.actual_renderer,
    gpu_device: res.gpu_device,
    acceleration_backend: res.acceleration_backend,
  };
}


const GPU_CU_RATES_PER_HOUR = {
  T4: 1.96,
  L4: 4.82,
  A100: 11.77,
  H100: 25.0,
};

/** Estimate Colab render time and Compute Units (always labeled estimated: true). */
export function estimateRenderCost({ timeline, sceneIds = null, gpu = 'T4', mode = 'preview' } = {}) {
  const chosenGpu = GPU_CU_RATES_PER_HOUR[String(gpu || 'T4').toUpperCase()] ? String(gpu || 'T4').toUpperCase() : 'T4';
  const cuRatePerHr = GPU_CU_RATES_PER_HOUR[chosenGpu];
  const scenes = (timeline?.scenes || []).filter((sc) => !sceneIds?.length || sceneIds.includes(sc.scene_id));
  const fps = Math.max(1, Number(timeline?.fps || 30));
  const width = Math.max(64, Number(timeline?.width || 1280));
  const height = Math.max(64, Number(timeline?.height || 720));
  const totalFrames = scenes.reduce((acc, sc) => acc + Math.max(1, Number(sc.duration_frames || 0)), 0);
  const megapixels = (width * height) / 1_000_000;
  const count3d = scenes.filter((sc) => sc.renderer !== '2d' || (sc.layers || []).some((l) => l.type === 'object_3d')).length;
  const count2d = scenes.length - count3d;
  const frames3d = scenes
    .filter((sc) => sc.renderer !== '2d' || (sc.layers || []).some((l) => l.type === 'object_3d'))
    .reduce((acc, sc) => acc + Math.max(1, Number(sc.duration_frames || 0)), 0);
  const frames2d = Math.max(0, totalFrames - frames3d);

  // Reference throughput heuristics grounded in prior live T4 720p ~15 FPS + ~30s boot/EGL setup
  const setupSeconds = 35;
  const resScale = Math.max(0.5, megapixels / (1280 * 720 / 1_000_000));
  const ssMult = Number(timeline?.supersample || 1) === 2 ? 2.4 : 1.0;
  const qualMult = mode === 'final' ? 1.45 : 1.0;
  const fps3d = Math.max(2, 14.5 / resScale / qualMult);
  const fps2d = Math.max(4, 24.0 / Math.sqrt(resScale) / ssMult);
  const estRenderSeconds = Number((frames3d / fps3d + frames2d / fps2d).toFixed(2));
  const estTransferSeconds = Number(Math.max(4, (totalFrames / fps) * 0.6).toFixed(2));
  const estTotalSeconds = Number((setupSeconds + estRenderSeconds + estTransferSeconds).toFixed(2));
  const estCu = Number(((estTotalSeconds / 3600) * cuRatePerHr).toFixed(5));

  return {
    estimated: true,
    billing_api_exposed: false,
    cu_rate_note: 'Estimated reference burn rate; Google Colab REST API does not expose live CU balance',
    gpu: chosenGpu,
    cu_per_hour_reference: cuRatePerHr,
    mode,
    width,
    height,
    fps,
    total_frames: totalFrames,
    duration_seconds: Number((totalFrames / fps).toFixed(3)),
    scene_mix: { total: scenes.length, scenes_2d: count2d, scenes_3d: count3d, frames_2d: frames2d, frames_3d: frames3d },
    estimated_setup_seconds: setupSeconds,
    estimated_render_seconds: estRenderSeconds,
    estimated_transfer_seconds: estTransferSeconds,
    estimated_total_seconds: estTotalSeconds,
    estimated_compute_units: estCu,
  };
}

/**
 * Resolve all owner-private V5 assets (ast_..., asset://ast_..., av_..., registered names)
 * and legacy library/ files into a temporary cloned timeline + bundledAssetFiles map.
 * Never mutates the stored project JSON and enforces strict owner isolation.
 */
export function resolveOwnerAssetsForColab(timeline, { assetService = null, ownerId = null, libraryDir = '/data/spikes/studio/library' } = {}) {
  const cloned = structuredClone(timeline);
  const bundledAssetFiles = {};
  const mappedRefs = new Map();
  const resolvedDetails = [];

  function resolveOne(ref, fieldPath, preferredVersion = null) {
    if (!ref || typeof ref !== 'string') return ref;
    const raw = ref.trim();
    if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('synth:') || raw.startsWith('bed:')) return ref;
    const cacheKey = preferredVersion ? `${raw}@${preferredVersion}` : raw;
    if (mappedRefs.has(cacheKey)) return mappedRefs.get(cacheKey);

    let hit = null;
    if (assetService && ownerId && typeof assetService.resolveAssetFile === 'function') {
      // Prefer immutable version_id if layer explicitly pinned asset_version
      if (preferredVersion && /^av_[a-z0-9]+$/i.test(preferredVersion)) {
        hit = assetService.resolveAssetFile(ownerId, preferredVersion);
        if (!hit) {
          throw new V5Error('ASSET_NOT_FOUND', `Pinned asset version '${preferredVersion}' not found for owner`, { field: fieldPath });
        }
      }
      if (!hit) hit = assetService.resolveAssetFile(ownerId, raw, { autoRegister: true });
    } else if (libraryDir) {
      const base = path.basename(raw.replace(/^asset:\/\//i, ''));
      if (base && !base.includes('..')) {
        const full = path.join(libraryDir, base);
        if (fs.existsSync(full)) {
          hit = { asset_id: null, version_id: null, name: base, storage_path: full, ext: path.extname(full), bytes: fs.statSync(full).size, source: 'library' };
        }
      }
    }

    if (!hit || !hit.storage_path || !fs.existsSync(hit.storage_path)) {
      throw new V5Error('ASSET_NOT_FOUND', `Referenced asset '${raw}' not found in owner catalog or library`, { field: fieldPath });
    }
    const ext = (hit.ext || path.extname(hit.storage_path) || path.extname(hit.name || '') || '').toLowerCase();
    const safeBase = hit.asset_id
      ? `${hit.asset_id}${hit.version_id ? '_' + hit.version_id : ''}${ext}`.replace(/[^A-Za-z0-9._-]/g, '_')
      : path.basename(hit.name || hit.storage_path).replace(/[^A-Za-z0-9._-]/g, '_');
    bundledAssetFiles[safeBase] = hit.storage_path;
    mappedRefs.set(cacheKey, safeBase);
    resolvedDetails.push({
      original_ref: raw,
      bundled_name: safeBase,
      source: hit.source,
      asset_id: hit.asset_id || null,
      version_id: hit.version_id || hit.current_version_id || null,
      bytes: hit.bytes || fs.statSync(hit.storage_path).size,
    });
    return safeBase;
  }

  const scanLayer = (ly, prefix) => {
    if (!ly || typeof ly !== 'object') return;
    if (ly.asset_src) ly.asset_src = resolveOne(ly.asset_src, `${prefix}.asset_src`, ly.asset_version || null);
    if (ly.object_3d?.mesh_asset) ly.object_3d.mesh_asset = resolveOne(ly.object_3d.mesh_asset, `${prefix}.object_3d.mesh_asset`);
  };
  for (const sc of cloned.scenes || []) {
    if (sc.post_grade?.lut_cube_asset) {
      sc.post_grade.lut_cube_asset = resolveOne(sc.post_grade.lut_cube_asset, `scenes.${sc.scene_id}.post_grade.lut_cube_asset`);
    }
    for (const ly of sc.layers || []) scanLayer(ly, `scenes.${sc.scene_id}.layers.${ly.layer_id}`);
  }
  for (const ly of cloned.persistent_layers || []) scanLayer(ly, `persistent_layers.${ly.layer_id}`);
  for (const nc of cloned.nested_compositions || []) {
    for (const ly of nc.layers || []) scanLayer(ly, `nested_compositions.${nc.comp_id}.layers.${ly.layer_id}`);
  }
  for (const tr of cloned.audio_tracks || []) {
    if (tr.asset_src) tr.asset_src = resolveOne(tr.asset_src, `audio_tracks.${tr.track_id}.asset_src`, tr.asset_version || null);
  }
  return { timeline: cloned, bundledAssetFiles, resolvedDetails };
}


function _isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^fc|^fd|^fe80:/i.test(h)) return true;
  return false;
}

function _extForContentType(contentType, urlPathname) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
    'audio/ogg': '.ogg',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
  };
  if (map[ct]) return map[ct];
  const ext = path.extname(String(urlPathname || '')).toLowerCase();
  if (/^\.(mp3|wav|m4a|aac|ogg|jpg|jpeg|png|webp|gif|mp4|webm|glb|gltf|obj|cube|ttf)$/.test(ext)) return ext;
  return '.bin';
}

/**
 * Server-side pre-fetch of any external http(s):// asset_src references before Colab dispatch.
 * Rewrites cloned timeline asset_src entries to local bundled filenames so Colab workers never
 * depend on external signed URLs at runtime. SSRF-guarded against loopback/private networks.
 */
export async function prefetchExternalAssetsForColab(
  timeline,
  { destDir, maxFileBytes = 50 * 1024 * 1024, timeoutMs = 30000, allowLocalhostForTests = false } = {},
) {
  const cloned = structuredClone(timeline);
  const bundledAssetFiles = {};
  const fetchedMap = new Map();
  const fetchedDetails = [];

  async function fetchOne(ref, fieldPath) {
    if (!ref || typeof ref !== 'string') return ref;
    const raw = ref.trim();
    if (!/^https?:\/\//i.test(raw)) return ref;
    if (fetchedMap.has(raw)) return fetchedMap.get(raw);

    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new V5Error('ASSET_NOT_FOUND', `Invalid external asset URL for ${fieldPath}`, { field: fieldPath });
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new V5Error('ASSET_NOT_FOUND', `Unsupported asset URL scheme for ${fieldPath}`, { field: fieldPath });
    }
    if (!allowLocalhostForTests && _isPrivateHost(parsed.hostname)) {
      throw new V5Error('ASSET_NOT_FOUND', `Blocked private/loopback host for external asset ${fieldPath}`, { field: fieldPath });
    }

    let res;
    try {
      res = await fetch(raw, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    } catch (err) {
      throw new V5Error(
        'ASSET_NOT_FOUND',
        `Failed to fetch external asset for ${fieldPath}: ${err?.name === 'TimeoutError' ? 'timeout' : String(err?.message || err)}`,
        { field: fieldPath },
      );
    }
    if (!res.ok) {
      throw new V5Error(
        'ASSET_NOT_FOUND',
        `Failed to fetch external asset for ${fieldPath}: HTTP ${res.status} ${res.statusText || ''}`.trim(),
        { field: fieldPath, details: { http_status: res.status } },
      );
    }
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > maxFileBytes) {
      throw new V5Error('ASSET_NOT_FOUND', `External asset for ${fieldPath} exceeds ${maxFileBytes} byte limit`, { field: fieldPath });
    }
    const chunks = [];
    let total = 0;
    const reader = res.body?.getReader?.();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxFileBytes) {
          try { await reader.cancel(); } catch {}
          throw new V5Error('ASSET_NOT_FOUND', `External asset for ${fieldPath} exceeded ${maxFileBytes} byte limit while streaming`, { field: fieldPath });
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const ab = await res.arrayBuffer();
      total = ab.byteLength;
      if (total > maxFileBytes) {
        throw new V5Error('ASSET_NOT_FOUND', `External asset for ${fieldPath} exceeds ${maxFileBytes} byte limit`, { field: fieldPath });
      }
      chunks.push(Buffer.from(ab));
    }
    if (total === 0) {
      throw new V5Error('ASSET_NOT_FOUND', `External asset for ${fieldPath} returned empty body`, { field: fieldPath });
    }

    const buf = Buffer.concat(chunks);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const ext = _extForContentType(res.headers.get('content-type'), parsed.pathname);
    const fileName = `ext_${sha.slice(0, 12)}${ext}`;
    fs.mkdirSync(destDir, { recursive: true });
    const outPath = path.join(destDir, fileName);
    fs.writeFileSync(outPath, buf);

    bundledAssetFiles[fileName] = outPath;
    fetchedMap.set(raw, fileName);
    fetchedDetails.push({
      field: fieldPath,
      bundled_name: fileName,
      bytes: total,
      sha256: sha,
      content_type: res.headers.get('content-type') || null,
    });
    return fileName;
  }

  for (const tr of cloned.audio_tracks || []) {
    if (tr?.asset_src) tr.asset_src = await fetchOne(tr.asset_src, `audio_tracks.${tr.track_id || 'track'}.asset_src`);
  }
  const scanLayers = async (layers, prefix) => {
    for (const ly of layers || []) {
      if (ly?.asset_src) ly.asset_src = await fetchOne(ly.asset_src, `${prefix}.${ly.layer_id || 'layer'}.asset_src`);
    }
  };
  for (const sc of cloned.scenes || []) {
    await scanLayers(sc.layers, `scenes.${sc.scene_id || 'scene'}.layers`);
  }
  await scanLayers(cloned.persistent_layers, 'persistent_layers');
  for (const nc of cloned.nested_compositions || []) {
    await scanLayers(nc.layers, `nested_compositions.${nc.comp_id || 'comp'}.layers`);
  }
  return { timeline: cloned, bundledAssetFiles, fetchedDetails };
}

/** Build a unified V5 Colab board (handles 2D, 3D, and mixed timelines). */
export function buildV5UnifiedColabBoard({
  timeline,
  sceneIds = null,
  gpu = 'T4',
  qualityMode = 'preview',
  startFrame = null,
  endFrame = null,
  precompletedSegments = [],
  preRenderedPlates = {},
  preRenderedSegmentFiles = {},
  bundledAudioFiles = {},
  bundledAssetFiles = {},
  useGpuCompositor = true,
  requireGpu = true,
  preferNvenc = true,
} = {}) {
  const chosenScenes = (timeline?.scenes || []).filter((sc) => !sceneIds?.length || sceneIds.includes(sc.scene_id));
  const subTimeline = { ...timeline, scenes: chosenScenes };
  const fps = Math.max(1, Number(subTimeline.fps || 30));
  const width = Number(subTimeline.width || 1280);
  const height = Number(subTimeline.height || 720);
  const totalFrames = chosenScenes.reduce((acc, sc) => acc + Math.max(1, Number(sc.duration_frames || 0)), 0);
  const segStart = startFrame == null ? 0 : Math.max(0, Number(startFrame));
  const segEnd = endFrame == null ? totalFrames : Math.min(totalFrames, Number(endFrame));
  const frameCount = Math.max(1, segEnd - segStart);
  const seconds = Number((frameCount / fps).toFixed(6));

  const scene3dShots = chosenScenes
    .filter((sc) => !preRenderedPlates?.[sc.scene_id] && (sc.renderer !== '2d' || (sc.layers || []).some((l) => l.type === 'object_3d')))
    .map((sc) => buildColabScene3DShot(sc, fps, {
      width,
      height,
      seed: Number(subTimeline.seed ?? 11),
      targetFps: fps,
      qualityMode,
    }));

  const assetSet = new Set();
  for (const sc of chosenScenes) {
    for (const ly of sc.layers || []) {
      const a = ly.asset_src;
      if (a && typeof a === 'string' && !a.startsWith('http://') && !a.startsWith('https://') && !a.startsWith('synth:') && !a.startsWith('bed:') && !a.includes('..')) {
        assetSet.add(path.basename(a));
      }
      const ma = ly.object_3d?.mesh_asset;
      if (ma && typeof ma === 'string' && !ma.includes('..')) {
        assetSet.add(path.basename(ma));
      }
    }
  }
  for (const tr of subTimeline.audio_tracks || []) {
    const a = tr.asset_src;
    if (a && typeof a === 'string' && !a.startsWith('http://') && !a.startsWith('https://') && !a.startsWith('synth:') && !a.startsWith('bed:') && !a.includes('..')) {
      assetSet.add(path.basename(a));
    }
  }

  return {
    engine: 'v5_unified',
    gpu: String(gpu || 'T4').toUpperCase(),
    size: [width % 2 === 0 ? width : width + 1, height % 2 === 0 ? height : height + 1],
    fps,
    shots: [{ seconds, scene: 'out' }],
    timeline: subTimeline,
    scene3d_shots: scene3dShots,
    assets: [...assetSet].sort(),
    precompleted_segments: Array.isArray(precompletedSegments) ? precompletedSegments : [],
    pre_rendered_plates: preRenderedPlates && typeof preRenderedPlates === 'object' ? preRenderedPlates : {},
    pre_rendered_segments_files: preRenderedSegmentFiles && typeof preRenderedSegmentFiles === 'object' ? preRenderedSegmentFiles : {},
    bundled_audio_files: bundledAudioFiles && typeof bundledAudioFiles === 'object' ? bundledAudioFiles : {},
    bundled_asset_files: bundledAssetFiles && typeof bundledAssetFiles === 'object' ? bundledAssetFiles : {},
    start_frame: startFrame,
    end_frame: endFrame,
    segment_frames: Number(subTimeline.segment_frames || 60),
    use_gpu_compositor: Boolean(useGpuCompositor),
    require_gpu: Boolean(requireGpu),
    prefer_nvenc: Boolean(preferNvenc),
    expected_frames: frameCount,
  };
}

function runColabCliSpawn(args, { cwd, env, timeoutMs, onChild }) {
  return new Promise((resolve, reject) => {
    const child = spawn(COLAB_CLI, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (typeof onChild === 'function') onChild(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch {}
      reject(new V5Error('RENDER_FAILED', 'Colab CLI render timed out'));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-8 * 1024 * 1024); });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-2 * 1024 * 1024); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const combined = `${stdout ? stdout + '\n' : ''}${stderr || ''}`;
      const logPath = path.join(cwd, 'colab_render.log');
      const redactedLog = sanitizeMultiline(combined, 200_000);
      try { fs.writeFileSync(logPath, redactedLog, 'utf8'); } catch {}
      const jobMatch = combined.match(/\b(v4-\d{8}-\d{6}-[a-f0-9]+)\b/);
      const colabJobId = jobMatch ? jobMatch[1] : null;
      if (code === 0) return resolve({ stdout, stderr, logPath, colabJobId });
      const errLines = stderr.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const rootErr = [...errLines].reverse().find((l) => /(?:FileNotFoundError|JupyterExecutionError|RuntimeError|ValueError|TimeoutError|KeyError|TypeError|ImportError|ERROR|FAIL|MISMATCH)/i.test(l));
      const fullErr = sanitizeMultiline(stderr || stdout, 4000);
      const msgTail = (stderr || stdout).slice(-1400).trim();
      const detail = rootErr ? `${rootErr} | tail: ${msgTail}` : msgTail;
      reject(new V5Error(
        'RENDER_FAILED',
        `Colab CLI exited with code ${code}${signal ? ' (' + signal + ')' : ''}${colabJobId ? ' [' + colabJobId + ']' : ''}: ${detail}`,
        { details: { colab_job_id: colabJobId, full_error: fullErr, log_path: logPath } },
      ));
    });
  });
}

/** Render an entire V5 timeline (2D, 3D, or mixed) via the unified Colab GPU engine. */
/**
 * Host-side portable TTS pre-synthesis helper (Phase 10).
 * Clones the timeline, synthesizes any `tts_text` tracks on InstaBox (reusing SHA-256 tts_cache),
 * writes portable `.mp3` assets into `assetsDir`, and returns `{ timeline, bundledAudioFiles, generated }`.
 * Never mutates the caller's editable project JSON.
 */
export function preparePortableAudioBundle(timeline, { assetsDir, pythonBin = '/data/video-studio/.venv/bin/python' } = {}) {
  const tracks = timeline?.audio_tracks || [];
  const needsTts = tracks.some((t) => t && t.tts_text && !t.asset_src);
  if (!needsTts) {
    return { timeline, bundledAudioFiles: {}, generated: [] };
  }
  const outDir = assetsDir || fs.mkdtempSync('/tmp/v5_tts_bundle_');
  fs.mkdirSync(outDir, { recursive: true });
  const inJson = path.join(outDir, '_in_timeline.json');
  const outJson = path.join(outDir, '_out_timeline.json');
  fs.writeFileSync(inJson, JSON.stringify(timeline, null, 2));
  const audioPy = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/audio_mix.py');
  const proc = spawnSync(pythonBin, [audioPy, '--prepare-tts', inJson, outJson, outDir], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env },
  });
  if (proc.status !== 0) {
    throw new V5Error('RENDER_FAILED', `Portable TTS pre-synthesis failed: ${(proc.stderr || proc.stdout || '').trim().slice(-300)}`);
  }
  const info = JSON.parse((proc.stdout || '{}').trim().split('\n').pop() || '{}');
  const resolvedTl = JSON.parse(fs.readFileSync(outJson, 'utf8'));
  return {
    timeline: resolvedTl,
    bundledAudioFiles: info.bundled_audio_files || {},
    generated: info.generated || [],
  };
}

export async function renderV5TimelineOnColab({
  timeline,
  sceneIds = null,
  workDir,
  gpu = 'T4',
  qualityMode = 'preview',
  allowRealGpu = false,
  dryRun = false,
  timeoutSeconds = null,
  startFrame = null,
  endFrame = null,
  precompletedSegments = [],
  preRenderedPlates = {},
  preRenderedSegmentFiles = {},
  bundledAudioFiles: inputBundledAudioFiles = {},
  bundledAssetFiles = {},
  assetService = null,
  ownerId = null,
  libraryDir = '/data/spikes/studio/library',
  onChild = null,
} = {}) {
  const status = checkColabAvailability({ allowRealGpu });
  if (!dryRun && !status.available) {
    throw new V5Error(
      'RENDERER_UNAVAILABLE',
      'Colab GPU renderer unavailable or disabled (STUDIO_ALLOW_REAL_GPU=0); local CPU fallback is strictly prohibited',
      { details: { colab: status, no_cpu_fallback: true } },
    );
  }
  const chosenGpu = String(gpu || 'T4').toUpperCase();
  const costEstimate = estimateRenderCost({ timeline, sceneIds, gpu: chosenGpu, mode: qualityMode });
  fs.mkdirSync(workDir, { recursive: true });
  const chosenScenesForBudget = (timeline?.scenes || []).filter((sc) => !sceneIds?.length || sceneIds.includes(sc.scene_id));
  const totalFramesBudget = chosenScenesForBudget.reduce((a, sc) => a + Math.max(1, Number(sc.duration_frames || 0)), 0);
  const effectiveTimeoutSeconds = timeoutSeconds != null
    ? Math.max(60, Math.min(2400, Number(timeoutSeconds)))
    : Math.max(600, Math.min(2400, Math.ceil(180 + totalFramesBudget * 0.08)));

  let effectiveTimeline = timeline;
  let bundledAudioFiles = { ...(inputBundledAudioFiles || {}) };
  let resolvedAssets = { ...(bundledAssetFiles || {}) };
  if (assetService && ownerId) {
    const ar = resolveOwnerAssetsForColab(effectiveTimeline, { assetService, ownerId, libraryDir });
    effectiveTimeline = ar.timeline;
    resolvedAssets = { ...resolvedAssets, ...ar.bundledAssetFiles };
  }
  if (!dryRun) {
    const extRes = await prefetchExternalAssetsForColab(effectiveTimeline, { destDir: path.join(workDir, 'fetched_assets') });
    effectiveTimeline = extRes.timeline;
    resolvedAssets = { ...resolvedAssets, ...extRes.bundledAssetFiles };
  }
  if (!dryRun && (effectiveTimeline?.audio_tracks || []).some((t) => t && t.tts_text && !t.asset_src)) {
    const prep = preparePortableAudioBundle(effectiveTimeline, { assetsDir: path.join(workDir, 'bundled_audio') });
    effectiveTimeline = prep.timeline;
    bundledAudioFiles = { ...bundledAudioFiles, ...(prep.bundledAudioFiles || {}) };
  }
  const board = buildV5UnifiedColabBoard({
    timeline: effectiveTimeline,
    sceneIds,
    gpu: chosenGpu,
    qualityMode,
    startFrame,
    endFrame,
    precompletedSegments,
    preRenderedPlates,
    preRenderedSegmentFiles,
    bundledAudioFiles,
    bundledAssetFiles: resolvedAssets,
    useGpuCompositor: true,
    requireGpu: true,
    preferNvenc: true,
  });
  const boardPath = path.join(workDir, 'board.json');
  const outDir = path.join(workDir, 'colab_out');
  fs.writeFileSync(boardPath, JSON.stringify(board, null, 2));

  const args = [
    '--board', boardPath,
    '--gpu', chosenGpu,
    '--transfer', 'jupyter',
    '--timeout', String(effectiveTimeoutSeconds),
    '--no-retry',
    '--no-gpu-upgrade',
    '--output-dir', outDir,
  ];
  if (dryRun) args.push('--dry-run');
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, COLAB_ADC_PATH: COLAB_ADC };
  const { stdout, logPath: cliLogPath, colabJobId } = await runColabCliSpawn(args, {
    cwd: workDir,
    env,
    timeoutMs: (effectiveTimeoutSeconds + 60) * 1000,
    onChild,
  });

  if (dryRun) {
    return {
      ...JSON.parse(stdout),
      engine: 'v5_unified',
      cost_estimate: costEstimate,
      board_summary: {
        size: board.size,
        fps: board.fps,
        expected_frames: board.expected_frames,
        scene3d_shot_count: board.scene3d_shots.length,
        asset_count: board.assets.length,
        bundled_asset_count: Object.keys(board.bundled_asset_files || {}).length,
        precompleted_segments: board.precompleted_segments.length,
        pre_rendered_plate_count: Object.keys(board.pre_rendered_plates || {}).length,
        pre_rendered_segment_count: Object.keys(board.pre_rendered_segments_files || {}).length,
      },
    };
  }

  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'performance_report.json'), 'utf8'));
  const probe = JSON.parse(fs.readFileSync(path.join(outDir, 'probe.json'), 'utf8'));
  const master = path.join(outDir, 'master.mp4');
  await verifyOutput(report, master, board.expected_frames);

  const v5Qc = probe.v5_qc || null;
  const segmentManifest = probe.segment_manifest || null;
  const v5Tracks = probe.v5_tracks || null;
  return {
    master_mp4: master,
    log_path: cliLogPath,
    colab_job_id: colabJobId,
    performance_report: report,
    report,
    probe,
    v5_qc: v5Qc,
    v5_tracks: v5Tracks,
    v5_frame_hashes: probe.v5_frame_hashes || null,
    storyboard_jpg: fs.existsSync(path.join(outDir, 'storyboard.jpg')) ? path.join(outDir, 'storyboard.jpg') : null,
    plate_3d_mp4: fs.existsSync(path.join(outDir, 'plate_3d.mp4')) ? path.join(outDir, 'plate_3d.mp4') : null,
    segments_cache_tar: fs.existsSync(path.join(outDir, 'segments_cache.tar')) ? path.join(outDir, 'segments_cache.tar') : null,
    segment_manifest: segmentManifest,
    cost_estimate: costEstimate,
    actual_renderer: v5Qc?.actual_renderer || `colab_${chosenGpu.toLowerCase()}_v5_unified (${report.egl_renderer})`,
    renderer_version: v5Qc?.renderer_version || '4.1.0',
    gpu_device: report.gpu_name,
    acceleration_backend: v5Qc?.acceleration_backend || report.egl_version,
  };
}
