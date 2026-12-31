// Deterministic V5 animation engine: easings, cubic Bezier, spring, motion paths, procedural noise, DAG constraints.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deterministicNoise1D(x, seed = 0) {
  const i = Math.floor(x);
  const f = x - i;
  const hash = (n) => {
    const r = Math.sin(n * 127.1 + seed * 311.7) * 43758.5453123;
    return (r - Math.floor(r)) * 2 - 1;
  };
  const u = f * f * (3 - 2 * f);
  return hash(i) * (1 - u) + hash(i + 1) * u;
}

function solveCubicBezier(u, x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleDX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  let t = u;
  for (let i = 0; i < 8; i++) {
    const err = sampleX(t) - u;
    if (Math.abs(err) < 1e-6) break;
    const dx = sampleDX(t);
    if (Math.abs(dx) < 1e-6) break;
    t -= err / dx;
  }
  t = Math.max(0, Math.min(1, t));
  return sampleY(t);
}

function springEase(u, stiffness = 180, damping = 18, mass = 1, initialVelocity = 0) {
  const w0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const v0 = Number(initialVelocity || 0);
  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    const b = (zeta * w0 - v0) / wd;
    return 1 - Math.exp(-zeta * w0 * u) * (Math.cos(wd * u) + b * Math.sin(wd * u));
  }
  if (Math.abs(zeta - 1) < 1e-4) {
    return 1 - Math.exp(-w0 * u) * (1 + (w0 - v0) * u);
  }
  const r = w0 * Math.sqrt(zeta * zeta - 1);
  const c1 = 0.5 * (1 + (zeta * w0 - v0) / r);
  const c2 = 1 - c1;
  return 1 - Math.exp(-zeta * w0 * u) * (c1 * Math.exp(r * u) + c2 * Math.exp(-r * u));
}

function bounceOut(u) {
  if (u < 1 / 2.75) return 7.5625 * u * u;
  if (u < 2 / 2.75) { const t = u - 1.5 / 2.75; return 7.5625 * t * t + 0.75; }
  if (u < 2.5 / 2.75) { const t = u - 2.25 / 2.75; return 7.5625 * t * t + 0.9375; }
  const t = u - 2.625 / 2.75;
  return 7.5625 * t * t + 0.984375;
}

export function applyEasing(uRaw, easing = { type: 'ease_in_out' }) {
  const u = Math.max(0, Math.min(1, uRaw));
  const type = easing?.type || 'ease_in_out';
  switch (type) {
    case 'linear': return u;
    case 'step': return u < 1 ? 0 : 1;
    case 'ease_in': return u * u * u;
    case 'ease_out': return 1 - (1 - u) ** 3;
    case 'ease_in_out': return u < 0.5 ? 4 * u * u * u : 1 - ((-2 * u + 2) ** 3) / 2;
    case 'cubic_bezier': {
      const [x1, y1, x2, y2] = easing.bezier || [0.22, 1, 0.36, 1];
      return solveCubicBezier(u, x1, y1, x2, y2);
    }
    case 'spring': return springEase(u, easing.stiffness ?? 180, easing.damping ?? 18, easing.mass ?? 1, easing.initial_velocity ?? 0);
    case 'overshoot': {
      const s = easing.overshoot ?? 1.70158;
      return 1 + (s + 1) * (u - 1) ** 3 + s * (u - 1) ** 2;
    }
    case 'bounce': return bounceOut(u);
    case 'elastic': {
      if (u === 0 || u === 1) return u;
      return 2 ** (-10 * u) * Math.sin((u * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
    }
    default: return u;
  }
}

function lerpVal(a, b, t) {
  if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * t;
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.map((v, i) => v + (b[i] - v) * t);
  }
  return t < 1 ? a : b;
}

export function evaluateTrack(track, frame, defaultVal) {
  if (!track?.keyframes?.length) return defaultVal;
  const kfs = [...track.keyframes].sort((a, b) => a.frame - b.frame);
  const delay = track.delay_frames || 0;
  let f = frame - delay;
  if (f <= kfs[0].frame) return kfs[0].value;

  const span = kfs.at(-1).frame - kfs[0].frame;
  if (span > 0 && f > kfs.at(-1).frame && track.loop && track.loop !== 'none') {
    const rel = f - kfs[0].frame;
    const cycleIdx = Math.floor(rel / span);
    const maxCycles = track.repeat_count ?? Infinity;
    if (cycleIdx < maxCycles) {
      const mod = rel % span;
      f = track.loop === 'pingpong' && cycleIdx % 2 === 1 ? kfs.at(-1).frame - mod : kfs[0].frame + mod;
    } else {
      f = kfs.at(-1).frame;
    }
  }
  if (f >= kfs.at(-1).frame) return kfs.at(-1).value;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1];
    if (f >= a.frame && f <= b.frame) {
      if (a.hold || b.frame === a.frame) return a.value;
      const u = (f - a.frame) / (b.frame - a.frame);
      const e = applyEasing(u, b.easing || a.easing);
      return lerpVal(a.value, b.value, e);
    }
  }
  return kfs.at(-1).value;
}

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return p0.map((_, k) =>
    0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)
  );
}

