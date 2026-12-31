"""Procedural geometry. Every builder returns (positions Nx3, normals Nx3, indices Mx3) as float32/uint32 numpy arrays.
Surfaces are parametric grids: f(u, v) -> point; normals come from the grid's partial derivatives, so curved parts are smooth."""
import numpy as np

TAU = 2 * np.pi


def grid(P, flip=False, wrap_v=False):
    """P: (nu, nv, 3) points. Returns mesh with smooth normals; wrap_v closes the v direction (seam)."""
    nu, nv, _ = P.shape
    du = np.gradient(P, axis=0)
    if wrap_v:
        dv = (np.roll(P, -1, axis=1) - np.roll(P, 1, axis=1)) * 0.5
    else:
        dv = np.gradient(P, axis=1)
    N = np.cross(du, dv)
    if flip:
        N = -N
    ln = np.linalg.norm(N, axis=2, keepdims=True)
    N = np.where(ln > 1e-12, N / np.maximum(ln, 1e-12), 0)
    for _ in range(2):   # poles / disc centres have zero-length normals: take the neighbouring row's
        bad = np.linalg.norm(N, axis=2) < 0.5
        if not bad.any():
            break
        N = np.where(bad[..., None], np.roll(N, -1, 0) + np.roll(N, 1, 0), N)
        N /= np.maximum(np.linalg.norm(N, axis=2, keepdims=True), 1e-12)
    i, j = np.meshgrid(np.arange(nu - 1), np.arange(nv if wrap_v else nv - 1), indexing='ij')
    a = i * nv + j
    b = (i + 1) * nv + j
    c = (i + 1) * nv + (j + 1) % nv
    d = i * nv + (j + 1) % nv
    tri = np.concatenate([np.stack([a, b, c], -1).reshape(-1, 3), np.stack([a, c, d], -1).reshape(-1, 3)])
    if flip:
        tri = tri[:, ::-1]
    return P.reshape(-1, 3).astype('f4'), N.reshape(-1, 3).astype('f4'), tri.astype('u4')


def merge(*meshes):
    ps, ns, ts, off = [], [], [], 0
    for p, n, t in meshes:
        ps.append(p); ns.append(n); ts.append(t + off); off += len(p)
    return np.concatenate(ps), np.concatenate(ns), np.concatenate(ts)


def transform(mesh, M):
    p, n, t = mesh
    p2 = p @ M[:3, :3].T + M[:3, 3]
    n2 = n @ np.linalg.inv(M[:3, :3])
    n2 /= np.maximum(np.linalg.norm(n2, axis=1, keepdims=True), 1e-12)
    return p2.astype('f4'), n2.astype('f4'), t


def flat_quad(a, b, c, d):
    p = np.array([a, b, c, d], 'f4')
    n = np.cross(p[1] - p[0], p[2] - p[0]); n /= np.linalg.norm(n)
    return p, np.repeat(n[None], 4, 0).astype('f4'), np.array([[0, 1, 2], [0, 2, 3]], 'u4')


# ---------- primitives (axis = +z unless noted)

def annulus(r0, r1, z, seg=96, flip=False, nr=2):
    u = np.linspace(r0, r1, nr)[:, None]; v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([u * np.cos(v), u * np.sin(v), np.full_like(u * v, z)], -1)
    return grid(P, flip=flip, wrap_v=True)


def cylinder_side(r, z0, z1, seg=96, flip=False, nz=2):
    u = np.linspace(z0, z1, nz)[:, None]; v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([r * np.cos(v) + 0 * u, r * np.sin(v) + 0 * u, u + 0 * v], -1)
    return grid(P, flip=not flip, wrap_v=True)


def cylinder(r, h, seg=96, center=True):
    z0, z1 = (-h / 2, h / 2) if center else (0, h)
    return merge(cylinder_side(r, z0, z1, seg), annulus(0, r, z1, seg), annulus(0, r, z0, seg, flip=True))


def tube(r_out, r_in, h, seg=96, center=True):
    """Thick-walled pipe (closed solid: outer, inner, two ring faces)."""
    z0, z1 = (-h / 2, h / 2) if center else (0, h)
    return merge(cylinder_side(r_out, z0, z1, seg), cylinder_side(r_in, z0, z1, seg, flip=True),
                 annulus(r_in, r_out, z1, seg), annulus(r_in, r_out, z0, seg, flip=True))


