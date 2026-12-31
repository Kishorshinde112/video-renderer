"""Scene runner: JSON scene -> MP4 clip + per-frame tracking of named 3D anchors.
usage: scene.py <scene.json> <out.mp4> <track.json>
Scene JSON (times in seconds, already resolved from narration cues by the studio):
  width, height, fps, duration, quality: {msaa, shadow, crf}
  kit: {name, options}                     optional ready-made assembly (objects, flow, anchors, default shots/events)
  objects: [{id, shape, params, material, color, metallic, roughness, texture, position, rotation, scale, parent,
             spin: {axis, rpm}, keys: [{t, position, rotation, scale, opacity}], clip: bool, highlight: [[t0, t1], ...]}]
  hide: [object ids]                       drop kit parts
  flows: [{path: [[x,y,z], ...], count, speed, size, color: [r,g,b], start, end, spread}]
  camera: [{t, pos, target, fov}]          omitted -> the kit's shot plan stretched to the duration
  cut: {start, end} | null                 animated cutaway (kit defines the planes)
  flow: {start, end}                       when the kit's fluid runs
  anchors: {name: {object, point}}        extra tracked points (kit anchors are always available)
"""
import json, os, sys, time
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import geom
from gl import Renderer, Encoder, euler, trans, rot, MATERIALS
from kits import KITS
from actors import ActorSystem


def ease(u):
    u = np.clip(u, 0, 1); return u * u * (3 - 2 * u)


def ease_out(u):
    u = np.clip(u, 0, 1); return 1 - (1 - u) ** 3


def _resolve_mesh(path):
    if os.path.exists(path):
        return path
    lib = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'library', os.path.basename(path))
    if os.path.exists(lib):
        return lib
    raise FileNotFoundError(f'mesh file not found: {path}')


SHAPES = {
    'box': lambda p: geom.box(*p.get('size', (1, 1, 1))),
    'rounded_box': lambda p: geom.rounded_box(*p.get('size', (1, 1, 1))),
    'cylinder': lambda p: geom.cylinder(p.get('radius', 0.5), p.get('height', 1.0), int(p.get('segments', 96))),
    'tube': lambda p: geom.tube(p.get('radius', 0.5), p.get('inner', 0.4), p.get('height', 1.0), int(p.get('segments', 96))),
    'sphere': lambda p: geom.sphere(p.get('radius', 0.5)),
    'torus': lambda p: geom.torus(p.get('radius', 0.6), p.get('thickness', 0.15)),
    'capsule': lambda p: geom.capsule(p.get('radius', 0.12), p.get('height', 0.4), int(p.get('segments', 32))),
    'cone': lambda p: geom.cone(p.get('radius', 0.5), p.get('height', 1.0), int(p.get('segments', 48))),
    'dome': lambda p: geom.dome(p.get('radius', 0.5), int(p.get('segments', 32))),
    'mesh': lambda p: geom.load_obj(_resolve_mesh(p['path']), normalize=bool(p.get('normalize', True))),
    'gltf': lambda p: geom.load_gltf(_resolve_mesh(p['path']), normalize=bool(p.get('normalize', True))),
    'glb': lambda p: geom.load_gltf(_resolve_mesh(p['path']), normalize=bool(p.get('normalize', True))),
    'gear': lambda p: geom.spur_gear(int(p.get('teeth', 20)), p.get('module', 0.1), p.get('width', 0.2), p.get('bore', 0.12)),
    'finned_cylinder': lambda p: geom.finned_cylinder(p.get('radius', 0.5), p.get('height', 1.0), int(p.get('fins', 24))),
    'impeller': lambda p: geom.impeller(p.get('radius', 1.0), vanes=int(p.get('vanes', 6))),
    'pipe': lambda p: geom.pipe_path(geom.catmull(p['path'], 96), p.get('radius', 0.1), p.get('inner', p.get('radius', 0.1) * 0.82)),
}

