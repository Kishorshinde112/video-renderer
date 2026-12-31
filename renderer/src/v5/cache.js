// Content-addressed selective render cache with SHA-256 verification and full dependency keys.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

function stableJson(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableJson).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

/**
 * Compute 3D plate cache key — intentionally EXCLUDES 2D text, captions, and graphic overlays
 * so text/overlay edits always reuse cached 3D plates.
 */
export function computePlate3DKey({ timeline, scene, rendererVersion = 'moderngl-5.13.0', assetHashes = {} }) {
  const objects3d = (scene.layers || [])
    .filter((l) => l.type === 'object_3d')
    .map((l) => ({
      layer_id: l.layer_id,
      object_id: l.object_id || null,
      transform: l.transform,
      object_3d: l.object_3d,
      keyframes: l.keyframes,
      start_frame: l.start_frame,
      end_frame: l.end_frame,
      asset_hash: l.object_3d?.mesh_asset ? (assetHashes[l.object_3d.mesh_asset] || l.asset_version || null) : null,
    }));
  const payload = {
    kind: 'plate_3d',
    renderer: scene.renderer,
    renderer_version: rendererVersion,
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    seed: timeline.seed,
    color_space: timeline.color_space,
    duration_frames: scene.duration_frames,
    camera: scene.camera,
    lighting: scene.lighting || null,
    background_color: scene.background_color,
    objects3d,
  };
  return `p3d_${sha256Hex(stableJson(payload)).slice(0, 32)}`;
}

export function computeScene2DKey({ timeline, scene, plate3dKey = null, rendererVersion = 'v5-2d-1.0.0', fontsHash = 'inter-noto-v1', assetHashes = {} }) {
  const payload = {
    kind: 'scene_2d',
    renderer_version: rendererVersion,
    fonts_hash: fontsHash,
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    seed: timeline.seed,
    color_space: timeline.color_space,
    scene_id: scene.scene_id,
    duration_frames: scene.duration_frames,
    background_color: scene.background_color,
    transition_in: scene.transition_in,
    transition_out: scene.transition_out,
    camera: scene.camera,
    layers: scene.layers,
    constraints: scene.constraints,
    plate3d_key: plate3dKey,
    asset_hashes: assetHashes,
  };
  return `s2d_${sha256Hex(stableJson(payload)).slice(0, 32)}`;
}

export function computeAudioKey({ audioTracks, masterAudio = null, fps, totalFrames, assetHashes = {} }) {
  return `aud_${sha256Hex(stableJson({ audioTracks, masterAudio, fps, totalFrames, assetHashes })).slice(0, 32)}`;
}

/**
 * Compute visual-only timeline key (excludes `audio_tracks` and `master_audio`).
 * Enables zero-rerender `-c:v copy` audio-only remux when no layer uses `audio_reactive.enabled`.
 */
export function timelineUsesAudioReactive(timeline) {
  for (const sc of timeline?.scenes || []) {
    for (const ly of sc.layers || []) {
      if (ly.audio_reactive?.enabled) return true;
    }
  }
  for (const ly of timeline?.persistent_layers || []) {
    if (ly.audio_reactive?.enabled) return true;
  }
  return false;
}

export function computeVisualTimelineKey({ timeline, rendererVersion = 'v5-2d-4.2.0', fontsHash = 'inter-noto-v1', assetHashes = {} }) {
  const payload = {
    kind: 'visual_timeline',
    renderer_version: rendererVersion,
    fonts_hash: fontsHash,
    width: timeline.width,
    height: timeline.height,
    fps: timeline.fps,
    seed: timeline.seed,
    color_space: timeline.color_space,
    background_color: timeline.background_color,
    supersample: timeline.supersample || 1,
    persistent_layers: timeline.persistent_layers || [],
    scenes: timeline.scenes || [],
    asset_hashes: assetHashes,
  };
  return `vis_${sha256Hex(stableJson(payload)).slice(0, 32)}`;
}

export function lookupVerifiedCache(store, cacheKey) {
  const entry = store.getCacheEntry(cacheKey);
  if (!entry) return { hit: false, reason: 'miss' };
  if (!fs.existsSync(entry.file_path)) return { hit: false, reason: 'missing_file' };
  const actualSha = sha256File(entry.file_path);
  if (actualSha !== entry.sha256) return { hit: false, reason: 'checksum_mismatch' };
  store.touchCacheHit(cacheKey);
  return {
    hit: true,
    entry: {
      ...entry,
      metadata: JSON.parse(entry.metadata_json || '{}'),
    },
  };
}

export function saveVerifiedCache(store, cacheDir, { cacheKey, kind, ext, sourcePath, metadata = {} }) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, `${cacheKey}${ext}`);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.copyFileSync(sourcePath, tmp);
  fs.renameSync(tmp, dest);
  const sha = sha256File(dest);
  const bytes = fs.statSync(dest).size;
  store.putCacheEntry({ cache_key: cacheKey, kind, file_path: dest, sha256: sha, bytes, metadata });
  pruneCache(store, {
    maxBytes: Number(process.env.STUDIO_CACHE_MAX_BYTES || 512 * 1024 * 1024),
    maxEntries: Number(process.env.STUDIO_CACHE_MAX_ENTRIES || 200),
  });
  return { cache_key: cacheKey, file_path: dest, sha256: sha, bytes };
}

/** Evict oldest cache entries (by last_hit_at/created_at) and unlink files when over limit. */
export function pruneCache(store, { maxBytes = 512 * 1024 * 1024, maxEntries = 200 } = {}) {
  if (!store?.listCacheEntriesOldest || !store?.deleteCacheEntry) return { evicted: 0, freed_bytes: 0 };
  const entries = store.listCacheEntriesOldest();
  let totalBytes = entries.reduce((acc, e) => acc + Number(e.bytes || 0), 0);
  let remaining = entries.length;
  let evicted = 0;
  let freed = 0;
  for (const e of entries) {
    if (remaining <= maxEntries && totalBytes <= maxBytes) break;
    try { if (e.file_path && fs.existsSync(e.file_path)) fs.unlinkSync(e.file_path); } catch {}
    store.deleteCacheEntry(e.cache_key);
    totalBytes -= Number(e.bytes || 0);
    freed += Number(e.bytes || 0);
    remaining -= 1;
    evicted += 1;
  }
  return { evicted, freed_bytes: freed, remaining_entries: remaining, remaining_bytes: Math.max(0, totalBytes) };
}

/** Safely remove stale tmp_* directories inside dataDir only. */
export function cleanupStaleTempDirs(dataDir, maxAgeMs = 3600_000) {
  const removed = [];
  if (!dataDir || !fs.existsSync(dataDir)) return removed;
  const cutoff = Date.now() - maxAgeMs;
  for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (!ent.name.startsWith('tmp_')) continue;
    const full = path.join(dataDir, ent.name);
    const st = fs.statSync(full);
    if (st.mtimeMs < cutoff) {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(ent.name);
    }
  }
  return removed;
}
