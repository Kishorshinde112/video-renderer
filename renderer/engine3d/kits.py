"""Kits: ready-made, parametric assemblies with their own flow model, anchors and a default shot plan.
A kit only produces ordinary scene objects, flows and anchors, so a spec can still add, move or restyle anything."""
import numpy as np
from geom import (TAU, merge, transform, annulus, cylinder, cylinder_side, tube, box, rounded_box, finned_cylinder, bolt_ring,
                  impeller, grid, frames, sweep)
from gl import rot, trans


def _volute(R2, a0, a1, phi0, zc, slot, wall, out_len):
    """Volute casing as a closed solid: C-shaped section open towards the impeller in the spiral, full circle in the discharge."""
    n = 150
    phi = np.linspace(phi0, TAU, n)
    s = (phi - phi0) / (TAU - phi0)
    a = a0 + (a1 - a0) * s ** 0.85
    rc = R2 + 0.1 + a
    centre = np.stack([rc * np.cos(phi), rc * np.sin(phi), np.full_like(phi, zc)], -1)
    radial = np.stack([np.cos(phi), np.sin(phi), np.zeros_like(phi)], -1)
    ys = np.linspace(0, out_len, 26)[1:]
    centre = np.vstack([centre, np.stack([np.full_like(ys, rc[-1]), ys, np.full_like(ys, zc)], -1)])
    radial = np.vstack([radial, np.tile([1.0, 0, 0], (len(ys), 1))])
    a = np.concatenate([a, np.full(len(ys), a1)])
    k = np.concatenate([np.ones(n), np.linspace(1, 0, 6), np.zeros(len(ys) - 6)])  # slot fades closed into the discharge
    v0 = np.arcsin(np.clip(slot / (a + wall), 0, 0.999)) * k
    m = 72
    t = np.linspace(0, 1, m)[None]
    v = v0[:, None] + (TAU - 2 * v0[:, None]) * t          # v = pi points inwards; the slot is around v = 0 + pi
    v = v + np.pi                                          # shift so the gap sits at the inner side
    z = np.array([0, 0, 1.0])
    def surf(r, flip):
        P = centre[:, None] + r[:, None, None] * (np.cos(v)[..., None] * radial[:, None] + np.sin(v)[..., None] * z)
        return grid(P, flip=flip)
    outer = surf(a + wall, False)
    inner = surf(a, True)
    lips = []
    for j in (0, -1):
        rr = np.stack([a, a + wall], 1)
        vv = v[:, j][:, None]
        P = centre[:, None] + rr[..., None] * (np.cos(vv)[..., None] * radial[:, None] + np.sin(vv)[..., None] * z)
        lips.append(grid(P, flip=(j != 0)))
    # discharge end ring and tongue start cap
    ends = []
    for i, fl in ((-1, False), (0, True)):
        vv = np.linspace(0, TAU, 64)[None]
        rr = np.array([a[i] * (1.0 if i == -1 else 0.0), a[i] + wall])[:, None]
        tdir = np.array([0, 1.0, 0]) if i == -1 else np.array([-np.sin(phi0), np.cos(phi0), 0])
        P = centre[i] + rr[..., None] * (np.cos(vv)[..., None] * radial[i] + np.sin(vv)[..., None] * z)
        ends.append(grid(P, flip=not fl))
    return merge(outer, inner, *lips, *ends), dict(phi=phi, rc=rc, a=a[:n], out_x=rc[-1], zc=zc, out_len=out_len)