export function evaluateMotionPath(mp, frame) {
  const pts = mp?.points;
  if (!Array.isArray(pts) || pts.length < 2) return [0, 0, 0];
  if (!pts || pts.length < 2) return null;
  const span = Math.max(1, mp.end_frame - mp.start_frame);
  const u = applyEasing((frame - mp.start_frame) / span, mp.easing);
  const segCount = pts.length - 1;
  const scaled = Math.max(0, Math.min(segCount - 1e-6, u * segCount));
  const i = Math.floor(scaled);
  const lt = scaled - i;
  const pos = mp.mode === 'linear'
    ? lerpVal(pts[i], pts[i + 1], lt)
    : catmullRom(pts[Math.max(0, i - 1)], pts[i], pts[i + 1], pts[Math.min(pts.length - 1, i + 2)], lt);
  let angle = 0;
  if (mp.follow_tangent) {
    const dt = 0.01;
    const pA = mp.mode === 'linear' ? lerpVal(pts[i], pts[i + 1], Math.max(0, lt - dt)) : catmullRom(pts[Math.max(0, i - 1)], pts[i], pts[i + 1], pts[Math.min(pts.length - 1, i + 2)], Math.max(0, lt - dt));
    const pB = mp.mode === 'linear' ? lerpVal(pts[i], pts[i + 1], Math.min(1, lt + dt)) : catmullRom(pts[Math.max(0, i - 1)], pts[i], pts[i + 1], pts[Math.min(pts.length - 1, i + 2)], Math.min(1, lt + dt));
    angle = (Math.atan2(pB[1] - pA[1], pB[0] - pA[0]) * 180) / Math.PI;
  }
  return { pos, angle };
}

/** Validate layer parenting and constraint DAGs: reject unknown references and cycles. */
export function validateDependencies(scene) {
  const issues = [];
  const layerIds = new Set((scene.layers || []).map((l) => l.layer_id));
  const byId = new Map((scene.layers || []).map((l) => [l.layer_id, l]));

  // Parent references & cycle check
  for (const l of scene.layers || []) {
    if (l.parent_id && !layerIds.has(l.parent_id)) {
      issues.push({ code: 'UNKNOWN_PARENT', path: `${scene.scene_id}.layers.${l.layer_id}.parent_id`, message: `Unknown parent_id '${l.parent_id}'` });
    }
    if (l.mask_layer_id && !layerIds.has(l.mask_layer_id)) {
      issues.push({ code: 'UNKNOWN_MASK', path: `${scene.scene_id}.layers.${l.layer_id}.mask_layer_id`, message: `Unknown mask_layer_id '${l.mask_layer_id}'` });
    }
    const seen = new Set([l.layer_id]);
    let cur = l.parent_id;
    while (cur) {
      if (seen.has(cur)) {
        issues.push({ code: 'PARENT_CYCLE', path: `${scene.scene_id}.layers.${l.layer_id}.parent_id`, message: `Circular parent dependency involving '${cur}'` });
        break;
      }
      seen.add(cur);
      cur = byId.get(cur)?.parent_id;
    }
  }

  // Constraint graph cycle check
  const adj = new Map();
  for (const c of scene.constraints || []) {
    if (!layerIds.has(c.source_id)) {
      issues.push({ code: 'UNKNOWN_CONSTRAINT_SOURCE', path: `${scene.scene_id}.constraints.${c.constraint_id}.source_id`, message: `Unknown source_id '${c.source_id}'` });
    }
    if (!layerIds.has(c.target_id)) {
      issues.push({ code: 'UNKNOWN_CONSTRAINT_TARGET', path: `${scene.scene_id}.constraints.${c.constraint_id}.target_id`, message: `Unknown target_id '${c.target_id}'` });
    }
    if (c.secondary_target_id && !layerIds.has(c.secondary_target_id)) {
      issues.push({ code: 'UNKNOWN_CONSTRAINT_TARGET', path: `${scene.scene_id}.constraints.${c.constraint_id}.secondary_target_id`, message: `Unknown secondary_target_id '${c.secondary_target_id}'` });
    }
    const list = adj.get(c.source_id) || [];
    list.push(c.target_id);
    if (c.secondary_target_id) list.push(c.secondary_target_id);
    adj.set(c.source_id, list);
  }
  const color = new Map();
  const dfs = (u) => {
    color.set(u, 1);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) || 0;
      if (c === 1) {
        issues.push({ code: 'CONSTRAINT_CYCLE', path: `${scene.scene_id}.constraints`, message: `Circular constraint dependency involving '${v}'` });
        return;
      }
      if (c === 0) dfs(v);
    }
    color.set(u, 2);
  };
  for (const id of adj.keys()) if (!color.get(id)) dfs(id);
  return issues;
}

