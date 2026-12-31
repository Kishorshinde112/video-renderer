// Scene-relative RFC 6902 JSON Patch engine, exact diffing, and dependency/render-impact analyzer.
import crypto from 'node:crypto';
import { V5Error } from './errors.js';

const MAX_PATCH_OPS = 64;
const ALLOWED_OPS = new Set(['add', 'replace', 'remove', 'test']);
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function parsePointer(ptr) {
  if (typeof ptr !== 'string' || !ptr.startsWith('/') || ptr === '/') {
    throw new V5Error('INVALID_INPUT', 'Patch path must be a non-root JSON Pointer starting with "/"', { field: 'patch.path' });
  }
  const segs = ptr.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  for (const seg of segs) {
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      throw new V5Error('INVALID_INPUT', `Disallowed pointer segment '${seg}'`, { field: 'patch.path' });
    }
  }
  return segs;
}

function getAt(root, segs) {
  let cur = root;
  for (const seg of segs) {
    if (cur == null || typeof cur !== 'object') return { exists: false, value: undefined };
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { exists: false, value: undefined };
      cur = cur[idx];
    } else if (Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = cur[seg];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: true, value: structuredClone(cur) };
}

function resolveParent(root, segs) {
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        throw new V5Error('INVALID_INPUT', `Patch parent index out of range at '${seg}'`, { field: 'patch.path' });
      }
      cur = cur[idx];
    } else if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = cur[seg];
    } else {
      throw new V5Error('INVALID_INPUT', `Patch parent path does not exist at '${seg}'`, { field: 'patch.path' });
    }
  }
  return { parent: cur, key: segs.at(-1) };
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Apply scene-relative JSON Patch (add, replace, remove, test) to a CLONE of `scene`.
 * Returns `{ nextScene, diff }` where diff entries preserve before_exists, after_exists, before, after.
 */
export function applyScenePatch(scene, patch) {
  if (!Array.isArray(patch) || patch.length === 0) {
    throw new V5Error('INVALID_INPUT', 'patch must be a non-empty array of JSON Patch operations', { field: 'patch' });
  }
  if (patch.length > MAX_PATCH_OPS) {
    throw new V5Error('INVALID_INPUT', `patch exceeds maximum of ${MAX_PATCH_OPS} operations`, { field: 'patch' });
  }

  const next = structuredClone(scene);
  const diff = [];

  for (const [idx, opObj] of patch.entries()) {
    if (!opObj || typeof opObj !== 'object' || !ALLOWED_OPS.has(opObj.op)) {
      throw new V5Error('INVALID_INPUT', `Unsupported patch op at index ${idx}`, { field: `patch[${idx}].op` });
    }
    const segs = parsePointer(opObj.path);
    const before = getAt(next, segs);

    if (opObj.op === 'test') {
      if (!before.exists || !deepEqual(before.value, opObj.value)) {
        throw new V5Error('INVALID_SPEC', `JSON Patch test failed at '${opObj.path}'`, { field: opObj.path });
      }
      diff.push({
        op: 'test',
        path: opObj.path,
        before_exists: before.exists,
        after_exists: before.exists,
        before: before.value,
        after: before.value,
      });
      continue;
    }

    const { parent, key } = resolveParent(next, segs);
    if (opObj.op === 'add') {
      if (Array.isArray(parent)) {
        if (key === '-') parent.push(structuredClone(opObj.value));
        else {
          const i = Number(key);
          if (!Number.isInteger(i) || i < 0 || i > parent.length) {
            throw new V5Error('INVALID_INPUT', `Invalid array index '${key}' at '${opObj.path}'`, { field: opObj.path });
          }
          parent.splice(i, 0, structuredClone(opObj.value));
        }
      } else {
        parent[key] = structuredClone(opObj.value);
      }
      const after = getAt(next, segs);
      diff.push({ op: 'add', path: opObj.path, before_exists: before.exists, after_exists: true, before: before.exists ? before.value : null, after: opObj.value });
    } else if (opObj.op === 'replace') {
      if (!before.exists) {
        throw new V5Error('INVALID_SPEC', `Cannot replace missing path '${opObj.path}'`, { field: opObj.path });
      }
      if (Array.isArray(parent)) parent[Number(key)] = structuredClone(opObj.value);
      else parent[key] = structuredClone(opObj.value);
      diff.push({ op: 'replace', path: opObj.path, before_exists: true, after_exists: true, before: before.value, after: structuredClone(opObj.value) });
    } else if (opObj.op === 'remove') {
      if (!before.exists) {
        throw new V5Error('INVALID_SPEC', `Cannot remove missing path '${opObj.path}'`, { field: opObj.path });
      }
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
      diff.push({ op: 'remove', path: opObj.path, before_exists: true, after_exists: false, before: before.value, after: null });
    }
  }

  return { nextScene: next, diff };
}