SKY_PRESETS = {
    'studio_dark': dict(bg_top=(0.075, 0.082, 0.095), bg_bottom=(0.022, 0.024, 0.029), fade=(0.035, 0.038, 0.045), ldir=(-0.45, -0.85, -0.35), lcol=(3.2, 3.05, 2.85), env=1.0),
    'studio_light': dict(bg_top=(0.86, 0.87, 0.88), bg_bottom=(0.62, 0.63, 0.65), fade=(0.70, 0.71, 0.73), ldir=(-0.45, -0.85, -0.35), lcol=(3.2, 3.05, 2.85), env=1.0),
    'dawn': dict(bg_top=(0.18, 0.20, 0.36), bg_bottom=(0.72, 0.42, 0.28), fade=(0.38, 0.26, 0.28), ldir=(-0.75, -0.35, -0.30), lcol=(3.4, 2.25, 1.45), env=0.72),
    'morning': dict(bg_top=(0.24, 0.52, 0.88), bg_bottom=(0.72, 0.86, 0.96), fade=(0.56, 0.72, 0.84), ldir=(-0.55, -0.70, -0.40), lcol=(3.5, 3.30, 2.95), env=1.05),
    'noon': dict(bg_top=(0.18, 0.50, 0.92), bg_bottom=(0.66, 0.84, 0.98), fade=(0.54, 0.74, 0.90), ldir=(-0.15, -0.95, -0.25), lcol=(3.8, 3.70, 3.55), env=1.15),
    'sunset': dict(bg_top=(0.16, 0.14, 0.34), bg_bottom=(0.92, 0.42, 0.14), fade=(0.48, 0.24, 0.16), ldir=(0.75, -0.30, -0.35), lcol=(3.8, 1.95, 0.95), env=0.70),
    'night': dict(bg_top=(0.015, 0.025, 0.065), bg_bottom=(0.04, 0.07, 0.15), fade=(0.025, 0.042, 0.095), ldir=(0.35, -0.80, -0.40), lcol=(1.05, 1.25, 1.75), env=0.35),
}


def sky_at(S, t):
    ks = S.get('sky_keys')
    if ks:
        ks = sorted(ks, key=lambda k: k['t'])
        if t <= ks[0]['t']:
            return SKY_PRESETS.get(ks[0]['preset'], SKY_PRESETS['studio_dark'])
        if t >= ks[-1]['t']:
            return SKY_PRESETS.get(ks[-1]['preset'], SKY_PRESETS['studio_dark'])
        i = max(idx for idx, k in enumerate(ks) if k['t'] <= t)
        a, b = ks[i], ks[i + 1]
        u = ease((t - a['t']) / max(b['t'] - a['t'], 1e-6))
        pa = SKY_PRESETS.get(a['preset'], SKY_PRESETS['studio_dark'])
        pb = SKY_PRESETS.get(b['preset'], SKY_PRESETS['studio_dark'])
        lerp = lambda k: tuple(np.asarray(pa[k], float) * (1.0 - u) + np.asarray(pb[k], float) * u)
        return dict(bg_top=lerp('bg_top'), bg_bottom=lerp('bg_bottom'), fade=lerp('fade'),
                    ldir=lerp('ldir'), lcol=lerp('lcol'), env=pa['env'] * (1.0 - u) + pb['env'] * u)
    name = S.get('sky')
    if name and name in SKY_PRESETS:
        return SKY_PRESETS[name]
    if S.get('environment', {}).get('background') == 'light':
        return SKY_PRESETS['studio_light']
    return None


def interp_keys(keys, t, field, default):
    ks = [k for k in keys if field in k]
    if not ks:
        return default
    ks = sorted(ks, key=lambda k: k['t'])
    if t <= ks[0]['t']:
        return np.asarray(ks[0][field], float)
    for a, b in zip(ks, ks[1:]):
        if t <= b['t']:
            u = ease((t - a['t']) / max(b['t'] - a['t'], 1e-6))
            return np.asarray(a[field], float) * (1 - u) + np.asarray(b[field], float) * u
    return np.asarray(ks[-1][field], float)