export function evaluateSceneAtFrame(scene, localFrame, fps = 30) {
  const byId = new Map();
  for (const l of scene.layers || []) {
    const tr = { ...l.transform };
    for (const prop of ['x', 'y', 'z', 'scale_x', 'scale_y', 'scale_z', 'rotation_x', 'rotation_y', 'rotation_z']) {
      if (l.keyframes?.[`transform.${prop}`]) tr[prop] = evaluateTrack(l.keyframes[`transform.${prop}`], localFrame, tr[prop]);
      else if (l.keyframes?.[prop]) tr[prop] = evaluateTrack(l.keyframes[prop], localFrame, tr[prop]);
    }
    if (l.motion_path) {
      const mp = evaluateMotionPath(l.motion_path, localFrame);
      if (mp) { tr.x = mp.pos[0]; tr.y = mp.pos[1]; tr.z = mp.pos[2]; if (l.motion_path.follow_tangent) tr.rotation_z = mp.angle; }
    }
    for (const pr of l.procedural || []) {
      const tSec = localFrame / Math.max(1, fps);
      const val = pr.kind === 'noise'
        ? deterministicNoise1D(tSec * pr.frequency + pr.phase, pr.seed) * pr.amplitude
        : pr.kind === 'wave' ? Math.sin((tSec * pr.frequency * Math.PI * 2) + pr.phase) * pr.amplitude
        : pr.kind === 'spin' ? (tSec * pr.frequency * 360 + pr.phase) * pr.amplitude : 0;
      if (pr.axis === 'rotation') tr.rotation_z += val;
      else if (pr.axis === 'scale') { tr.scale_x += val; tr.scale_y += val; }
      else if (pr.axis === 'x' || pr.axis === 'y' || pr.axis === 'z') tr[pr.axis] += val;
    }
    const opacity = l.keyframes?.opacity ? evaluateTrack(l.keyframes.opacity, localFrame, l.opacity) : l.opacity;
    const active = l.visible && localFrame >= l.start_frame && localFrame < l.end_frame;
    byId.set(l.layer_id, { layer_id: l.layer_id, object_id: l.object_id || null, type: l.type, active, opacity: Math.max(0, Math.min(1, opacity)), transform: tr, parent_id: l.parent_id || null });
  }
  // Apply simple parent translation inheritance
  const resolved = new Map();
  const resolveNode = (id, depth = 0) => {
    if (resolved.has(id) || depth > 32) return resolved.get(id);
    const n = byId.get(id);
    if (!n) return null;
    if (n.parent_id && byId.has(n.parent_id)) {
      const p = resolveNode(n.parent_id, depth + 1);
      if (p) {
        n.transform = {
          ...n.transform,
          x: n.transform.x + p.transform.x,
          y: n.transform.y + p.transform.y,
          z: n.transform.z + p.transform.z,
          rotation_z: n.transform.rotation_z + p.transform.rotation_z,
        };
        n.opacity = n.opacity * p.opacity;
      }
    }
    resolved.set(id, n);
    return n;
  };
  for (const id of byId.keys()) resolveNode(id);

  // Camera evaluation
  const cam = { ...scene.camera };
  for (const k of ['fov', 'zoom']) if (scene.camera?.keyframes?.[k]) cam[k] = evaluateTrack(scene.camera.keyframes[k], localFrame, cam[k]);
  if (scene.camera?.keyframes?.pos) cam.pos = evaluateTrack(scene.camera.keyframes.pos, localFrame, cam.pos);
  if (scene.camera?.keyframes?.target) cam.target = evaluateTrack(scene.camera.keyframes.target, localFrame, cam.target);

  return { scene_id: scene.scene_id, local_frame: localFrame, camera: cam, layers: Object.fromEntries(resolved) };
}
