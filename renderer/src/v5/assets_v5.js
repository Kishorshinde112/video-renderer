// Video Studio V5 — Phase 11E: Owner-Private Asset & Reference Management Layer.
// Supports image, video, audio, SVG, font, LUT (.cube), and 3D models (.glb/.gltf/.obj).
// Content-addressed SHA-256 deduplication per owner, immutable versions, SVG sanitization,
// project dependency tracking, missing asset detection, and reference analysis storage.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { V5Error } from './errors.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const FFPROBE = '/data/video-studio/bin/ffprobe';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB safety cap

const EXT_KIND_MAP = {
  '.png': ['image', 'image/png'],
  '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'],
  '.webp': ['image', 'image/webp'],
  '.mp4': ['video', 'video/mp4'],
  '.mov': ['video', 'video/quicktime'],
  '.webm': ['video', 'video/webm'],
  '.mp3': ['audio', 'audio/mpeg'],
  '.wav': ['audio', 'audio/wav'],
  '.m4a': ['audio', 'audio/mp4'],
  '.ogg': ['audio', 'audio/ogg'],
  '.svg': ['svg', 'image/svg+xml'],
  '.ttf': ['font', 'font/ttf'],
  '.otf': ['font', 'font/otf'],
  '.woff2': ['font', 'font/woff2'],
  '.cube': ['lut', 'text/plain'],
  '.glb': ['model_3d', 'model/gltf-binary'],
  '.gltf': ['model_3d', 'model/gltf+json'],
  '.obj': ['model_3d', 'text/plain'],
  '.mkv': ['video', 'video/x-matroska'],
  '.gif': ['image', 'image/gif'],
  '.aac': ['audio', 'audio/aac'],
  '.opus': ['audio', 'audio/opus'],
  '.flac': ['audio', 'audio/flac'],
  '.json': ['timeline_json', 'application/json'],
};

function sanitizeSvg(buf) {
  const txt = buf.toString('utf8');
  if (/<script[\s>]|on[a-z]+\s*=|javascript:|<foreignObject[\s>]/i.test(txt)) {
    throw new V5Error('INVALID_INPUT', 'SVG contains disallowed active content (scripts/handlers/foreignObject)');
  }
}

function safeOwnerDir(dataDir, ownerId) {
  const clean = String(ownerId || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!clean) throw new V5Error('INVALID_INPUT', 'Invalid owner_id');
  return path.join(dataDir, 'assets', clean);
}