def camera_at(keys, t):
    """Catmull-Rom through keyed positions/targets; continuous speed between keys, eased at both ends."""
    ks = sorted(keys, key=lambda k: k['t'])
    if len(ks) == 1 or t <= ks[0]['t']:
        k = ks[0]; return np.asarray(k['pos'], float), np.asarray(k['target'], float), float(k.get('fov', 35))
    if t >= ks[-1]['t']:
        k = ks[-1]; return np.asarray(k['pos'], float), np.asarray(k['target'], float), float(k.get('fov', 35))
    T0, T1 = ks[0]['t'], ks[-1]['t']
    i = max(i for i, k in enumerate(ks) if k['t'] <= t)
    i = min(i, len(ks) - 2)
    u = (t - ks[i]['t']) / max(ks[i + 1]['t'] - ks[i]['t'], 1e-6)
    if i == 0:
        u = u * u * (2 - u) if len(ks) > 2 else ease(u)    # ease in on the first segment
    if i == len(ks) - 2:
        u = 1 - (1 - u) ** 2 * (1 + u) if len(ks) > 2 else ease(u)
    def cr(field):
        p = [np.asarray(ks[max(0, min(len(ks) - 1, j))][field], float) for j in (i - 1, i, i + 1, i + 2)]
        if i == 0: p[0] = 2 * p[1] - p[2]
        if i + 2 >= len(ks): p[3] = 2 * p[2] - p[1]
        u2, u3 = u * u, u * u * u
        return 0.5 * ((2 * p[1]) + (-p[0] + p[2]) * u + (2 * p[0] - 5 * p[1] + 4 * p[2] - p[3]) * u2 + (-p[0] + 3 * p[1] - 3 * p[2] + p[3]) * u3)
    fov = ks[i]['fov'] * (1 - ease(u)) + ks[i + 1]['fov'] * ease(u) if 'fov' in ks[i] and 'fov' in ks[i + 1] else 35
    return cr('pos'), cr('target'), float(fov)




def resolve_focal_fov(cam_spec, default_fov=55.0):
    fl = cam_spec.get('focal_length_mm') if cam_spec else None
    if fl is not None and float(fl) > 0:
        sw = float(cam_spec.get('sensor_width_mm', 36.0))
        return float(np.degrees(2.0 * np.arctan(sw / (2.0 * float(fl)))))
    return float(default_fov)


def apply_camera_rig(cp, ct, fov, cam_spec, t, dur, world_map):
    rig = (cam_spec or {}).get('rig')
    if not rig or rig.get('type', 'free') == 'free':
        return cp, ct, fov
    rtype = rig['type']
    sf = float(rig.get('start_frame', 0.0)) / max(1.0, float((cam_spec or {}).get('fps', 30.0)))
    ef_raw = rig.get('end_frame')
    ef = (float(ef_raw) / max(1.0, float((cam_spec or {}).get('fps', 30.0)))) if ef_raw is not None else max(dur, 1e-3)
    u = ease((t - sf) / max(1e-4, ef - sf))
    cp = np.asarray(cp, float).copy()
    ct = np.asarray(ct, float).copy()
    tid = rig.get('target_object_id')
    if tid and tid in world_map:
        ct = np.asarray(world_map[tid][:3, 3], float).copy()
    if rtype == 'orbit':
        rad = float(rig.get('orbit_radius', 4.5))
        spd = float(rig.get('orbit_speed_deg_s', 24.0))
        elev = np.radians(float(rig.get('orbit_elevation_deg', 22.0)))
        az = np.radians(spd * t)
        cp = ct + np.array([rad * np.cos(elev) * np.sin(az), rad * np.sin(elev), rad * np.cos(elev) * np.cos(az)])
    elif rtype == 'dolly':
        d_vec = ct - cp
        ln = np.linalg.norm(d_vec)
        if ln > 1e-4:
            cp = cp + (d_vec / ln) * float(rig.get('dolly_distance', 0.0)) * u
    elif rtype == 'truck':
        fwd = ct - cp
        fwd = fwd / max(np.linalg.norm(fwd), 1e-4)
        right = np.cross(fwd, np.array([0.0, 1.0, 0.0]))
        right = right / max(np.linalg.norm(right), 1e-4)
        shift = right * float(rig.get('truck_distance', 0.0)) * u
        cp = cp + shift; ct = ct + shift
    elif rtype == 'pedestal':
        shift = np.array([0.0, float(rig.get('pedestal_distance', 0.0)) * u, 0.0])
        cp = cp + shift; ct = ct + shift
    return cp, ct, fov


def interp_material_keys(mkeys, t):
    if not mkeys:
        return {}
    ks = sorted(mkeys, key=lambda k: k['t'])
    out = {}
    for field in ('color', 'metallic', 'roughness', 'emissive', 'opacity'):
        sub = [k for k in ks if field in k and k[field] is not None]
        if not sub:
            continue
        if t <= sub[0]['t']:
            out[field] = sub[0][field]
        elif t >= sub[-1]['t']:
            out[field] = sub[-1][field]
        else:
            for a, b in zip(sub, sub[1:]):
                if t <= b['t']:
                    u = ease((t - a['t']) / max(b['t'] - a['t'], 1e-6))
                    va, vb = np.asarray(a[field], float), np.asarray(b[field], float)
                    v = va * (1.0 - u) + vb * u
                    out[field] = tuple(v.tolist()) if v.ndim > 0 else float(v)
                    break
    return out