def box(sx, sy, sz):
    x, y, z = sx / 2, sy / 2, sz / 2
    c = lambda *v: np.array(v, 'f4')
    return merge(
        flat_quad(c(-x, -y, z), c(x, -y, z), c(x, y, z), c(-x, y, z)), flat_quad(c(x, -y, -z), c(-x, -y, -z), c(-x, y, -z), c(x, y, -z)),
        flat_quad(c(x, -y, z), c(x, -y, -z), c(x, y, -z), c(x, y, z)), flat_quad(c(-x, -y, -z), c(-x, -y, z), c(-x, y, z), c(-x, y, -z)),
        flat_quad(c(-x, y, z), c(x, y, z), c(x, y, -z), c(-x, y, -z)), flat_quad(c(-x, -y, -z), c(x, -y, -z), c(x, -y, z), c(-x, -y, z)))


def rounded_box(sx, sy, sz, r=0.04, seg=6):
    """Box with rounded edges (superellipsoid-ish), smooth and cheap."""
    u = np.linspace(-np.pi / 2, np.pi / 2, 4 * seg + 2)[:, None]; v = np.linspace(-np.pi, np.pi, 8 * seg, endpoint=False)[None]
    e = 0.12
    f = lambda w, p: np.sign(w) * np.abs(w) ** p
    P = np.stack([sx / 2 * f(np.cos(u), e) * f(np.cos(v), e), sy / 2 * f(np.cos(u), e) * f(np.sin(v), e), sz / 2 * f(np.sin(u), e) + 0 * v], -1)
    return grid(P, wrap_v=True, flip=True)