def centrifugal_pump(opts):
    R2 = 1.0
    vanes = int(opts.get('vanes', 6))
    rpm = float(opts.get('rpm', 42))                     # visual speed; real pumps spin ~1450-2900 rpm (would strobe at 25 fps)
    casing_mat = opts.get('casing', 'painted_blue')
    motor_mat = opts.get('motor', casing_mat)
    imp_mat = opts.get('impeller', 'bronze')
    zc, slot, wall = 0.06, 0.12, 0.05
    a0, a1, phi0 = 0.14, 0.36, 0.62
    vol, V = _volute(R2, a0, a1, phi0, zc, slot, wall, out_len=1.55)
    objs = []

    def add(id_, mesh, mat, clip=True, M=None, spin=None, **kw):
        objs.append(dict(id=id_, mesh=mesh, material=mat, clip=clip, M=np.eye(4) if M is None else M, spin=spin, **kw))

    imp = impeller(R2=R2, r_eye=0.32, r_hub=0.15, vanes=vanes, height=0.16, plate=0.04, wrap=1.25)
    add('impeller', imp, imp_mat, clip=False, spin=dict(axis=(0, 0, 1), rpm=rpm))
    add('volute', vol, casing_mat)
    rin = R2 + 0.1
    front = merge(tube(rin + 0.12, 0.33, 0.05, 192), )
    add('front_cover', transform(front, trans((0, 0, 0.205))), casing_mat)
    back = tube(rin + 0.12, 0.09, 0.05, 192)
    add('back_cover', transform(back, trans((0, 0, -0.085))), casing_mat)
    # suction nozzle + flange (along +z)
    add('suction', transform(tube(0.37, 0.31, 1.25, 96, center=False), trans((0, 0, 0.23))), casing_mat)
    add('suction_flange', merge(transform(tube(0.56, 0.31, 0.07, 128, center=False), trans((0, 0, 1.48))),
                                bolt_ring(8, 0.47, 1.55, 0.03, 0.045)), casing_mat)
    # discharge flange (axis +y at the end of the straight nozzle)
    x_end, top = V['out_x'], V['out_len']
    fl = merge(tube(a1 + 0.2, a1, 0.07, 128, center=False), bolt_ring(8, a1 + 0.12, 0.07, 0.03, 0.045))
    add('discharge_flange', transform(fl, trans((x_end, top, zc)) @ rot((1, 0, 0), -np.pi / 2)), casing_mat)
    # bearing frame, shaft, coupling, motor
    add('bearing_frame', merge(transform(cylinder(0.3, 0.95, 96), trans((0, 0, -0.62))), transform(cylinder(0.36, 0.08, 96), trans((0, 0, -0.15)))),
        casing_mat, clip=False)
    add('shaft', transform(cylinder(0.07, 2.4, 48), trans((0, 0, -0.95))), 'steel', clip=False, spin=dict(axis=(0, 0, 1), rpm=rpm))
    coup = merge(transform(cylinder(0.24, 0.12, 96), trans((0, 0, -1.2))), transform(cylinder(0.24, 0.12, 96), trans((0, 0, -1.38))),
                 transform(cylinder(0.18, 0.08, 64), trans((0, 0, -1.29))))
    add('coupling', coup, 'steel', clip=False, spin=dict(axis=(0, 0, 1), rpm=rpm))
    add('motor', merge(transform(finned_cylinder(0.6, 1.7, 28, 0.06), trans((0, 0, -2.35))),
                       transform(cylinder(0.56, 0.12, 96), trans((0, 0, -1.47))),
                       transform(cylinder(0.5, 0.35, 96), trans((0, 0, -3.35)))), motor_mat, clip=False)
    add('fan_cover', transform(cylinder(0.53, 0.04, 96), trans((0, 0, -3.54))), 'painted_gray', clip=False)
    add('terminal_box', transform(rounded_box(0.42, 0.24, 0.5), trans((0, 0.74, -2.2))), motor_mat, clip=False)
    # base and feet
    base_y = -1.62
    add('baseplate', transform(box(1.9, 0.16, 5.3), trans((0.15, base_y, -1.3))), 'painted_gray', clip=False)
    add('casing_foot', transform(box(0.9, 0.16, 0.45), trans((0, base_y + 0.13, zc))), casing_mat, clip=False)
    add('frame_foot', transform(box(0.5, 1.25, 0.35), trans((0, base_y + 0.68, -0.75))), casing_mat, clip=False)
    add('motor_feet', merge(transform(box(1.1, 0.95, 0.25), trans((0, base_y + 0.55, -1.8))), transform(box(1.1, 0.95, 0.25), trans((0, base_y + 0.55, -2.9)))),
        motor_mat, clip=False)
    ground_y = base_y - 0.08

    # ---- flow model: suction -> eye -> vane channels (rotating) -> volute spiral -> discharge
    omega = rpm / 60 * TAU
    r1 = 0.32 * 0.85
    wrap = 1.25
    phi, rc, av = V['phi'], V['rc'], V['a']

    def flow(rng, n):
        P = dict(r0=np.sqrt(rng.random(n)) * 0.26, th0=rng.random(n) * TAU, ch=rng.integers(0, vanes, n) + 0.5 + (rng.random(n) - 0.5) * 0.55,
                 zi=0.02 + rng.random(n) * 0.11, rho=np.sqrt(rng.random(n)) * 0.8, sv=rng.random(n) * TAU,
                 vspeed=0.8 + rng.random(n) * 0.4, life=0)
        return P

    T_in, T_turn, T_imp, w_vol, T_out = 1.5, 0.35, 0.85, 2.2, 1.1

    def positions(P, age, t_abs):
        """age: (n,) seconds since spawn; t_abs: (n,) absolute time (impeller angle). Returns pos (n,3), pressure 0..1, speed 0..1, alive."""
        n = len(age)
        pos = np.zeros((n, 3)); pr = np.zeros(n); sp = np.zeros(n); alive = age >= 0
        # 1 inlet
        a = np.clip(age / T_in, 0, 1)
        m1 = age < T_in
        z = 1.75 - (1.75 - 0.3) * a
        pos[m1] = np.stack([P['r0'] * np.cos(P['th0'] + a * 0.6), P['r0'] * np.sin(P['th0'] + a * 0.6), z], -1)[m1]
        pr[m1] = 0.05 + 0.05 * a[m1]; sp[m1] = 0.35
        # 2 turn into the eye
        a2 = np.clip((age - T_in) / T_turn, 0, 1)
        m2 = (age >= T_in) & (age < T_in + T_turn)
        th_c = P['ch'] * TAU / vanes
        ang_turn = th_c + omega * t_abs
        rr = P['r0'] + (r1 - P['r0']) * a2
        ang = (P['th0'] + 0.6) * (1 - a2) + ang_turn * a2
        zz = 0.3 + (P['zi'] - 0.3) * a2
        pos[m2] = np.stack([rr * np.cos(ang), rr * np.sin(ang), zz], -1)[m2]
        pr[m2] = 0.1; sp[m2] = 0.45
        # 3 vane channel (co-rotating)
        a3 = np.clip((age - T_in - T_turn) / T_imp, 0, 1)
        m3 = (age >= T_in + T_turn) & (age < T_in + T_turn + T_imp)
        r = r1 + (R2 - r1) * a3 ** 0.8
        ang3 = th_c - wrap * np.log(r / r1) + omega * t_abs
        hz = 0.16 * (1 - 0.45 * (r - r1) / (R2 - r1))
        pos[m3] = np.stack([r * np.cos(ang3), r * np.sin(ang3), np.minimum(P['zi'], hz - 0.02)], -1)[m3]
        pr[m3] = 0.12 + 0.33 * a3[m3]; sp[m3] = 0.45 + 0.55 * a3[m3]
        # exit angle (absolute) of each particle = angle at the end of the vane at the moment it left
        t_exit = t_abs - (age - (T_in + T_turn + T_imp))
        ang_exit = (th_c - wrap * np.log(R2 / r1) + omega * t_exit) % TAU
        ang_exit = np.where(ang_exit < phi[0], phi[0] + (ang_exit / phi[0]) * 0.05, ang_exit)
        # 4 volute: travel to 2pi with decaying angular speed
        tv = age - (T_in + T_turn + T_imp)
        dphi = (TAU - ang_exit)
        T_vol = dphi / w_vol + 0.15
        m4 = (tv >= 0) & (tv < T_vol)
        f = np.clip(tv / np.maximum(T_vol, 1e-3), 0, 1)
        ph = ang_exit + dphi * (1 - (1 - f) ** 1.5)
        idx = np.clip(np.searchsorted(phi, ph) - 1, 0, len(phi) - 1)
        rcv, avv = rc[idx], av[idx]
        swirl = P['sv'] + f * 5.0
        off_r = P['rho'] * avv * np.cos(swirl); off_z = P['rho'] * avv * np.sin(swirl)
        entry = np.clip(f * 6, 0, 1)                           # first part: move from impeller tip into the scroll
        rr4 = R2 + (rcv + off_r - R2) * entry
        pos[m4] = np.stack([rr4 * np.cos(ph), rr4 * np.sin(ph), zc + off_z * entry], -1)[m4]
        pr[m4] = (0.45 + 0.35 * (ph - phi[0]) / (TAU - phi[0]))[m4]; sp[m4] = (1.0 - 0.45 * f)[m4]
        # 5 discharge
        to = tv - T_vol
        m5 = (to >= 0) & (to < T_out)
        g = np.clip(to / T_out, 0, 1)
        off_x = P['rho'] * a1 * np.cos(P['sv']); off_zz = P['rho'] * a1 * np.sin(P['sv'])
        pos[m5] = np.stack([V['out_x'] + off_x, g * (V['out_len'] + 0.12), zc + off_zz], -1)[m5]
        pr[m5] = 0.82 + 0.18 * g[m5]; sp[m5] = 0.5
        alive &= ~((to >= T_out))
        fade = np.where(m5, 1 - np.clip((g - 0.8) / 0.2, 0, 1), 1.0) * np.clip(age / 0.3, 0, 1)
        return pos, pr, sp, alive, fade

    def _vpt(ph):   # a point on the near (+x, front) side of the scroll, so the label is not hidden behind the casing
        k = int(np.clip(np.searchsorted(phi, ph), 0, len(phi) - 1)); r_ = rc[k] + av[k] * 0.72 + wall
        return (r_ * np.cos(phi[k]), r_ * np.sin(phi[k]), zc + av[k] * 0.72)

    anchors = {
        'suction': dict(object=None, point=(0, 0.38, 1.05)),
        'eye': dict(object=None, point=(0.0, 0.27, 0.2)),
        'impeller': dict(object=None, point=(0.48, 0.5, 0.15)),
        'vane_tip': dict(object='impeller', point=(R2 * np.cos(-0.2), R2 * np.sin(-0.2), 0.08)),
        'volute': dict(object=None, point=tuple(float(v) for v in _vpt(5.35))),
        'discharge': dict(object=None, point=(V['out_x'] + a1 + wall, 1.0, zc)),
        'shaft': dict(object=None, point=(0, 0.08, -1.05)),
        'bearing_frame': dict(object=None, point=(0, 0.3, -0.62)),
        'coupling': dict(object=None, point=(0, 0.24, -1.29)),
        'motor': dict(object=None, point=(0, 0.66, -2.6)),
    }
    shots = [  # normalised time, camera position, target, fov — the default "working principle" film
        (0.00, (6.2, 2.6, 4.3), (0.2, -0.3, -1.0), 30), (0.15, (4.8, 2.2, 4.1), (0.15, -0.2, -0.6), 31),
        (0.30, (3.1, 1.5, 3.9), (0.3, 0.0, 0.1), 34), (0.45, (1.7, 1.0, 3.9), (0.25, 0.0, 0.55), 36),
        (0.60, (1.45, 0.65, 2.6), (0.35, 0.0, 0.05), 38), (0.74, (2.9, -0.25, 2.3), (0.8, -0.25, 0.0), 38),
        (0.87, (3.4, 2.6, 2.7), (1.2, 1.0, 0.0), 36), (1.00, (6.0, 3.0, 4.6), (0.1, -0.2, -0.9), 30)]
    events = dict(cut=(0.22, 0.34), flow=0.33)
    cut = dict(A=(0, 0, 1, 0.165), A_far=3.2, B=(1, 0, 0, -0.04), objects=[o['id'] for o in objs if o['clip']])
    return dict(objects=objs, flow=dict(spawn=flow, positions=positions, life=T_in + T_turn + T_imp + TAU / w_vol + T_out + 0.3, rate=420),
                anchors=anchors, shots=shots, events=events, cut=cut, ground_y=ground_y, bounds_center=(0, 0, -0.9), bounds_extent=4.2)


KITS = {'centrifugal_pump': centrifugal_pump}