# technical look: a blueprint palette keyed by material, so kits and custom parts read as one clean illustration
TECH_PALETTE = {
    'painted_blue': (0.030, 0.140, 0.180), 'painted_red': (0.20, 0.05, 0.04), 'painted_gray': (0.018, 0.038, 0.052), 'painted_yellow': (0.25, 0.18, 0.04),
    'cast_iron': (0.04, 0.08, 0.10), 'steel': (0.12, 0.19, 0.22), 'brushed_steel': (0.11, 0.17, 0.20), 'chrome': (0.17, 0.25, 0.28),
    'bronze': (0.10, 0.42, 0.45), 'copper': (0.22, 0.14, 0.09), 'aluminium': (0.14, 0.21, 0.24), 'rubber': (0.01, 0.02, 0.03),
    'plastic_white': (0.20, 0.28, 0.31), 'plastic_black': (0.015, 0.025, 0.035), 'concrete': (0.03, 0.05, 0.06), 'floor': (0.012, 0.028, 0.04),
}


def material_of(o):
    name = o.get('material', 'steel')
    over = {}
    if 'color' in o: over['baseColor'] = tuple(o['color'])
    for k in ('metallic', 'roughness'):
        if k in o: over[k] = float(o[k])
    return name if name in MATERIALS else 'steel', over


def polyline_flow(f, rng, dur):
    path = geom.catmull(f['path'], 200)
    seg = np.linalg.norm(np.diff(path, axis=0), axis=1); L = np.concatenate([[0], np.cumsum(seg)])
    T, Nf, Bf = geom.frames(path)
    n = int(f.get('count', 400)); speed = float(f.get('speed', 1.0)); spread = float(f.get('spread', 0.08))
    life = L[-1] / speed
    start, end = float(f.get('start', 0)), float(f.get('end', dur))
    spawn = start - life + rng.random(n) * (end - start + life)
    ox, oy = (rng.random(n) - 0.5) * 2 * spread, (rng.random(n) - 0.5) * 2 * spread
    col = np.array(f.get('color', (0.3, 0.7, 1.0)), float) * 2.2
    def at(t, lag):
        age = t - lag - spawn
        alive = (age >= 0) & (age <= life) & (spawn >= start - life)
        d = np.clip(age * speed, 0, L[-1])
        idx = np.clip(np.searchsorted(L, d) - 1, 0, len(path) - 2)
        w = ((d - L[idx]) / np.maximum(seg[idx], 1e-9))[:, None]
        p = path[idx] * (1 - w) + path[idx + 1] * w + ox[:, None] * Nf[idx] + oy[:, None] * Bf[idx]
        fade = np.clip(age / 0.3, 0, 1) * np.clip((life - age) / 0.3, 0, 1)
        return p, alive, fade
    return at, col, float(f.get('size', 0.03))