def sphere(r, seg=48):
    u = np.linspace(-np.pi / 2, np.pi / 2, seg // 2 + 1)[:, None]; v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([r * np.cos(u) * np.cos(v), r * np.cos(u) * np.sin(v), r * np.sin(u) + 0 * v], -1)
    return grid(P, wrap_v=True, flip=True)


def torus(R, r, seg=96, rseg=24):
    u = np.linspace(0, TAU, seg + 1)[:, None]; v = np.linspace(0, TAU, rseg, endpoint=False)[None]
    P = np.stack([(R + r * np.cos(v)) * np.cos(u), (R + r * np.cos(v)) * np.sin(u), r * np.sin(v) + 0 * u], -1)
    return grid(P, wrap_v=True)


def frames(path):
    """Parallel-transport frames along a polyline path (n,3) -> T, N, B."""
    T = np.gradient(path, axis=0); T /= np.linalg.norm(T, axis=1, keepdims=True)
    N = np.zeros_like(T); B = np.zeros_like(T)
    ref = np.array([0, 0, 1.0]) if abs(T[0, 2]) < 0.9 else np.array([1.0, 0, 0])
    N[0] = np.cross(T[0], ref); N[0] /= np.linalg.norm(N[0])
    for i in range(1, len(path)):
        n = N[i - 1] - T[i] * np.dot(N[i - 1], T[i])
        N[i] = n / np.linalg.norm(n)
    B = np.cross(T, N)
    return T, N, B


def sweep(path, radius, seg=48, flip=False, Nf=None, Bf=None):
    """Circle of radius[i] swept along path[i]."""
    if Nf is None:
        _, Nf, Bf = frames(path)
    v = np.linspace(0, TAU, seg, endpoint=False)[None, :, None]
    r = np.asarray(radius, float).reshape(-1, 1, 1)
    P = path[:, None] + r * (np.cos(v) * Nf[:, None] + np.sin(v) * Bf[:, None])
    return grid(P, flip=not flip, wrap_v=True)


def pipe_path(path, r_out, r_in, seg=48):
    """Thick-walled bent pipe along a path (open ends get ring caps)."""
    T, Nf, Bf = frames(path)
    out = sweep(path, np.full(len(path), r_out), seg, Nf=Nf, Bf=Bf)
    inn = sweep(path, np.full(len(path), r_in), seg, flip=True, Nf=Nf, Bf=Bf)
    caps = []
    for i, s in ((0, -1), (-1, 1)):
        v = np.linspace(0, TAU, seg, endpoint=False)[None]
        rr = np.array([r_in, r_out])[:, None]
        P = path[i] + rr[..., None] * (np.cos(v)[..., None] * Nf[i] + np.sin(v)[..., None] * Bf[i])
        m = grid(P, wrap_v=True, flip=(i == 0))
        caps.append(m)
    return merge(out, inn, *caps)


def catmull(points, n=64):
    P = np.asarray(points, float)
    if len(P) < 3:
        return np.linspace(P[0], P[-1], n)
    P = np.vstack([2 * P[0] - P[1], P, 2 * P[-1] - P[-2]])
    out = []
    segs = len(P) - 3
    for i in range(segs):
        p0, p1, p2, p3 = P[i:i + 4]
        for t in np.linspace(0, 1, max(2, n // segs), endpoint=(i == segs - 1)):
            t2, t3 = t * t, t * t * t
            out.append(0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3))
    return np.array(out)


def spur_gear(teeth=20, module=0.1, width=0.2, bore=0.15, seg_per_tooth=12):
    """Extruded spur gear (trapezoidal teeth with rounded tips), axis z."""
    R = module * teeth / 2; ra, rf = R + module, R - 1.25 * module
    n = teeth * seg_per_tooth
    th = np.linspace(0, TAU, n, endpoint=False)
    ph = (th * teeth / TAU) % 1.0
    prof = np.clip(np.abs(ph - 0.5) * 4 - 0.5, 0, 1)            # 0 at tooth centre .. 1 in the gap
    prof = 0.5 - 0.5 * np.cos(np.pi * prof)
    rr = ra - (ra - rf) * prof
    z = np.array([-width / 2, width / 2])[:, None]
    P = np.stack([rr * np.cos(th) + 0 * z, rr * np.sin(th) + 0 * z, z + 0 * th], -1)
    side = grid(P, wrap_v=True, flip=True)
    faces = []
    for zz, fl in ((width / 2, False), (-width / 2, True)):
        u = np.linspace(0, 1, 2)[:, None]
        Q = np.stack([(bore + (rr - bore) * u) * np.cos(th), (bore + (rr - bore) * u) * np.sin(th), np.full_like(u * th, zz)], -1)
        faces.append(grid(Q, wrap_v=True, flip=fl))
    return merge(side, *faces, cylinder_side(bore, -width / 2, width / 2, 48, flip=True))


def finned_cylinder(r, h, fins=24, fin_h=0.06, seg=192, center=True):
    """Motor body: cylinder with axial cooling fins (radius modulated)."""
    z0, z1 = (-h / 2, h / 2) if center else (0, h)
    v = np.linspace(0, TAU, seg, endpoint=False)
    rr = r + fin_h * np.clip(np.cos(v * fins) * 3 - 2, 0, 1) ** 0.6
    u = np.array([z0, z1])[:, None]
    P = np.stack([rr * np.cos(v) + 0 * u, rr * np.sin(v) + 0 * u, u + 0 * v], -1)
    caps = []
    for zz, fl in ((z1, False), (z0, True)):
        w = np.linspace(0, 1, 2)[:, None]
        Q = np.stack([w * rr * np.cos(v), w * rr * np.sin(v), np.full_like(w * v, zz)], -1)
        caps.append(grid(Q, wrap_v=True, flip=fl))
    return merge(grid(P, wrap_v=True, flip=True), *caps)


def bolt_ring(n, R, z, r=0.035, h=0.05, axis_flip=False):
    ms = []
    for k in range(n):
        a = TAU * k / n
        M = np.eye(4); M[:3, 3] = [R * np.cos(a), R * np.sin(a), z + (h / 2 if not axis_flip else -h / 2)]
        ms.append(transform(hexagon_prism(r, h), M))
    return merge(*ms)


def hexagon_prism(r, h):
    v = np.linspace(0, TAU, 7)[:6] + np.pi / 6
    pts = np.stack([r * np.cos(v), r * np.sin(v)], -1)
    meshes = []
    for i in range(6):
        a, b = pts[i], pts[(i + 1) % 6]
        meshes.append(flat_quad([a[0], a[1], -h / 2], [b[0], b[1], -h / 2], [b[0], b[1], h / 2], [a[0], a[1], h / 2]))
    top = (np.vstack([[0, 0, h / 2], np.c_[pts, np.full(6, h / 2)]]).astype('f4'), np.tile([0, 0, 1], (7, 1)).astype('f4'),
           np.array([[0, i + 1, (i + 1) % 6 + 1] for i in range(6)], 'u4'))
    bot = (np.vstack([[0, 0, -h / 2], np.c_[pts, np.full(6, -h / 2)]]).astype('f4'), np.tile([0, 0, -1], (7, 1)).astype('f4'),
           np.array([[0, (i + 1) % 6 + 1, i + 1] for i in range(6)], 'u4'))
    return merge(*meshes, top, bot)


def impeller(R2=1.0, r_eye=0.32, r_hub=0.16, vanes=6, height=0.16, plate=0.04, wrap=1.35, thick=0.035):
    """Semi-open centrifugal impeller: back plate + hub + backward-curved vanes (log spiral). Rotation is +z (CCW seen from +z).
    Vanes curve backwards: theta(r) = th0 - wrap * ln(r / r1)."""
    parts = [cylinder_side(R2, -plate, 0, 192), annulus(r_hub, R2, 0, 192, nr=3), annulus(0, R2, -plate, 192, flip=True)]
    # hub with rounded nose cone
    u = np.linspace(0, np.pi / 2, 14)[:, None]; v = np.linspace(0, TAU, 64, endpoint=False)[None]
    nose = np.stack([r_hub * np.cos(u) * np.cos(v), r_hub * np.cos(u) * np.sin(v), height * 0.6 + r_hub * 1.1 * np.sin(u) + 0 * v], -1)
    parts += [cylinder_side(r_hub, 0, height * 0.6, 64), grid(nose, wrap_v=True, flip=True)]
    r1 = r_eye * 0.85
    rs = np.linspace(r1, R2, 40)
    for k in range(vanes):
        th0 = TAU * k / vanes
        th = th0 - wrap * np.log(rs / r1)
        dth = thick / rs
        # vane height tapers from inlet (taller) to outlet
        hz = height * (1.0 - 0.45 * (rs - r1) / (R2 - r1))
        z = np.array([0.0, 1.0])[:, None]
        for sgn in (-1, 1):
            a = th + sgn * dth / 2
            P = np.stack([rs * np.cos(a) + 0 * z, rs * np.sin(a) + 0 * z, z * hz], -1)
            parts.append(grid(P, flip=(sgn < 0)))
        # top edge and tip
        w = np.array([-0.5, 0.5])[:, None]
        a = th + w * dth
        P = np.stack([rs * np.cos(a), rs * np.sin(a), hz + 0 * a], -1)
        parts.append(grid(P, flip=True))
        ta = th[-1] + np.array([-0.5, 0.5]) * dth[-1]
        p0 = [R2 * np.cos(ta[0]), R2 * np.sin(ta[0])]; p1 = [R2 * np.cos(ta[1]), R2 * np.sin(ta[1])]
        parts.append(flat_quad([p0[0], p0[1], 0], [p1[0], p1[1], 0], [p1[0], p1[1], hz[-1]], [p0[0], p0[1], hz[-1]]))
    return merge(*parts)


def volute_centerline(R2, a0, a1, phi0, n=160, out_len=1.5, n_out=24):
    """Spiral centreline around the impeller (z = 0, CCW from phi0 to 2pi) then a straight tangent discharge along +y at x = rc(2pi)."""
    phi = np.linspace(phi0, TAU, n)
    s = (phi - phi0) / (TAU - phi0)
    a = a0 + (a1 - a0) * s ** 0.85
    rc = R2 + 0.06 + a
    spiral = np.stack([rc * np.cos(phi), rc * np.sin(phi), np.zeros_like(phi)], -1)
    x_end = rc[-1]
    ys = np.linspace(0, out_len, n_out)[1:]
    straight = np.stack([np.full_like(ys, x_end), ys, np.zeros_like(ys)], -1)
    radius = np.concatenate([a, np.full(len(ys), a1)])
    return np.vstack([spiral, straight]), radius, rc


def volute(R2=1.0, a0=0.1, a1=0.36, phi0=0.55, wall=0.05, out_len=1.5):
    path, rad, _ = volute_centerline(R2, a0, a1, phi0, out_len=out_len)
    T, Nf, Bf = frames(path)
    outer = sweep(path, rad + wall, 64, Nf=Nf, Bf=Bf)
    inner = sweep(path, rad, 64, flip=True, Nf=Nf, Bf=Bf)
    # ring face at discharge end
    v = np.linspace(0, TAU, 64, endpoint=False)[None]
    rr = np.array([rad[-1], rad[-1] + wall])[:, None]
    P = path[-1] + rr[..., None] * (np.cos(v)[..., None] * Nf[-1] + np.sin(v)[..., None] * Bf[-1])
    return merge(outer, inner, grid(P, wrap_v=True, flip=True)), path, rad


def capsule(r=0.1, h=0.4, seg=32, rings=8):
    """Smooth capsule along +z centered at origin (total length h + 2*r)."""
    u1 = np.linspace(-np.pi / 2, 0.0, rings + 1)
    u2 = np.linspace(0.0, np.pi / 2, rings + 1)
    if h <= 1e-6:
        rr = np.concatenate([r * np.cos(u1), r * np.cos(u2[1:])])[:, None]
        zz = np.concatenate([r * np.sin(u1), r * np.sin(u2[1:])])[:, None]
    else:
        rr = np.concatenate([r * np.cos(u1), r * np.cos(u2)])[:, None]
        zz = np.concatenate([-h / 2 + r * np.sin(u1), h / 2 + r * np.sin(u2)])[:, None]
    v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([rr * np.cos(v), rr * np.sin(v), zz + 0 * v], -1)
    return grid(P, wrap_v=True, flip=True)


def cone(r=0.5, h=1.0, seg=48, center=True):
    """Closed solid cone along +z (base at z0, apex at z1)."""
    z0, z1 = (-h / 2, h / 2) if center else (0.0, h)
    u = np.linspace(0.0, 1.0, 4)[:, None]
    rr = r * (1.0 - u) + 1e-4 * u
    zz = z0 + (z1 - z0) * u
    v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([rr * np.cos(v), rr * np.sin(v), zz + 0 * v], -1)
    return merge(grid(P, flip=True, wrap_v=True), annulus(0, r, z0, seg, flip=True))


def dome(r=0.5, seg=32):
    """Closed upper hemisphere dome along +z (base at z = 0)."""
    u = np.linspace(0.0, np.pi / 2, max(6, seg // 4 + 1))[:, None]
    v = np.linspace(0, TAU, seg, endpoint=False)[None]
    P = np.stack([r * np.cos(u) * np.cos(v), r * np.cos(u) * np.sin(v), r * np.sin(u) + 0 * v], -1)
    return merge(grid(P, wrap_v=True, flip=True), annulus(0, r, 0.0, seg, flip=True))


def load_obj(path, normalize=True):
    """Load a Wavefront .obj mesh (v and f), triangulate n-gons, compute smooth vertex normals."""
    verts, tris = [], []
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            parts = line.split()
            if parts[0] == 'v' and len(parts) >= 4:
                verts.append([float(parts[1]), float(parts[2]), float(parts[3])])
            elif parts[0] == 'f' and len(parts) >= 4:
                idxs = []
                n_v = len(verts)
                for tok in parts[1:]:
                    vi = int(tok.split('/')[0])
                    idxs.append(vi - 1 if vi > 0 else n_v + vi)
                for k in range(1, len(idxs) - 1):
                    tris.append([idxs[0], idxs[k], idxs[k + 1]])
    if not verts or not tris:
        raise ValueError(f'Empty or invalid OBJ mesh: {path}')
    P = np.asarray(verts, 'f4')
    T = np.asarray(tris, 'u4')
    if normalize:
        center = (P.min(0) + P.max(0)) * 0.5
        scale = float(max((P.max(0) - P.min(0)).max(), 1e-6))
        P = ((P - center) / scale).astype('f4')
    v0, v1, v2 = P[T[:, 0]], P[T[:, 1]], P[T[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    N = np.zeros_like(P, dtype='f4')
    for k in range(3):
        np.add.at(N, T[:, k], fn)
    ln = np.linalg.norm(N, axis=1, keepdims=True)
    N = np.where(ln > 1e-12, N / np.maximum(ln, 1e-12), np.array([[0.0, 1.0, 0.0]], 'f4')).astype('f4')
    return P, N, T


def _gltf_accessor_array(gltf, bin_blob, acc_idx):
    import numpy as _np
    acc = gltf['accessors'][acc_idx]
    bv = gltf['bufferViews'][acc['bufferView']]
    comp_map = {5120: 'i1', 5121: 'u1', 5122: 'i2', 5123: 'u2', 5125: 'u4', 5126: 'f4'}
    cnt_map = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}
    dtype = _np.dtype('<' + comp_map[acc['componentType']])
    n_comp = cnt_map[acc['type']]
    count = int(acc['count'])
    offset = int(bv.get('byteOffset', 0)) + int(acc.get('byteOffset', 0))
    stride = int(bv.get('byteStride', 0))
    item_bytes = dtype.itemsize * n_comp
    if stride and stride != item_bytes:
        raw = _np.frombuffer(bin_blob, dtype=_np.uint8, count=stride * (count - 1) + item_bytes, offset=offset)
        arr = _np.lib.stride_tricks.as_strided(raw, shape=(count, item_bytes), strides=(stride, 1)).copy().view(dtype).reshape(count, n_comp)
    else:
        arr = _np.frombuffer(bin_blob, dtype=dtype, count=count * n_comp, offset=offset).copy().reshape(count, n_comp)
    return arr.squeeze() if n_comp == 1 else arr


def _read_gltf_bundle(path):
    import base64, json, os, struct
    with open(path, 'rb') as fh:
        data = fh.read()
    if data[:4] == b'glTF':
        magic, version, length = struct.unpack_from('<III', data, 0)
        if version != 2:
            raise ValueError(f'Unsupported GLB version: {version}')
        off = 12
        gltf = None
        bin_blob = b''
        while off < len(data):
            clen, ctype = struct.unpack_from('<II', data, off)
            off += 8
            chunk = data[off:off + clen]
            off += clen
            if ctype == 0x4E4F534A:  # JSON
                gltf = json.loads(chunk.decode('utf-8'))
            elif ctype == 0x004E4942:  # BIN
                bin_blob = chunk
        if gltf is None:
            raise ValueError('GLB missing JSON chunk')
        return gltf, bin_blob
    gltf = json.loads(data.decode('utf-8'))
    bin_blob = b''
    if gltf.get('buffers'):
        uri = gltf['buffers'][0].get('uri', '')
        if uri.startswith('data:'):
            bin_blob = base64.b64decode(uri.split(',', 1)[1])
        elif uri:
            # Restrict external buffer URI strictly to basename inside same directory
            safe_dir = os.path.dirname(os.path.abspath(path))
            buf_path = os.path.join(safe_dir, os.path.basename(uri))
            if os.path.isfile(buf_path):
                with open(buf_path, 'rb') as bf:
                    bin_blob = bf.read()
    return gltf, bin_blob


def load_gltf(path, normalize=True):
    """Pure-Python glTF 2.0 / GLB mesh loader returning merged (P, N, T)."""
    gltf, bin_blob = _read_gltf_bundle(path)
    meshes_out = []
    for m in gltf.get('meshes') or []:
        for prim in m.get('primitives') or []:
            attrs = prim.get('attributes') or {}
            if 'POSITION' not in attrs:
                continue
            P = _gltf_accessor_array(gltf, bin_blob, attrs['POSITION']).astype('f4')
            if 'indices' in prim:
                idx = _gltf_accessor_array(gltf, bin_blob, prim['indices']).astype('u4').reshape(-1, 3)
            else:
                idx = np.arange(len(P), dtype='u4').reshape(-1, 3)
            if 'NORMAL' in attrs:
                N = _gltf_accessor_array(gltf, bin_blob, attrs['NORMAL']).astype('f4')
            else:
                v0, v1, v2 = P[idx[:, 0]], P[idx[:, 1]], P[idx[:, 2]]
                fn = np.cross(v1 - v0, v2 - v0)
                N = np.zeros_like(P, dtype='f4')
                for k in range(3):
                    np.add.at(N, idx[:, k], fn)
                ln = np.linalg.norm(N, axis=1, keepdims=True)
                N = np.where(ln > 1e-12, N / np.maximum(ln, 1e-12), np.array([[0.0, 1.0, 0.0]], 'f4')).astype('f4')
            meshes_out.append((P, N, idx))
    if not meshes_out:
        raise ValueError(f'No triangulated meshes found in glTF/GLB: {path}')
    P, N, T = merge(*meshes_out) if len(meshes_out) > 1 else meshes_out[0]
    if normalize:
        center = (P.min(0) + P.max(0)) * 0.5
        scale = float(max((P.max(0) - P.min(0)).max(), 1e-6))
        P = ((P - center) / scale).astype('f4')
    return P, N, T


def load_gltf_animations(path):
    """Extract basic TRS keyframe animation channels from a glTF 2.0 / GLB file."""
    gltf, bin_blob = _read_gltf_bundle(path)
    clips = []
    for anim in gltf.get('animations') or []:
        samplers = anim.get('samplers') or []
        channels = []
        max_t = 0.0
        for ch in anim.get('channels') or []:
            tgt = ch.get('target') or {}
            smp = samplers[int(ch['sampler'])]
            times = _gltf_accessor_array(gltf, bin_blob, smp['input']).astype('f4').reshape(-1)
            vals = _gltf_accessor_array(gltf, bin_blob, smp['output']).astype('f4')
            if len(times):
                max_t = max(max_t, float(times[-1]))
            channels.append({
                'path': tgt.get('path'),
                'node': tgt.get('node'),
                'times': times.tolist(),
                'values': vals.tolist(),
            })
        clips.append({'name': anim.get('name', 'clip'), 'duration': max_t, 'channels': channels})
    return clips
