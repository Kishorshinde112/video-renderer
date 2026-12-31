"""Articulated stylized 3D human actors and optional 3D bicycles for engine3d."""
import math
import numpy as np
import geom
from gl import euler, rot, trans


def _clamp(x, a, b):
    return a if x < a else (b if x > b else x)


def _ease(u):
    u = _clamp(u, 0.0, 1.0)
    return u * u * (3.0 - 2.0 * u)


def _ang_diff(a, b):
    return (b - a + 180.0) % 360.0 - 180.0


def _rx(deg):
    return rot((1.0, 0.0, 0.0), math.radians(deg))


def _ry(deg):
    return rot((0.0, 1.0, 0.0), math.radians(deg))


def _rz(deg):
    return rot((0.0, 0.0, 1.0), math.radians(deg))


def _solve_leg_ik(hip_zy, foot_zy, l1=0.22, l2=0.26):
    """2-link planar IK in (z, y) plane; returns (hip_rx_deg, knee_rx_deg)."""
    dz = foot_zy[0] - hip_zy[0]
    dy = foot_zy[1] - hip_zy[1]
    dist = _clamp(math.hypot(dz, dy), 0.08, l1 + l2 - 0.008)
    alpha = math.degrees(math.atan2(dz, -dy))
    c_hip = _clamp((l1 * l1 + dist * dist - l2 * l2) / (2.0 * l1 * dist), -1.0, 1.0)
    c_knee = _clamp((l1 * l1 + l2 * l2 - dist * dist) / (2.0 * l1 * l2), -1.0, 1.0)
    hip_off = math.degrees(math.acos(c_hip))
    knee_int = math.degrees(math.acos(c_knee))
    return -(alpha + hip_off), (180.0 - knee_int)