function probeMediaMetadata(filePath, kind, ext) {
  const meta = { ext, format: kind };
  try {
    if (kind === 'video' || kind === 'audio') {
      const p = spawnSync(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', filePath], { encoding: 'utf8', timeout: 15000 });
      if (p.status === 0 && p.stdout) {
        const j = JSON.parse(p.stdout);
        const vs = (j.streams || []).find((s) => s.codec_type === 'video');
        const as = (j.streams || []).find((s) => s.codec_type === 'audio');
        meta.duration_seconds = Number(j.format?.duration || 0) || null;
        if (vs) {
          meta.width = vs.width;
          meta.height = vs.height;
          meta.video_codec = vs.codec_name;
          meta.fps = vs.r_frame_rate;
        }
        if (as) {
          meta.audio_codec = as.codec_name;
          meta.sample_rate = Number(as.sample_rate || 0) || null;
          meta.channels = as.channels;
        }
      }
    } else if (kind === 'image') {
      const p = spawnSync(PY_GL, ['-c', `import json; from PIL import Image; im=Image.open(${JSON.stringify(filePath)}); print(json.dumps({"width":im.width,"height":im.height,"mode":im.mode}))`], { encoding: 'utf8', timeout: 10000 });
      if (p.status === 0 && p.stdout) Object.assign(meta, JSON.parse(p.stdout.trim()));
    } else if (kind === 'lut') {
      const txt = fs.readFileSync(filePath, 'utf8');
      const m = txt.match(/LUT_3D_SIZE\s+(\d+)/);
      if (m) meta.lut_3d_size = Number(m[1]);
    } else if (kind === 'model_3d') {
      if (ext === '.glb') {
        const hdr = fs.readFileSync(filePath).subarray(0, 12);
        meta.valid_glb_magic = hdr.subarray(0, 4).toString('ascii') === 'glTF';
      } else if (ext === '.obj') {
        const txt = fs.readFileSync(filePath, 'utf8');
        meta.vertex_count = (txt.match(/^v\s/gm) || []).length;
        meta.face_count = (txt.match(/^f\s/gm) || []).length;
      }
    }
  } catch { /* metadata best effort */ }
  return meta;
}

function generatePreview(filePath, kind, previewOut) {
  try {
    fs.mkdirSync(path.dirname(previewOut), { recursive: true });
    if (kind === 'image') {
      const p = spawnSync(PY_GL, ['-c', `from PIL import Image; im=Image.open(${JSON.stringify(filePath)}).convert("RGB"); im.thumbnail((320,320)); im.save(${JSON.stringify(previewOut)}, "JPEG", quality=82)`], { timeout: 10000 });
      return p.status === 0 && fs.existsSync(previewOut) ? previewOut : null;
    }
    if (kind === 'video') {
      const ffmpeg = '/data/video-studio/bin/ffmpeg';
      const p = spawnSync(ffmpeg, ['-v', 'error', '-y', '-i', filePath, '-frames:v', '1', '-vf', 'scale=320:-2', previewOut], { timeout: 15000 });
      return p.status === 0 && fs.existsSync(previewOut) ? previewOut : null;
    }
  } catch { /* ignore */ }
  return null;
}

export function extractTimelineAssetRefs(timeline) {
  const refs = new Set();
  const scanLayer = (ly) => {
    if (!ly || typeof ly !== 'object') return;
    if (ly.asset_src && typeof ly.asset_src === 'string' && !ly.asset_src.startsWith('synth:') && !ly.asset_src.startsWith('bed:')) refs.add(ly.asset_src);
    if (ly.object_3d?.mesh_asset) refs.add(ly.object_3d.mesh_asset);
  };
  for (const sc of timeline?.scenes || []) {
    if (sc.post_grade?.lut_cube_asset) refs.add(sc.post_grade.lut_cube_asset);
    for (const ly of sc.layers || []) scanLayer(ly);
  }
  for (const ly of timeline?.persistent_layers || []) scanLayer(ly);
  for (const nc of timeline?.nested_compositions || []) {
    for (const ly of nc.layers || []) scanLayer(ly);
  }
  for (const at of timeline?.audio_tracks || []) {
    if (at.asset_src && typeof at.asset_src === 'string' && !at.asset_src.startsWith('synth:') && !at.asset_src.startsWith('bed:')) refs.add(at.asset_src);
  }
  return [...refs];
}

export function createAssetService({ store, dataDir, libraryDir = '/data/spikes/studio-v5-staging/library' }) {
  function registerAsset(ownerId, { name, kind = null, tags = [], content_base64 = null, library_filename = null, asset_id = null } = {}) {
    if (!name || typeof name !== 'string') throw new V5Error('INVALID_INPUT', 'Asset name is required');
    const cleanName = path.basename(name).replace(/[^A-Za-z0-9._-]/g, '_');
    const ext = path.extname(cleanName).toLowerCase();
    const mapped = EXT_KIND_MAP[ext];
    if (!mapped) throw new V5Error('INVALID_INPUT', `Unsupported asset extension '${ext}'`);
    const resolvedKind = kind || mapped[0];
    const mime = mapped[1];

    let buf;
    if (content_base64) {
      buf = Buffer.from(content_base64, 'base64');
      if (buf.length > MAX_UPLOAD_BYTES) throw new V5Error('INVALID_INPUT', 'Asset exceeds 50 MB upload budget');
    } else if (library_filename) {
      const base = path.basename(String(library_filename));
      if (base !== String(library_filename)) throw new V5Error('INVALID_INPUT', 'library_filename must be a safe basename');
      const full = path.join(libraryDir, base);
      if (!fs.existsSync(full)) throw new V5Error('PROJECT_NOT_FOUND', `Library asset '${base}' not found`);
      buf = fs.readFileSync(full);
    } else {
      throw new V5Error('INVALID_INPUT', 'Provide either content_base64 or library_filename');
    }

    if (ext === '.svg') sanitizeSvg(buf);
    if (ext === '.json') {
      if (buf.length > 15 * 1024 * 1024) throw new V5Error('INVALID_INPUT', 'JSON asset exceeds 15 MB limit');
      try { JSON.parse(buf.toString('utf8')); } catch (e) { throw new V5Error('INVALID_INPUT', `Invalid JSON content: ${e.message}`); }
    }
    const sha = crypto.createHash('sha256').update(buf).digest('hex');

    // Content-addressed deduplication per owner
    const dedup = store.findAssetVersionBySha(ownerId, sha);
    if (dedup) {
      return { ...dedup, deduplicated: true };
    }

    const ownerRoot = safeOwnerDir(dataDir, ownerId);
    const storageDir = path.join(ownerRoot, sha.slice(0, 2));
    fs.mkdirSync(storageDir, { recursive: true });
    const storagePath = path.join(storageDir, `${sha}${ext}`);
    if (!fs.existsSync(storagePath)) fs.writeFileSync(storagePath, buf);

    const meta = probeMediaMetadata(storagePath, resolvedKind, ext);
    const previewPath = generatePreview(storagePath, resolvedKind, path.join(ownerRoot, 'previews', `${sha}.jpg`));
    const saved = store.saveAssetVersion({
      owner_id: ownerId,
      asset_id,
      name: cleanName,
      kind: resolvedKind,
      mime_type: mime,
      tags: Array.isArray(tags) ? tags.slice(0, 24).map(String) : [],
      sha256: sha,
      bytes: buf.length,
      storage_path: storagePath,
      preview_path: previewPath,
      metadata: meta,
    });
    return { ...saved, deduplicated: false };
  }

  function getAssetCatalog(ownerId, opts = {}) {
    const owned = store.listAssets(ownerId, opts);
    const includeLib = Boolean(opts.include_library);
    if (!includeLib || !libraryDir || !fs.existsSync(libraryDir)) return owned;
    const libFiles = [];
    try {
      const kindFilter = opts.kind || null;
      const q = opts.query ? String(opts.query).toLowerCase() : null;
      for (const name of fs.readdirSync(libraryDir).sort()) {
        if (name.startsWith('.')) continue;
        const ext = path.extname(name).toLowerCase();
        const mapped = EXT_KIND_MAP[ext];
        if (!mapped) continue;
        if (kindFilter && mapped[0] !== kindFilter) continue;
        if (q && !name.toLowerCase().includes(q)) continue;
        const full = path.join(libraryDir, name);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        libFiles.push({
          name,
          kind: mapped[0],
          mime_type: mapped[1],
          bytes: st.size,
          use_as: mapped[0] === 'timeline_json' ? { timeline_asset: name } : { asset_src: name },
          auto_register_on_render: mapped[0] !== 'timeline_json',
        });
      }
    } catch { /* ignore unreadable library entries */ }
    if (Array.isArray(owned)) {
      return { assets: owned, library_files: libFiles, count: owned.length, library_count: libFiles.length };
    }
    return { ...owned, library_files: libFiles, library_count: libFiles.length };
  }

  function detectMissingAssets(ownerId, timeline) {
    const refs = extractTimelineAssetRefs(timeline);
    const missing = [];
    const resolved = [];
    for (const r of refs) {
      if (/^https?:\/\//i.test(r)) {
        resolved.push({ ref: r, source: 'remote_url' });
        continue;
      }
      const hit = resolveAssetFile(ownerId, r);
      if (hit) {
        resolved.push({ ref: r, source: hit.source, asset_id: hit.asset_id || null, version_id: hit.version_id || hit.current_version_id || null });
      } else {
        missing.push({ ref: r, reason: 'not_found_in_owner_catalog_or_library' });
      }
    }
    return { total_refs: refs.length, resolved, missing, has_missing: missing.length > 0 };
  }

  function trackProjectDependencies(ownerId, projectId, revision, timeline) {
    const status = detectMissingAssets(ownerId, timeline);
    const entries = [
      ...status.resolved.map((r) => ({ asset_ref: r.ref, asset_id: r.asset_id || null, version_id: r.version_id || null, resolved: true })),
      ...status.missing.map((m) => ({ asset_ref: m.ref, asset_id: null, version_id: null, resolved: false })),
    ];
    store.replaceProjectAssetDeps(ownerId, projectId, revision, entries);
    return status;
  }

  function analyzeReference(ownerId, { asset_id = null, library_filename = null } = {}) {
    let targetPath = null;
    let sourceSha = null;
    if (asset_id) {
      const a = store.getAsset(ownerId, asset_id);
      if (!a) throw new V5Error('PROJECT_NOT_FOUND', 'Asset not found');
      targetPath = a.storage_path;
      sourceSha = a.sha256;
    } else if (library_filename) {
      const base = path.basename(String(library_filename));
      if (base !== String(library_filename)) throw new V5Error('INVALID_INPUT', 'library_filename must be a safe basename');
      const full = path.join(libraryDir, base);
      if (!fs.existsSync(full)) throw new V5Error('PROJECT_NOT_FOUND', `Library asset '${base}' not found`);
      targetPath = full;
      sourceSha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    } else {
      throw new V5Error('INVALID_INPUT', 'Provide either asset_id or library_filename');
    }

    const scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/reference_analyzer.py');
    const proc = spawnSync(PY_GL, [scriptPath, targetPath], { encoding: 'utf8', timeout: 60000 });
    if (proc.status !== 0) {
      throw new V5Error('INVALID_INPUT', `Reference analysis failed: ${(proc.stderr || proc.stdout || '').slice(0, 300)}`);
    }
    const result = JSON.parse(proc.stdout.trim());
    const stored = store.saveReferenceAnalysis({ owner_id: ownerId, asset_id, source_sha256: sourceSha, result });
    return stored;
  }

  function resolveAssetFile(ownerId, ref, { autoRegister = false } = {}) {
    if (!ref || typeof ref !== 'string') return null;
    const raw = ref.trim();
    if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('synth:') || raw.startsWith('bed:')) return null;
    const cleaned = raw.replace(/^asset:\/\//i, '').trim();
    if (!cleaned || cleaned.includes('..')) return null;
    // 1. Lookup by immutable version_id (av_...) strictly owned by ownerId
    if (/^av_[a-z0-9]+$/i.test(cleaned) && typeof store.getAssetVersion === 'function') {
      const av = store.getAssetVersion(ownerId, cleaned);
      if (av && av.storage_path && fs.existsSync(av.storage_path)) {
        return { ...av, source: 'owner_version', ext: av.metadata?.ext || path.extname(av.storage_path) || path.extname(av.name || '') };
      }
      return null;
    }
    // 2. Lookup by asset_id (ast_...) strictly owned by ownerId
    if (/^ast_[a-z0-9]+$/i.test(cleaned)) {
      const ast = store.getAsset(ownerId, cleaned);
      if (ast && ast.storage_path && fs.existsSync(ast.storage_path)) {
        return { ...ast, source: 'owner_asset_id', ext: ast.metadata?.ext || path.extname(ast.storage_path) || path.extname(ast.name || '') };
      }
      return null;
    }
    // 3. Lookup by registered asset name (basename) strictly owned by ownerId
    const base = path.basename(cleaned);
    const byName = store.findAssetByName(ownerId, base);
    if (byName && byName.storage_path && fs.existsSync(byName.storage_path)) {
      return { ...byName, source: 'owner_name', ext: byName.metadata?.ext || path.extname(byName.storage_path) || path.extname(byName.name || '') };
    }
    // 4. Shared Studio library fallback (auto-registers owner-private copy on first render use)
    if (libraryDir) {
      const full = path.join(libraryDir, base);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        if (autoRegister && ownerId && EXT_KIND_MAP[ext] && ext !== '.json') {
          try {
            const reg = registerAsset(ownerId, { name: base, library_filename: base, tags: ['library_auto_registered'] });
            if (reg && reg.storage_path && fs.existsSync(reg.storage_path)) {
              return { ...reg, source: 'library_auto_registered', ext: reg.metadata?.ext || ext };
            }
          } catch { /* fall back to direct library reference */ }
        }
        return { asset_id: null, version_id: null, name: base, storage_path: full, ext, bytes: fs.statSync(full).size, source: 'library' };
      }
    }
    return null;
  }

  return { registerAsset, getAssetCatalog, detectMissingAssets, trackProjectDependencies, analyzeReference, resolveAssetFile };
}