export function canonicalProposalFingerprint({ owner_id, project_id, base_revision, scene_id, patch, diff }) {
  const canonical = JSON.stringify({ owner_id, project_id, base_revision, scene_id, patch, diff });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function sceneGlobalOffsets(spec) {
  const map = new Map();
  let cursor = 0;
  for (const [index, sc] of spec.scenes.entries()) {
    map.set(sc.scene_id, { index, start: cursor, end: cursor + sc.duration_frames, scene: sc });
    cursor += sc.duration_frames;
  }
  return map;
}

/**
 * Compute dependency-aware render impact for a proposed scene edit.
 * Distinguishes 2D-only overlay changes (reuses cached 3D plates) from 3D/camera/transition/duration changes.
 */
export function computeEditImpact(beforeSpec, afterSpec, sceneId, diff) {
  const beforeOffsets = sceneGlobalOffsets(beforeSpec);
  const idx = beforeSpec.scenes.findIndex((s) => s.scene_id === sceneId);
  const beforeScene = beforeSpec.scenes[idx];
  const afterScene = afterSpec.scenes[idx];
  const affected = new Set([sceneId]);
  const reasons = [];
  let isolatedSafe = true;
  let fullTimeline = false;
  let invalidates3D = false;
  let invalidates2D = false;
  let invalidatesAudio = false;

  const hasOutTransition = beforeScene.transition_out?.type && beforeScene.transition_out.type !== 'none' && beforeScene.transition_out.duration_frames > 0;
  const hasInTransition = beforeScene.transition_in?.type && beforeScene.transition_in.type !== 'none' && beforeScene.transition_in.duration_frames > 0;
  const prevScene = idx > 0 ? beforeSpec.scenes[idx - 1] : null;
  const nextScene = idx < beforeSpec.scenes.length - 1 ? beforeSpec.scenes[idx + 1] : null;

  for (const d of diff) {
    if (d.op === 'test') continue;
    const p = d.path;

    if (/^\/(?:duration_frames|in_frame|out_frame|playback_rate|reverse|time_remap)/.test(p)) {
      invalidates2D = true;
      invalidatesAudio = true;
      if (beforeScene.renderer !== '2d') invalidates3D = true;
      if (hasOutTransition || hasInTransition || (prevScene?.transition_out?.type && prevScene.transition_out.type !== 'none') || (nextScene?.transition_in?.type && nextScene.transition_in.type !== 'none')) {
        isolatedSafe = false;
        reasons.push('duration_changed_with_cross_scene_transition');
        if (prevScene) affected.add(prevScene.scene_id);
        if (nextScene) affected.add(nextScene.scene_id);
      }
      if (idx < beforeSpec.scenes.length - 1) {
        isolatedSafe = false;
        reasons.push('downstream_timing_shifted');
        for (let k = idx + 1; k < beforeSpec.scenes.length; k++) affected.add(beforeSpec.scenes[k].scene_id);
      }
    } else if (/^\/(?:transition_in|transition_out)/.test(p)) {
      isolatedSafe = false;
      invalidates2D = true;
      reasons.push('transition_changed');
      if (p.startsWith('/transition_in') && prevScene) affected.add(prevScene.scene_id);
      if (p.startsWith('/transition_out') && nextScene) affected.add(nextScene.scene_id);
    } else if (/^\/(?:camera|lighting|renderer)/.test(p)) {
      invalidates3D = beforeScene.renderer !== '2d' || (afterScene.renderer !== '2d');
      invalidates2D = true;
      reasons.push(p.startsWith('/camera') ? 'camera_changed' : p.startsWith('/lighting') ? 'lighting_changed' : 'renderer_changed');
    } else if (p.startsWith('/layers/')) {
      const m = p.match(/^\/layers\/(\d+)/);
      const layerObj = m ? (afterScene.layers[Number(m[1])] || beforeScene.layers[Number(m[1])]) : null;
      const beforeLayer = m ? beforeScene.layers[Number(m[1])] : null;
      if (layerObj?.type === 'object_3d' || beforeLayer?.type === 'object_3d') {
        invalidates3D = true;
        invalidates2D = true;
        reasons.push('3d_object_changed');
      } else {
        invalidates2D = true;
        if (layerObj?.type === 'caption') invalidatesAudio = false;
        reasons.push('layer_overlay_changed_3d_plate_reusable');
      }
      // Check shared-object continuity across adjacent scenes
      const objId = layerObj?.object_id || beforeLayer?.object_id;
      if (objId) {
        for (const neighbor of [prevScene, nextScene].filter(Boolean)) {
          const shares = (neighbor.layers || []).some((nl) => nl.object_id === objId) ||
            (neighbor.transition_in?.shared_object_ids || []).includes(objId) ||
            (neighbor.transition_out?.shared_object_ids || []).includes(objId);
          if (shares) {
            isolatedSafe = false;
            affected.add(neighbor.scene_id);
            reasons.push(`shared_object_continuity:${objId}`);
          }
        }
      }
    } else {
      invalidates2D = true;
      reasons.push('scene_property_changed');
    }
  }

  // Build dirty global frame ranges
  const dirtyFrameRanges = [];
  for (const sid of affected) {
    const off = beforeOffsets.get(sid);
    if (off) dirtyFrameRanges.push({ scene_id: sid, start_frame: off.start, end_frame: off.end });
  }
  dirtyFrameRanges.sort((a, b) => a.start_frame - b.start_frame);

  if (affected.size === beforeSpec.scenes.length && beforeSpec.scenes.length > 1 && reasons.includes('downstream_timing_shifted')) {
    fullTimeline = true;
  }

  return {
    isolated_safe: isolatedSafe,
    reasons: [...new Set(reasons)],
    affected_scene_ids: [...affected],
    full_timeline: fullTimeline,
    dirty_frame_ranges: dirtyFrameRanges,
    invalidates_3d_plate: invalidates3D,
    invalidates_2d_composite: invalidates2D,
    invalidates_audio: invalidatesAudio,
  };
}