class ActorSystem:
    def __init__(self, renderer):
        self.r = renderer
        s = lambda m: renderer.mesh(m)
        limb_u = geom.transform(geom.capsule(0.048, 0.18, seg=20, rings=5), trans((0.0, -0.09, 0.0)) @ euler((90.0, 0.0, 0.0)))
        limb_l = geom.transform(geom.capsule(0.042, 0.18, seg=20, rings=5), trans((0.0, -0.09, 0.0)) @ euler((90.0, 0.0, 0.0)))
        leg_u = geom.transform(geom.capsule(0.062, 0.22, seg=20, rings=5), trans((0.0, -0.11, 0.0)) @ euler((90.0, 0.0, 0.0)))
        leg_l = geom.transform(geom.capsule(0.052, 0.22, seg=20, rings=5), trans((0.0, -0.11, 0.0)) @ euler((90.0, 0.0, 0.0)))
        hair_m = geom.transform(geom.dome(0.175, seg=24), euler((-90.0, 0.0, 0.0)))
        wheel_rim = geom.transform(geom.torus(0.27, 0.036, seg=48, rseg=14), euler((0.0, 90.0, 0.0)))
        wheel_hub = geom.transform(geom.cylinder(0.045, 0.09, seg=20), euler((0.0, 90.0, 0.0)))
        spoke_a = geom.box(0.016, 0.50, 0.018)
        spoke_b = geom.transform(geom.box(0.016, 0.50, 0.018), _rx(60.0))
        spoke_c = geom.transform(geom.box(0.016, 0.50, 0.018), _rx(120.0))
        wheel_spokes = geom.merge(wheel_hub, spoke_a, spoke_b, spoke_c)
        # Bicycle frame centered near origin, wheels at y=0.306, z=+-0.44
        seat_tube = geom.transform(geom.cylinder(0.022, 0.47, seg=16), trans((0.0, 0.50, -0.13)) @ _rx(68.0))
        top_tube = geom.transform(geom.cylinder(0.020, 0.50, seg=16), trans((0.0, 0.66, 0.06)) @ _rx(-5.0))
        down_tube = geom.transform(geom.cylinder(0.022, 0.56, seg=16), trans((0.0, 0.50, 0.135)) @ _rx(-52.0))
        chain_stay_l = geom.transform(geom.cylinder(0.016, 0.42, seg=12), trans((0.045, 0.30, -0.24)))
        chain_stay_r = geom.transform(geom.cylinder(0.016, 0.42, seg=12), trans((-0.045, 0.30, -0.24)))
        fork = geom.transform(geom.cylinder(0.022, 0.54, seg=16), trans((0.0, 0.56, 0.36)) @ _rx(72.0))
        hbar_stem = geom.transform(geom.cylinder(0.020, 0.14, seg=14), trans((0.0, 0.82, 0.28)) @ _rx(90.0))
        hbar = geom.transform(geom.cylinder(0.020, 0.44, seg=16), trans((0.0, 0.86, 0.28)) @ euler((0.0, 90.0, 0.0)))
        bike_frame = geom.merge(seat_tube, top_tube, down_tube, chain_stay_l, chain_stay_r, fork, hbar_stem, hbar)
        crank_disc = geom.transform(geom.cylinder(0.085, 0.025, seg=24), euler((0.0, 90.0, 0.0)))
        crank_arm = geom.transform(geom.box(0.02, 0.14, 0.024), trans((0.0, 0.065, 0.0)))
        pedal = geom.box(0.08, 0.025, 0.06)
        self.m = {
            'hips': s(geom.rounded_box(0.30, 0.16, 0.20, seg=4)),
            'torso': s(geom.rounded_box(0.34, 0.42, 0.22, seg=4)),
            'head': s(geom.sphere(0.165, seg=28)),
            'hair': s(hair_m),
            'eye': s(geom.sphere(0.021, seg=12)),
            'arm_u': s(limb_u),
            'arm_l': s(limb_l),
            'leg_u': s(leg_u),
            'leg_l': s(leg_l),
            'shoe': s(geom.rounded_box(0.11, 0.08, 0.20, seg=3)),
            'pack': s(geom.rounded_box(0.26, 0.34, 0.14, seg=4)),
            'wheel_tire': s(wheel_rim),
            'wheel_spokes': s(wheel_spokes),
            'bike_frame': s(bike_frame),
            'saddle': s(geom.rounded_box(0.16, 0.06, 0.24, seg=3)),
            'crank': s(geom.merge(crank_disc, geom.transform(crank_arm, trans((0.06, 0.0, 0.0))), geom.transform(crank_arm, trans((-0.06, 0.0, 0.0)) @ _rx(180.0)))),
            'pedal': s(pedal),
        }

    def _eval_track(self, actor, t):
        pos0 = np.asarray(actor.get('position', (0.0, 0.0, 0.0)), float)
        yaw0 = actor.get('yaw')
        ks = sorted(actor.get('keys') or [], key=lambda k: k['t'])
        if not ks:
            return pos0, float(0.0 if yaw0 is None else yaw0), actor.get('action', 'idle')
        if t <= ks[0]['t']:
            p = np.asarray(ks[0].get('position', pos0), float)
            y = ks[0].get('yaw', yaw0)
            if y is None and len(ks) > 1 and 'position' in ks[1]:
                d = np.asarray(ks[1]['position'], float) - p
                y = math.degrees(math.atan2(d[0], d[2])) if math.hypot(d[0], d[2]) > 1e-3 else 0.0
            return p, float(0.0 if y is None else y), ks[0].get('action', actor.get('action', 'idle'))
        if t >= ks[-1]['t']:
            p = np.asarray(ks[-1].get('position', pos0), float)
            y = ks[-1].get('yaw', yaw0)
            if y is None and len(ks) > 1 and 'position' in ks[-2]:
                d = p - np.asarray(ks[-2]['position'], float)
                y = math.degrees(math.atan2(d[0], d[2])) if math.hypot(d[0], d[2]) > 1e-3 else 0.0
            return p, float(0.0 if y is None else y), ks[-1].get('action', actor.get('action', 'idle'))
        i = max(idx for idx, k in enumerate(ks) if k['t'] <= t)
        a, b = ks[i], ks[i + 1]
        u = _ease((t - a['t']) / max(b['t'] - a['t'], 1e-6))
        pa = np.asarray(a.get('position', pos0), float)
        pb = np.asarray(b.get('position', pa), float)
        p = pa * (1.0 - u) + pb * u
        ya = a.get('yaw', yaw0)
        yb = b.get('yaw', ya)
        if ya is None or yb is None:
            d = pb - pa
            auto_y = math.degrees(math.atan2(d[0], d[2])) if math.hypot(d[0], d[2]) > 1e-3 else float(0.0 if yaw0 is None else yaw0)
            ya = auto_y if ya is None else ya
            yb = auto_y if yb is None else yb
        yaw = ya + _ang_diff(ya, yb) * u
        act = a.get('action', actor.get('action', 'idle'))
        # Check optional actions list
        for ak in sorted(actor.get('actions') or [], key=lambda x: x['t']):
            if ak['t'] <= t:
                act = ak['action']
        return p, float(yaw), act

    def _pose(self, action, t):
        # Returns dict of joint angles + root offsets
        p = dict(
            root_off=(0.0, 0.0, 0.0), root_rx=0.0,
            hip_y=0.56, torso_rx=0.0, torso_ry=0.0, head_rx=0.0, head_ry=0.0,
            sh_l=(0.0, 0.0, 6.0), el_l=-8.0,
            sh_r=(0.0, 0.0, -6.0), el_r=-8.0,
            hip_l=(0.0, 0.0), kn_l=4.0,
            hip_r=(0.0, 0.0), kn_r=4.0,
            crank_deg=0.0,
        )
        if action == 'idle':
            p['hip_y'] = 0.56 + 0.008 * math.sin(2.4 * t)
            p['sh_l'] = (4.0 * math.sin(1.6 * t), 0.0, 6.0)
            p['sh_r'] = (-4.0 * math.sin(1.6 * t), 0.0, -6.0)
        elif action == 'walk':
            w = 2.0 * math.pi * 1.75 * t
            s = math.sin(w)
            p['hip_y'] = 0.56 + 0.032 * abs(s)
            p['torso_rx'] = 6.0
            p['torso_ry'] = 6.0 * s
            p['hip_l'] = (-32.0 * s, 0.0)
            p['hip_r'] = (32.0 * s, 0.0)
            p['kn_l'] = max(4.0, 38.0 * max(0.0, s))
            p['kn_r'] = max(4.0, 38.0 * max(0.0, -s))
            p['sh_l'] = (28.0 * s, 0.0, 8.0)
            p['sh_r'] = (-28.0 * s, 0.0, -8.0)
            p['el_l'] = -22.0 - 12.0 * max(0.0, -s)
            p['el_r'] = -22.0 - 12.0 * max(0.0, s)
        elif action == 'run':
            w = 2.0 * math.pi * 3.1 * t
            s = math.sin(w)
            p['hip_y'] = 0.55 + 0.075 * abs(s)
            p['torso_rx'] = 17.0
            p['torso_ry'] = 10.0 * s
            p['hip_l'] = (-52.0 * s, 0.0)
            p['hip_r'] = (52.0 * s, 0.0)
            p['kn_l'] = 14.0 + 62.0 * max(0.0, s)
            p['kn_r'] = 14.0 + 62.0 * max(0.0, -s)
            p['sh_l'] = (48.0 * s, 0.0, 10.0)
            p['sh_r'] = (-48.0 * s, 0.0, -10.0)
            p['el_l'] = -78.0
            p['el_r'] = -78.0
        elif action == 'cycle':
            crank_deg = (t * 2.1 * 360.0) % 360.0
            p['crank_deg'] = crank_deg
            rad = math.radians(crank_deg)
            rc = 0.13
            hip_zy = (-0.22, 0.78)
            p['root_off'] = (0.0, 0.0, -0.22)
            p['hip_y'] = 0.78
            p['torso_rx'] = 24.0
            p['sh_l'] = (-54.0, 0.0, 8.0)
            p['sh_r'] = (-54.0, 0.0, -8.0)
            p['el_l'] = -24.0
            p['el_r'] = -24.0
            f_l = (-0.04 + rc * math.sin(rad), 0.28 + rc * math.cos(rad))
            f_r = (-0.04 + rc * math.sin(rad + math.pi), 0.28 + rc * math.cos(rad + math.pi))
            hl, kl = _solve_leg_ik(hip_zy, f_l)
            hr, kr = _solve_leg_ik(hip_zy, f_r)
            p['hip_l'] = (hl, 0.0)
            p['kn_l'] = kl
            p['hip_r'] = (hr, 0.0)
            p['kn_r'] = kr
        elif action == 'sit':
            p['hip_y'] = 0.44
            p['torso_rx'] = 6.0
            p['hip_l'] = (-84.0, 0.0)
            p['hip_r'] = (-84.0, 0.0)
            p['kn_l'] = 84.0
            p['kn_r'] = 84.0
            p['sh_l'] = (-38.0, 0.0, 10.0)
            p['el_l'] = -46.0
            p['sh_r'] = (-42.0 + 6.0 * math.sin(4.2 * t), 8.0 * math.cos(2.8 * t), -10.0)
            p['el_r'] = -52.0
            p['head_rx'] = 8.0 + 3.0 * math.sin(1.4 * t)
        elif action == 'eat':
            p['hip_y'] = 0.44
            p['torso_rx'] = 8.0
            p['hip_l'] = (-84.0, 0.0)
            p['hip_r'] = (-84.0, 0.0)
            p['kn_l'] = 84.0
            p['kn_r'] = 84.0
            p['sh_l'] = (-30.0, 0.0, 8.0)
            p['el_l'] = -40.0
            lift = 0.5 + 0.5 * math.sin(2.0 * math.pi * 0.75 * t)
            p['sh_r'] = (-38.0 - 26.0 * lift, 0.0, -8.0)
            p['el_r'] = -45.0 - 52.0 * lift
            p['head_rx'] = 10.0 * (1.0 - lift)
        elif action == 'teach':
            p['hip_y'] = 0.56
            p['torso_ry'] = 12.0 * math.sin(1.3 * t)
            p['sh_l'] = (-15.0 + 8.0 * math.sin(1.5 * t), 0.0, 10.0)
            p['el_l'] = -28.0
            p['sh_r'] = (-68.0 + 22.0 * math.sin(2.4 * t), -15.0 * math.cos(1.6 * t), -14.0)
            p['el_r'] = -36.0 + 18.0 * math.sin(2.4 * t)
            p['head_ry'] = 10.0 * math.sin(1.1 * t)
        elif action == 'bath':
            p['hip_y'] = 0.56 + 0.015 * math.sin(4.0 * t)
            s = math.sin(2.0 * math.pi * 1.4 * t)
            p['sh_l'] = (-82.0 + 18.0 * s, 0.0, 22.0)
            p['el_l'] = -72.0
            p['sh_r'] = (-82.0 - 18.0 * s, 0.0, -22.0)
            p['el_r'] = -72.0
            p['head_rx'] = -12.0 + 5.0 * math.sin(2.2 * t)
        elif action == 'sleep':
            p['root_rx'] = -90.0
            p['root_off'] = (0.0, 0.16, 0.0)
            p['hip_y'] = 0.56 + 0.008 * math.sin(1.5 * t)
            p['sh_l'] = (0.0, 0.0, 14.0)
            p['sh_r'] = (0.0, 0.0, -14.0)
        elif action == 'wake':
            # Lie asleep until 1.8s, sit up 1.8->3.8s, stretch arms 3.4->5.0s
            u = _ease((t - 1.8) / 2.0)
            stretch = math.sin(_clamp((t - 3.3) / 2.4, 0.0, 1.0) * math.pi)
            p['root_rx'] = -90.0 * (1.0 - u)
            p['root_off'] = (0.0, 0.16 * (1.0 - u), 0.0)
            p['hip_y'] = 0.56
            p['hip_l'] = (-75.0 * u, 0.0)
            p['hip_r'] = (-75.0 * u, 0.0)
            p['kn_l'] = 75.0 * u
            p['kn_r'] = 75.0 * u
            p['sh_l'] = (-135.0 * stretch, 0.0, 14.0 + 18.0 * stretch)
            p['sh_r'] = (-135.0 * stretch, 0.0, -14.0 - 18.0 * stretch)
            p['el_l'] = -20.0 * stretch
            p['el_r'] = -20.0 * stretch
        return p

    def build_draw(self, actor, t):
        pos, yaw, action = self._eval_track(actor, t)
        sc = float(actor.get('scale', 1.0))
        S = np.eye(4)
        S[0, 0] = S[1, 1] = S[2, 2] = sc
        base_M = trans(pos) @ _ry(yaw) @ S

        ps = self._pose(action, t)
        shirt = tuple(actor.get('shirt', (0.16, 0.44, 0.88)))
        pants = tuple(actor.get('pants', (0.12, 0.16, 0.24)))
        skin = tuple(actor.get('skin', (0.82, 0.58, 0.42)))
        hair = tuple(actor.get('hair', (0.06, 0.05, 0.05)))
        shoes = tuple(actor.get('shoes', (0.10, 0.10, 0.12)))
        pack_col = tuple(actor.get('backpack_color', (0.82, 0.22, 0.18)))

        def item(mesh_key, M, color, mat='plastic_white', roughness=0.65, metallic=0.0):
            return dict(mesh=self.m[mesh_key], M=M, mat=mat,
                        mat_over={'baseColor': color, 'roughness': roughness, 'metallic': metallic},
                        clip=None, opacity=1.0, highlight=0.0, cut_color=(0.78, 0.25, 0.12), albedo=None)

        draw = []
        # Optional attached 3D bicycle (placed in base_M local space so wheels sit at y=0)
        if actor.get('bike'):
            bike_col = tuple((actor['bike'] or {}).get('color', (0.84, 0.18, 0.16)))
            wheel_deg = ps['crank_deg'] * 1.4
            draw.append(item('bike_frame', base_M, bike_col, mat='painted_red', roughness=0.35, metallic=0.2))
            draw.append(item('saddle', base_M @ trans((0.0, 0.72, -0.22)), (0.08, 0.08, 0.09), mat='rubber', roughness=0.8))
            for wz in (0.44, -0.44):
                wM = base_M @ trans((0.0, 0.306, wz)) @ _rx(wheel_deg)
                draw.append(item('wheel_tire', wM, (0.04, 0.04, 0.045), mat='rubber', roughness=0.85))
                draw.append(item('wheel_spokes', wM, (0.82, 0.84, 0.88), mat='chrome', roughness=0.18, metallic=1.0))
            cM = base_M @ trans((0.0, 0.28, -0.04)) @ _rx(ps['crank_deg'])
            draw.append(item('crank', cM, (0.72, 0.74, 0.78), mat='steel', roughness=0.25, metallic=1.0))
            rad = math.radians(ps['crank_deg'])
            for side, ph in ((0.09, 0.0), (-0.09, math.pi)):
                pM = base_M @ trans((side, 0.28 + 0.13 * math.cos(rad + ph), -0.04 + 0.13 * math.sin(rad + ph)))
                draw.append(item('pedal', pM, (0.08, 0.08, 0.09), mat='plastic_black', roughness=0.5))

        # Character root transform
        char_M = base_M @ trans(ps['root_off']) @ _rx(ps['root_rx'])
        hips_M = char_M @ trans((0.0, ps['hip_y'], 0.0))
        draw.append(item('hips', hips_M, pants, roughness=0.75))

        torso_M = hips_M @ trans((0.0, 0.08, 0.0)) @ _ry(ps['torso_ry']) @ _rx(ps['torso_rx']) @ trans((0.0, 0.20, 0.0))
        draw.append(item('torso', torso_M, shirt, roughness=0.68))

        if actor.get('backpack'):
            draw.append(item('pack', torso_M @ trans((0.0, 0.02, -0.17)), pack_col, roughness=0.72))

        head_M = torso_M @ trans((0.0, 0.24, 0.0)) @ _ry(ps['head_ry']) @ _rx(ps['head_rx']) @ trans((0.0, 0.13, 0.0))
        draw.append(item('head', head_M, skin, roughness=0.60))
        draw.append(item('hair', head_M @ trans((0.0, 0.03, -0.01)), hair, roughness=0.75))
        draw.append(item('eye', head_M @ trans((0.056, 0.02, 0.152)), (0.02, 0.02, 0.025), roughness=0.25))
        draw.append(item('eye', head_M @ trans((-0.056, 0.02, 0.152)), (0.02, 0.02, 0.025), roughness=0.25))

        # Arms
        for sx, sh_key, el_key in ((0.22, 'sh_l', 'el_l'), (-0.22, 'sh_r', 'el_r')):
            srx, sry, srz = ps[sh_key]
            ua_M = torso_M @ trans((sx, 0.16, 0.0)) @ _ry(sry) @ _rx(srx) @ _rz(srz)
            draw.append(item('arm_u', ua_M, shirt, roughness=0.68))
            la_M = ua_M @ trans((0.0, -0.18, 0.0)) @ _rx(ps[el_key])
            draw.append(item('arm_l', la_M, skin, roughness=0.60))

        # Legs
        for lx, hip_key, kn_key in ((0.09, 'hip_l', 'kn_l'), (-0.09, 'hip_r', 'kn_r')):
            hrx, hry = ps[hip_key]
            ul_M = hips_M @ trans((lx, -0.04, 0.0)) @ _ry(hry) @ _rx(hrx)
            draw.append(item('leg_u', ul_M, pants, roughness=0.75))
            ll_M = ul_M @ trans((0.0, -0.22, 0.0)) @ _rx(ps[kn_key])
            draw.append(item('leg_l', ll_M, pants, roughness=0.75))
            draw.append(item('shoe', ll_M @ trans((0.0, -0.26, 0.045)), shoes, roughness=0.55))

        anchor_world = (head_M @ np.array([0.0, 0.24, 0.0, 1.0]))[:3]
        return draw, anchor_world