def main(scene_path, out_mp4, track_path):
    S = json.load(open(scene_path))
    W, H, fps, dur = int(S['width']), int(S['height']), int(S.get('fps', 25)), float(S['duration'])
    q = S.get('quality', {})
    style = S.get('style', 'realistic')
    r = Renderer(W, H, msaa=int(q.get('msaa', 4)), shadow=int(q.get('shadow', 2048)), bloom=float(q.get('bloom', 0.5)),
                 exposure=float(S.get('environment', {}).get('exposure', 1.0)), style=style)
    tech = style == 'technical'
    if tech:
        r.bg_top, r.bg_bottom, r.fade_col = (0.055, 0.105, 0.14), (0.012, 0.028, 0.042), (0.02, 0.042, 0.06)
    if S.get('environment', {}).get('background') == 'light':
        r.bg_top, r.bg_bottom = (0.86, 0.87, 0.88), (0.62, 0.63, 0.65); r.fade_col = (0.7, 0.71, 0.73)
    rng = np.random.default_rng(int(S.get('seed', 11)))
    kit = None
    items = []          # dicts with mesh, base M, spin, keys, clip flag, id, parent
    if S.get('kit'):
        kit = KITS[S['kit']['name']](S['kit'].get('options', {}))
        hide = set(S.get('hide', []))
        for o in kit['objects']:
            if o['id'] in hide:
                continue
            restyle = next((x for x in S.get('objects', []) if x.get('id') == o['id'] and 'shape' not in x), {})
            mat, over = material_of({**{'material': o['material']}, **restyle})
            items.append(dict(id=o['id'], mesh=r.mesh(o['mesh']), base=o['M'], spin=o.get('spin'), keys=restyle.get('keys', []),
                              clip=o['clip'], mat=mat, over=over, hl=restyle.get('highlight', []), parent=None,
                              exploded_offset=tuple(restyle.get('exploded_offset', o.get('exploded_offset', (0.0, 0.0, 0.0)))),
                              explode_factor=float(restyle.get('explode_factor', S.get('explode_factor', 0.0))),
                              explode_keys=restyle.get('explode_keys', S.get('explode_keys', [])),
                              mech=restyle.get('mechanical_constraint'),
                              cutaway_hatch=tuple(restyle.get('cutaway_hatch_color')) if restyle.get('cutaway_hatch_color') else None,
                              material_keys=restyle.get('material_keys'), cross_section=restyle.get('cross_section'),
                              albedo=restyle.get('texture')))
    for o in S.get('objects', []):
        if 'shape' not in o:
            continue
        mesh = SHAPES[o['shape']](o.get('params', {}))
        M = trans(o.get('position', (0, 0, 0))) @ euler(o.get('rotation', (0, 0, 0)))
        sc = np.eye(4); sc[0, 0], sc[1, 1], sc[2, 2] = (o.get('scale', (1, 1, 1)) if isinstance(o.get('scale'), (list, tuple)) else [o.get('scale', 1)] * 3)
        mat, over = material_of(o)
        items.append(dict(id=o.get('id', f'obj{len(items)}'), mesh=r.mesh(mesh), base=M @ sc, spin=o.get('spin'), keys=o.get('keys', []),
                          clip=bool(o.get('clip', False)), mat=mat, over=over, hl=o.get('highlight', []), parent=o.get('parent'),
                          emissive=tuple(o.get('emissive', (0.0, 0.0, 0.0))),
                          exploded_offset=tuple(o.get('exploded_offset', (0.0, 0.0, 0.0))),
                          explode_factor=float(o.get('explode_factor', 0.0)),
                          explode_keys=o.get('explode_keys', []),
                          mech=o.get('mechanical_constraint'),
                          cutaway_hatch=tuple(o.get('cutaway_hatch_color')) if o.get('cutaway_hatch_color') else None,
                          material_keys=o.get('material_keys'), cross_section=o.get('cross_section'),
                          assembly_keys=o.get('assembly_keys'),
                          albedo=o.get('texture'), static_pos=o.get('position', (0, 0, 0)), static_rot=o.get('rotation', (0, 0, 0)), sc=sc))
    ground_y = kit['ground_y'] if kit else float(S.get('ground_y', -1.0))
    ground = r.mesh(geom.transform(geom.annulus(0, 14, 0, 96, nr=8), rot((1, 0, 0), -np.pi / 2)))
    byid = {it['id']: it for it in items}

    cams = S.get('camera') or ([dict(t=s * dur, pos=p, target=tg, fov=f) for s, p, tg, f in kit['shots']] if kit else
                               [dict(t=0, pos=(4, 2.5, 5), target=(0, 0, 0), fov=35)])
    cut = S.get('cut', 'default')
    if cut == 'default' and kit:
        cut = dict(start=kit['events']['cut'][0] * dur, end=kit['events']['cut'][1] * dur)
    fl = S.get('flow', 'default')
    if fl == 'default' and kit:
        fl = dict(start=kit['events']['flow'] * dur, end=dur)
    # kit flow particles
    kflow = None
    if kit and fl:
        f = kit['flow']; life = f['life']
        n = int(f['rate'] * (fl['end'] - fl['start'] + life) * float(S.get('flow_density', 1.0)))
        n = min(n, int(q.get('max_particles', 6000)))
        P = f['spawn'](rng, n)
        preroll = life if S.get('flow_preroll') else 0.0
        spawn = fl['start'] - preroll + rng.random(n) * (fl['end'] - fl['start'] + preroll)
        kflow = (P, spawn, f['positions'])
    pflows = [polyline_flow(f, rng, dur) for f in S.get('flows', [])]
    actors_spec = S.get('actors') or []
    actor_sys = ActorSystem(r) if actors_spec else None
    anchors = dict(kit['anchors']) if kit else {}
    anchors.update(S.get('anchors', {}))
    track = {k: [] for k in anchors}
    for ac in actors_spec:
        track[f"actor_{ac['id']}"] = []
    enc = Encoder(out_mp4, W, H, fps, crf=int(q.get('crf', 14)), preset=q.get('preset', 'medium'))
    frames = int(round(dur * fps))
    stills = S.get('stills')                      # debug/preview: render only these times to PNG
    times = [float(x) for x in stills] if stills else [i / fps for i in range(frames)]
    if stills:
        enc.close(); os.remove(out_mp4) if os.path.exists(out_mp4) else None
        frames = len(times)
    trail = int(q.get('trail', 7))
    t0 = time.time()
    prof = dict(scene=0.0, render=0.0, encode=0.0, track=0.0)
    for fi in range(frames):
        tp_s = time.time()
        t = times[fi]
        world = {}
        draw = []
        for it in items:
            if it['keys'] or it.get('parent'):
                pos = interp_keys(it['keys'], t, 'position', np.asarray(it.get('static_pos', (0, 0, 0)), float))
                rt = interp_keys(it['keys'], t, 'rotation', np.asarray(it.get('static_rot', (0, 0, 0)), float))
                M = trans(pos) @ euler(rt) @ it.get('sc', np.eye(4)) if 'static_pos' in it else trans(pos - 0) @ it['base']
            else:
                M = it['base']
            ang_self = 0.0
            if it['spin']:
                ang_self = it['spin']['rpm'] / 60 * 2 * np.pi * t
                M = M @ rot(it['spin'].get('axis', (0, 0, 1)), ang_self)
            it['_cur_ang'] = ang_self
            mc = it.get('mech')
            if mc:
                drv = byid.get(mc.get('driver_id'))
                drv_ang = float(drv.get('_cur_ang', 0.0)) if drv else 0.0
                if mc.get('type') == 'gear_ratio':
                    zt = max(1.0, float(mc.get('driver_teeth', 20)))
                    zd = max(1.0, float(mc.get('driven_teeth', 20)))
                    ph = np.radians(float(mc.get('phase_offset_deg', 0.0)))
                    driven_ang = -drv_ang * (zt / zd) + ph
                    it['_cur_ang'] = driven_ang
                    M = M @ rot(mc.get('axis', (0, 0, 1)), driven_ang)
                elif mc.get('type') == 'crank_slider':
                    cr = float(mc.get('crank_radius', 0.4))
                    rl = max(cr * 1.1, float(mc.get('rod_length', 1.2)))
                    s_ax = np.asarray(mc.get('slide_axis', (1, 0, 0)), float)
                    role = mc.get('role', 'piston')
                    if role == 'piston':
                        disp = cr * np.cos(drv_ang) + np.sqrt(max(1e-6, rl * rl - (cr * np.sin(drv_ang)) ** 2)) - rl
                        M = trans(s_ax * disp) @ M
                    elif role == 'conrod':
                        phi = -np.arcsin(np.clip((cr / rl) * np.sin(drv_ang), -0.999, 0.999))
                        M = trans((cr * np.cos(drv_ang), cr * np.sin(drv_ang), 0.0)) @ rot(mc.get('axis', (0, 0, 1)), phi) @ M
            e_off = it.get('exploded_offset') or (0.0, 0.0, 0.0)
            if any(abs(v) > 1e-5 for v in e_off):
                ek = it.get('explode_keys') or ([{'t': k['t'], 'value': k['factor']} for k in (it.get('assembly_keys') or [])] or S.get('explode_keys') or [])
                ef = float(interp_keys(ek, t, 'value', np.array(it.get('explode_factor', S.get('explode_factor', 0.0)))))
                if abs(ef) > 1e-5:
                    M = trans(tuple(v * ef for v in e_off)) @ M
            if it.get('parent') and it['parent'] in world:
                M = world[it['parent']] @ M
            world[it['id']] = M
            op = float(interp_keys(it['keys'], t, 'opacity', np.array(1.0)))
            hl = max([ease((t - a) / 0.35) * ease((b - t) / 0.35) for a, b in it['hl']] or [0.0])
            clip = None
            cs_obj = it.get('cross_section')
            if cs_obj and cs_obj.get('enabled'):
                n_cs = np.asarray(cs_obj.get('plane_normal', (0, 0, 1)), float)
                n_len = np.linalg.norm(n_cs)
                n_cs = n_cs / n_len if n_len > 1e-6 else np.array([0.0, 0.0, 1.0])
                off_ks = [{'t': k['t'], 'value': k['offset']} for k in (cs_obj.get('offset_keys') or [])]
                off_v = float(interp_keys(off_ks, t, 'value', np.array(float(cs_obj.get('offset', 0.0)))))
                clip = (1, (float(n_cs[0]), float(n_cs[1]), float(n_cs[2]), off_v), (0.0, 0.0, 0.0, 0.0))
            elif it['clip'] and kit and cut:
                u = ease((t - cut['start']) / max(cut['end'] - cut['start'], 1e-3))
                A = list(kit['cut']['A']); A[3] = kit['cut']['A_far'] * (1 - u) + A[3] * u
                clip = (2, tuple(A), tuple(kit['cut']['B']))
            over = dict(it['over'])
            em_val = it.get('emissive', (0.0, 0.0, 0.0))
            mk_now = interp_material_keys(it.get('material_keys'), t)
            if 'color' in mk_now: over['baseColor'] = tuple(mk_now['color'])
            if 'metallic' in mk_now: over['metallic'] = float(mk_now['metallic'])
            if 'roughness' in mk_now: over['roughness'] = float(mk_now['roughness'])
            if 'emissive' in mk_now: em_val = tuple(mk_now['emissive'])
            if 'opacity' in mk_now: op = float(mk_now['opacity'])
            if tech and 'baseColor' not in over:
                over = {**over, 'baseColor': TECH_PALETTE.get(it['mat'], (0.2, 0.45, 0.5))}
            draw.append(dict(mesh=it['mesh'], M=M, mat=it['mat'], mat_over=over, clip=clip, opacity=op, highlight=hl * (1.0 if tech else 1.6),
                             emissive=em_val,
                             cut_color=(it.get('cutaway_hatch') or ((0.16, 0.42, 0.47) if tech else (0.78, 0.25, 0.12))),
                             albedo=it.get('albedo')))
        actor_pts = {}
        if actor_sys:
            for ac in actors_spec:
                adraw, apt = actor_sys.build_draw(ac, t)
                draw.extend(adraw)
                actor_pts[f"actor_{ac['id']}"] = apt
        if not tech:
            sk = sky_at(S, t)
            if sk:
                r.set_sky(sk['bg_top'], sk['bg_bottom'], sk['fade'], sk['ldir'], sk['lcol'], sk['env'])
        l_cfg = S.get('lighting') or {}
        if l_cfg.get('key_keys'):
            kk = sorted(l_cfg['key_keys'], key=lambda x: x['t'])
            if any('direction' in k for k in kk):
                d_v = interp_keys(kk, t, 'direction', r.light_dir)
                dn = np.linalg.norm(d_v)
                if dn > 1e-6: r.light_dir = d_v / dn
            if any('color' in k for k in kk) or any('intensity' in k for k in kk):
                c_v = interp_keys(kk, t, 'color', np.array([1.0, 1.0, 1.0]))
                i_v = float(interp_keys(kk, t, 'intensity', np.array(1.8)))
                r.light_col = np.asarray(c_v, float) * i_v
        if l_cfg.get('fill_color') or l_cfg.get('fill_intensity') is not None:
            fc = np.asarray(l_cfg.get('fill_color') or (0.65, 0.80, 1.0), float)
            r.fill_col = fc * float(l_cfg.get('fill_intensity', 0.45))
        if l_cfg.get('rim_color') or l_cfg.get('rim_intensity') is not None:
            rc = np.asarray(l_cfg.get('rim_color') or (0.85, 1.0, 1.2), float)
            r.rim2_col = rc * float(l_cfg.get('rim_intensity', 0.8))
        env_cfg = S.get('environment') or {}
        floor_over = {'baseColor': TECH_PALETTE['floor']} if tech else {}
        if env_cfg.get('ground_color') is not None:
            floor_over['baseColor'] = tuple(float(v) for v in env_cfg['ground_color'][:3])
        if env_cfg.get('ground_roughness') is not None:
            floor_over['roughness'] = float(env_cfg['ground_roughness'])
        if env_cfg.get('ground_metallic') is not None:
            floor_over['metallic'] = float(env_cfg['ground_metallic'])
        draw.append(dict(mesh=ground, M=trans((0, ground_y, 0)), mat='floor', fade=11.0, cast=False,
                         mat_over=floor_over))
        # particles
        ps, cs, ss = [], [], []
        if kflow:
            P, spawn, posf = kflow
            for k in range(trail):
                lag = k * 0.022
                age = t - lag - spawn
                pos, pr, sp, alive, fade = posf(P, age, t - lag)
                alive &= age >= 0
                if not alive.any():
                    continue
                c = np.stack([np.interp(pr, [0, .35, .6, .8, 1], [0.15, 0.1, 0.35, 1.0, 1.0]),
                              np.interp(pr, [0, .35, .6, .8, 1], [0.45, 0.85, 1.0, 0.62, 0.32]),
                              np.interp(pr, [0, .35, .6, .8, 1], [1.0, 1.0, 0.45, 0.12, 0.08])], -1)
                a = (1 - k / trail) ** 1.4 * fade * (0.55 + 0.8 * sp)
                ps.append(pos[alive]); cs.append(np.c_[c[alive] * (1.1 if tech else 1.7), a[alive] * (0.6 if tech else 0.8)]); ss.append(np.full(alive.sum(), 0.022 * (1 - 0.5 * k / trail)))
        for at, col, size in pflows:
            for k in range(trail):
                p, alive, fade = at(t, k * 0.022)
                if alive.any():
                    a = (1 - k / trail) ** 1.4 * fade
                    ps.append(p[alive]); cs.append(np.c_[np.tile(col, (alive.sum(), 1)), a[alive]]); ss.append(np.full(alive.sum(), size * (1 - 0.5 * k / trail)))
        parts = (np.vstack(ps), np.vstack(cs), np.concatenate(ss)) if ps else None
        cp, ct, fov = camera_at(cams, t)
        cam_cfg = S.get('camera_spec') or {}
        if cam_cfg.get('focal_length_mm'):
            fov = resolve_focal_fov(cam_cfg, fov)
        cp, ct, fov = apply_camera_rig(cp, ct, fov, {**cam_cfg, 'fps': fps}, t, dur, world)
        dof_cfg = dict(cam_cfg.get('dof') or {})
        if dof_cfg.get('enabled') and dof_cfg.get('focus_keys'):
            fks = sorted(dof_cfg['focus_keys'], key=lambda x: x['t'])
            dof_cfg['focus_distance'] = float(interp_keys(fks, t, 'focus_distance', np.array(dof_cfg.get('focus_distance', 5.0))))
            if any('strength' in k for k in fks):
                dof_cfg['strength'] = float(interp_keys(fks, t, 'strength', np.array(dof_cfg.get('strength', 0.6))))
        prof['scene'] += time.time() - tp_s
        tp0 = time.time()
        frame = r.render(draw, cp, ct, fov, particles=parts, shadow_center=kit['bounds_center'] if kit else (0, 0, 0),
                         shadow_extent=kit['bounds_extent'] if kit else float(S.get('shadow_extent', 4.0)), seed=fi * 0.37,
                         projection=cam_cfg.get('projection', 'perspective'), ortho_scale=float(cam_cfg.get('ortho_scale', 2.8)), dof=dof_cfg)
        prof['render'] += time.time() - tp0; tp0 = time.time()
        if stills:
            from PIL import Image
            Image.frombytes('RGB', (W, H), frame).transpose(Image.FLIP_TOP_BOTTOM).save(f'{out_mp4}.{fi:02d}.png')
        else:
            enc.write(frame)
        prof['encode'] += time.time() - tp0; tp0 = time.time()
        names = list(anchors) + list(actor_pts)
        pts = []
        for n_ in anchors:
            a = anchors[n_]; p = np.r_[np.asarray(a['point'], float), 1.0]
            if a.get('object') and a['object'] in world:
                p = world[a['object']] @ p
            pts.append(p[:3])
        for n_ in actor_pts:
            pts.append(actor_pts[n_])
        for n_, (x, y, vis) in zip(names, r.project(pts) if pts else []):
            track[n_].append([None if x is None else round(x, 1), None if y is None else round(y, 1), 1 if vis else 0])
        prof['track'] += time.time() - tp0
        if fi % 50 == 0:
            el = time.time() - t0
            print(f'frame {fi}/{frames}  {fi / max(el, 1e-6):.2f} fps', flush=True)
    if not stills:
        enc.close()
    el = time.time() - t0
    json.dump(dict(fps=fps, width=W, height=H, frames=frames, seconds=round(el, 1), anchors=track), open(track_path, 'w'))
    print(f'done {frames} frames in {el:.1f}s ({frames / el:.2f} fps)  per-frame ms: ' +
          ' '.join(f'{k}={v / frames * 1000:.0f}' for k, v in prof.items()), flush=True)


if __name__ == '__main__':
    main(*sys.argv[1:4])
