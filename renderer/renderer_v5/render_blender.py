#!/usr/bin/env python3
"""Blender 5.3.1 Cycles CPU 3D renderer for Video Studio V5 (`3d_blender` scenes).

Invoked as:
  /data/spikes/blender/blender --background --python render_blender.py -- <bundle.json>

Supports:
- Real 3D geometry primitives (`box`, `cylinder`, `tube`, `sphere`, `torus`, `cone`, `gear`, `impeller`)
- Procedural `kit: "centrifugal_pump"` mechanical assembly (volute casing, rotating multi-vane impeller,
  drive shaft, inlet/outlet flanges, mounting base)
- Safe `.glb` / `.gltf` / `.obj` mesh import from `library_dir`
- Principled BSDF PBR materials (`base_color`, `metallic`, `roughness`, `transparent`)
- Studio lighting presets (`studio_dark`, `studio_light`, `dawn`, `morning`, `noon`, `sunset`, `night`)
- Real Cycles shadows, hierarchical parenting, `spin`/`joint.rpm`, `exploded_offset`, animated `cutaway`
- Animated camera (`perspective` / `orthographic`, `fov`, `camera.keyframes`, DOF)
- H.264 3D plate encoding via `/data/video-studio/bin/ffmpeg`, frame SHA-256 hashes, preview JPG
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import bpy
from mathutils import Euler, Vector

FFMPEG = "/data/video-studio/bin/ffmpeg"
FFPROBE = "/data/video-studio/bin/ffprobe"

MATERIAL_COLORS = {
    "steel": ((0.72, 0.75, 0.79), 0.90, 0.28),
    "brass": ((0.85, 0.64, 0.24), 0.92, 0.25),
    "copper": ((0.88, 0.45, 0.28), 0.92, 0.26),
    "dark_metal": ((0.18, 0.22, 0.28), 0.85, 0.36),
    "paint_blue": ((0.12, 0.38, 0.62), 0.15, 0.35),
    "paint_teal": ((0.14, 0.72, 0.65), 0.20, 0.30),
    "paint_red": ((0.72, 0.16, 0.16), 0.10, 0.38),
    "glass": ((0.78, 0.92, 0.98), 0.0, 0.08),
    "rubber": ((0.09, 0.10, 0.12), 0.0, 0.82),
    "ceramic": ((0.90, 0.90, 0.88), 0.0, 0.20),
}

LIGHT_PRESETS = {
    "studio_dark": ((0.03, 0.05, 0.09), 0.45, (1.0, 0.96, 0.90), 220.0, (0.35, 0.85, 0.95), 110.0),
    "studio_light": ((0.78, 0.82, 0.88), 0.85, (1.0, 0.98, 0.95), 260.0, (0.85, 0.92, 1.0), 120.0),
    "dawn": ((0.22, 0.16, 0.24), 0.55, (1.0, 0.68, 0.42), 240.0, (0.55, 0.65, 1.0), 90.0),
    "morning": ((0.38, 0.58, 0.82), 0.75, (1.0, 0.94, 0.82), 260.0, (0.72, 0.86, 1.0), 110.0),
    "noon": ((0.44, 0.68, 0.94), 0.90, (1.0, 0.98, 0.96), 280.0, (0.85, 0.92, 1.0), 110.0),
    "sunset": ((0.28, 0.14, 0.18), 0.50, (1.0, 0.52, 0.24), 250.0, (0.45, 0.52, 0.95), 90.0),
    "night": ((0.015, 0.025, 0.055), 0.30, (0.55, 0.70, 1.0), 160.0, (0.28, 0.90, 0.82), 95.0),
}


def make_material(name: str, mat_key: str | None = None, metallic: float | None = None, roughness: float | None = None, transparent: bool = False):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    rgb, def_m, def_r = MATERIAL_COLORS.get(str(mat_key or "steel"), MATERIAL_COLORS["steel"])
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (rgb[0], rgb[1], rgb[2], 1.0)
        bsdf.inputs["Metallic"].default_value = float(def_m if metallic is None else metallic)
        bsdf.inputs["Roughness"].default_value = float(def_r if roughness is None else roughness)
        if transparent or mat_key == "glass":
            if "Alpha" in bsdf.inputs:
                bsdf.inputs["Alpha"].default_value = 0.38
            if "Transmission Weight" in bsdf.inputs:
                bsdf.inputs["Transmission Weight"].default_value = 0.55
    return mat


def _assign_mat(obj, mat):
    if obj.data.materials:
        obj.data.materials[0] = mat
    else:
        obj.data.materials.append(mat)


def _eval_track(track: dict[str, Any] | None, frame: float, default: Any) -> Any:
    if not track or not track.get("keyframes"):
        return default
    kfs = sorted(track["keyframes"], key=lambda x: x["frame"])
    if frame <= kfs[0]["frame"]:
        return kfs[0]["value"]
    if frame >= kfs[-1]["frame"]:
        return kfs[-1]["value"]
    for i in range(len(kfs) - 1):
        a, b = kfs[i], kfs[i + 1]
        if a["frame"] <= frame <= b["frame"]:
            u = (frame - a["frame"]) / max(1e-6, float(b["frame"] - a["frame"]))
            u = u * u * (3.0 - 2.0 * u)
            va, vb = a["value"], b["value"]
            if isinstance(va, (int, float)) and isinstance(vb, (int, float)):
                return float(va) + (float(vb) - float(va)) * u
            if isinstance(va, list) and isinstance(vb, list) and len(va) == len(vb):
                return [float(va[k]) + (float(vb[k]) - float(va[k])) * u for k in range(len(va))]
            return va if u < 1.0 else vb
    return kfs[-1]["value"]


def build_pump_kit(name: str, mat_override: Any = None, cutaway_enabled: bool = False) -> tuple[Any, list[Any], Any]:
    """Build a recognizable industrial centrifugal pump assembly with rotating impeller & shaft."""
    root = bpy.data.objects.new(f"{name}_root", None)
    bpy.context.collection.objects.link(root)

    casing_mat = make_material(f"{name}_casing", "paint_blue", metallic=0.35, roughness=0.32, transparent=cutaway_enabled)
    flange_mat = make_material(f"{name}_flange", "dark_metal", metallic=0.82, roughness=0.34)
    imp_mat = mat_override or make_material(f"{name}_impeller", "brass", metallic=0.92, roughness=0.22)
    shaft_mat = make_material(f"{name}_shaft", "steel", metallic=0.95, roughness=0.18)
    base_mat = make_material(f"{name}_base", "dark_metal", metallic=0.55, roughness=0.55)

    parts = []
    # Base plate
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, -1.18))
    base = bpy.context.active_object
    base.scale = (3.4, 2.0, 0.22)
    _assign_mat(base, base_mat)
    base.parent = root
    parts.append(base)

    # Volute casing ring
    bpy.ops.mesh.primitive_torus_add(major_radius=0.95, minor_radius=0.42, major_segments=48, minor_segments=20, location=(0, 0, 0), rotation=(math.pi / 2, 0, 0))
    volute = bpy.context.active_object
    _assign_mat(volute, casing_mat)
    volute.parent = root
    parts.append(volute)

    # Suction inlet flange (front -Y)
    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.42, depth=0.72, location=(0, -0.78, 0), rotation=(math.pi / 2, 0, 0))
    inlet = bpy.context.active_object
    _assign_mat(inlet, flange_mat)
    inlet.parent = root
    parts.append(inlet)

    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.62, depth=0.10, location=(0, -1.12, 0), rotation=(math.pi / 2, 0, 0))
    in_fl = bpy.context.active_object
    _assign_mat(in_fl, shaft_mat)
    in_fl.parent = root
    parts.append(in_fl)

    # Discharge outlet pipe (+Z)
    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.30, depth=1.15, location=(0.90, 0, 0.95))
    outlet = bpy.context.active_object
    _assign_mat(outlet, flange_mat)
    outlet.parent = root
    parts.append(outlet)

    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.48, depth=0.10, location=(0.90, 0, 1.50))
    out_fl = bpy.context.active_object
    _assign_mat(out_fl, shaft_mat)
    out_fl.parent = root
    parts.append(out_fl)

    # Drive shaft (+Y)
    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.16, depth=1.95, location=(0, 0.92, 0), rotation=(math.pi / 2, 0, 0))
    shaft = bpy.context.active_object
    _assign_mat(shaft, shaft_mat)
    shaft.parent = root
    parts.append(shaft)

    # Rotating impeller hub + 6 curved-style angled vanes
    imp_pivot = bpy.data.objects.new(f"{name}_impeller_pivot", None)
    bpy.context.collection.objects.link(imp_pivot)
    imp_pivot.parent = root

    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.28, depth=0.46, location=(0, 0, 0), rotation=(math.pi / 2, 0, 0))
    hub = bpy.context.active_object
    _assign_mat(hub, imp_mat)
    hub.parent = imp_pivot
    parts.append(hub)

    for v_i in range(6):
        ang = (2.0 * math.pi * v_i) / 6.0
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(math.cos(ang) * 0.48, 0, math.sin(ang) * 0.48))
        vane = bpy.context.active_object
        vane.scale = (0.58, 0.36, 0.085)
        vane.rotation_euler = (0.0, -(ang + 0.38), 0.0)
        _assign_mat(vane, imp_mat)
        vane.parent = imp_pivot
        parts.append(vane)

    # Cutaway boolean slab if enabled (reveals spinning impeller inside casing)
    cut_box = None
    if cutaway_enabled:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, -0.9, 0.0))
        cut_box = bpy.context.active_object
        cut_box.scale = (3.0, 1.55, 3.0)
        cut_box.hide_render = True
        cut_box.hide_viewport = True
        mod = volute.modifiers.new(name="CutawayBool", type="BOOLEAN")
        mod.operation = "DIFFERENCE"
        mod.object = cut_box
        mod.solver = "FLOAT"

    return root, parts, imp_pivot


def build_primitive(layer: dict[str, Any], lib_dir: str):
    spec = layer.get("object_3d") or {}
    lid = layer.get("layer_id", "obj3d")
    mat = make_material(
        f"mat_{lid}",
        spec.get("material"),
        spec.get("metallic"),
        spec.get("roughness"),
        bool(spec.get("transparent", False)),
    )
    kit = spec.get("kit")
    cut = spec.get("cutaway") or {}
    if kit == "centrifugal_pump":
        return build_pump_kit(lid, mat_override=mat, cutaway_enabled=bool(cut.get("enabled", True)))

    mesh_asset = spec.get("mesh_asset")
    if mesh_asset:
        safe = os.path.basename(str(mesh_asset))
        fpath = Path(lib_dir) / safe
        if not fpath.is_file():
            raise FileNotFoundError(f"MESH_ASSET_NOT_FOUND: {safe}")
        ext = fpath.suffix.lower()
        before = set(bpy.data.objects)
        if ext in (".glb", ".gltf"):
            bpy.ops.import_scene.gltf(filepath=str(fpath))
        elif ext == ".obj":
            bpy.ops.wm.obj_import(filepath=str(fpath))
        else:
            raise ValueError(f"UNSUPPORTED_MESH_FORMAT: {ext}")
        imported = [o for o in bpy.data.objects if o not in before]
        root = bpy.data.objects.new(f"{lid}_root", None)
        bpy.context.collection.objects.link(root)
        for o in imported:
            if o.parent is None:
                o.parent = root
            if o.type == "MESH":
                _assign_mat(o, mat)
        return root, imported, root

    shape = str(spec.get("shape") or "sphere").lower()
    p = spec.get("params") or {}
    if shape == "box":
        sz = p.get("size") or [1.2, 1.2, 1.2]
        bpy.ops.mesh.primitive_cube_add(size=1.0)
        obj = bpy.context.active_object
        obj.scale = (float(sz[0]), float(sz[1]), float(sz[2]))
    elif shape == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=float(p.get("radius", 0.7)), depth=float(p.get("height", 1.5)))
        obj = bpy.context.active_object
    elif shape == "torus":
        bpy.ops.mesh.primitive_torus_add(major_radius=float(p.get("radius", 0.85)), minor_radius=float(p.get("thickness", 0.25)), major_segments=48, minor_segments=20)
        obj = bpy.context.active_object
    elif shape == "cone":
        bpy.ops.mesh.primitive_cone_add(vertices=48, radius1=float(p.get("radius", 0.75)), depth=float(p.get("height", 1.4)))
        obj = bpy.context.active_object
    elif shape == "gear":
        bpy.ops.mesh.primitive_cylinder_add(vertices=int(p.get("teeth", 16)) * 2, radius=float(p.get("radius", 0.9)), depth=float(p.get("width", 0.25)))
        obj = bpy.context.active_object
    else:
        bpy.ops.mesh.primitive_uv_sphere_add(segments=40, ring_count=20, radius=float(p.get("radius", 0.8)))
        obj = bpy.context.active_object
    _assign_mat(obj, mat)
    return obj, [obj], obj


def point_camera_at(cam_obj, target_vec: Vector):
    direction = target_vec - cam_obj.location
    if direction.length < 1e-6:
        return
    rot_quat = direction.to_track_quat("-Z", "Y")
    cam_obj.rotation_euler = rot_quat.to_euler()


def main() -> int:
    argv = sys.argv
    if "--" not in argv:
        print("usage: blender --background --python render_blender.py -- <bundle.json>", file=sys.stderr)
        return 2
    bundle_path = Path(argv[argv.index("--") + 1])
    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    scene_spec = bundle["scene"]
    W = int(bundle.get("width", 640))
    H = int(bundle.get("height", 360))
    fps = int(bundle.get("fps", 24))
    dur_frames = int(bundle.get("duration_frames", scene_spec.get("duration_frames", 24)))
    samples = int(bundle.get("samples", 12))
    lib_dir = str(bundle.get("library_dir") or "/data/spikes/studio/library")
    out_dir = Path(bundle["output_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    frames_dir = out_dir / "_bframes"
    frames_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.monotonic()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = samples
    sc.cycles.use_denoising = False
    sc.cycles.max_bounces = 4
    sc.cycles.diffuse_bounces = 2
    sc.cycles.glossy_bounces = 2
    sc.render.resolution_x = W
    sc.render.resolution_y = H
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGB"
    sc.view_settings.view_transform = "Filmic" if "Filmic" in bpy.types.ColorManagedViewSettings.bl_rna.properties["view_transform"].enum_items.keys() else "Standard"

    # Lighting preset & studio floor for crisp Cycles shadows
    l_spec = scene_spec.get("lighting") or {}
    preset_name = str(l_spec.get("preset") or "studio_dark")
    bg_col, amb_def, key_col, key_eng, rim_col, rim_eng = LIGHT_PRESETS.get(preset_name, LIGHT_PRESETS["studio_dark"])
    world = bpy.data.worlds.new("V5World")
    sc.world = world
    world.use_nodes = True
    bg_node = world.node_tree.nodes.get("Background")
    if bg_node:
        bg_node.inputs["Color"].default_value = (bg_col[0], bg_col[1], bg_col[2], 1.0)
        bg_node.inputs["Strength"].default_value = float(l_spec.get("ambient_intensity", amb_def))

    # Studio floor plane
    bpy.ops.mesh.primitive_plane_add(size=18.0, location=(0, 0, -1.30))
    floor = bpy.context.active_object
    fmat = make_material("studio_floor", "dark_metal", metallic=0.15, roughness=0.68)
    _assign_mat(floor, fmat)

    # Key area light
    kpos = l_spec.get("key_position") or [4.0, -4.5, 5.2]
    key_data = bpy.data.lights.new("KeyLight", type="AREA")
    key_data.energy = key_eng * float(l_spec.get("key_intensity", 1.8)) / 1.8
    key_data.color = key_col
    key_data.size = 4.0
    key_obj = bpy.data.objects.new("KeyLight", key_data)
    bpy.context.collection.objects.link(key_obj)
    key_obj.location = (float(kpos[0]), float(kpos[1]), float(kpos[2]))
    point_camera_at(key_obj, Vector((0, 0, 0)))

    # Rim area light
    rim_data = bpy.data.lights.new("RimLight", type="AREA")
    rim_data.energy = rim_eng * float(l_spec.get("rim_intensity", 0.8)) / 0.8
    rim_data.color = rim_col
    rim_data.size = 3.2
    rim_obj = bpy.data.objects.new("RimLight", rim_data)
    bpy.context.collection.objects.link(rim_obj)
    rim_obj.location = (-3.8, 3.6, 3.2)
    point_camera_at(rim_obj, Vector((0, 0, 0)))

    # Camera setup
    cam_spec = scene_spec.get("camera") or {}
    cam_data = bpy.data.cameras.new("V5Cam")
    cam_data.type = "ORTHO" if cam_spec.get("projection") == "orthographic" else "PERSP"
    cam_obj = bpy.data.objects.new("V5Cam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    sc.camera = cam_obj
    dof = cam_spec.get("dof") or {}
    if dof.get("enabled"):
        cam_data.dof.use_dof = True
        cam_data.dof.focus_distance = float(dof.get("focus_distance", 5.0))
        cam_data.dof.aperture_fstop = float(dof.get("aperture", 2.8))

    # Build 3D objects
    built = []
    for ly in scene_spec.get("layers") or []:
        if ly.get("type") != "object_3d":
            continue
        root, _parts, spin_target = build_primitive(ly, lib_dir)
        built.append((ly, root, spin_target))

    # Render frames deterministically
    frame_hashes = []
    cam_kfs = cam_spec.get("keyframes") or {}
    for f in range(dur_frames):
        t_sec = f / max(1.0, float(fps))
        pos = _eval_track(cam_kfs.get("pos"), f, cam_spec.get("pos") or [3.8, -4.4, 2.5])
        tgt = _eval_track(cam_kfs.get("target"), f, cam_spec.get("target") or [0.0, 0.0, 0.0])
        fov = float(_eval_track(cam_kfs.get("fov"), f, cam_spec.get("fov", 45.0)))
        cam_obj.location = Vector((float(pos[0]), float(pos[1]), float(pos[2])))
        point_camera_at(cam_obj, Vector((float(tgt[0]), float(tgt[1]), float(tgt[2]))))
        if cam_data.type == "PERSP":
            cam_data.angle = math.radians(max(10.0, min(115.0, fov)))
        else:
            cam_data.ortho_scale = max(1.0, 6.0 / max(0.2, float(cam_spec.get("zoom", 1.0))))

        for ly, root, spin_target in built:
            tr = ly.get("transform") or {}
            kfs = ly.get("keyframes") or {}
            tx = float(_eval_track(kfs.get("transform.x") or kfs.get("x"), f, tr.get("x", 0.0)))
            ty = float(_eval_track(kfs.get("transform.y") or kfs.get("y"), f, tr.get("y", 0.0)))
            tz = float(_eval_track(kfs.get("transform.z") or kfs.get("z"), f, tr.get("z", 0.0)))
            sc_x = float(_eval_track(kfs.get("transform.scale_x"), f, tr.get("scale_x", 1.0)))
            sc_y = float(_eval_track(kfs.get("transform.scale_y"), f, tr.get("scale_y", 1.0)))
            sc_z = float(_eval_track(kfs.get("transform.scale_z"), f, tr.get("scale_z", 1.0)))
            exp_off = (ly.get("object_3d") or {}).get("exploded_offset") or [0.0, 0.0, 0.0]
            root.location = (tx + float(exp_off[0]), ty + float(exp_off[1]), tz + float(exp_off[2]))
            root.scale = (sc_x, sc_y, sc_z)

            rx = math.radians(float(_eval_track(kfs.get("transform.rotation_x"), f, tr.get("rotation_x", 0.0))))
            ry = math.radians(float(_eval_track(kfs.get("transform.rotation_y"), f, tr.get("rotation_y", 0.0))))
            rz = math.radians(float(_eval_track(kfs.get("transform.rotation_z"), f, tr.get("rotation_z", 0.0))))
            root.rotation_euler = Euler((rx, ry, rz), "XYZ")

            o3d = ly.get("object_3d") or {}
            spin = o3d.get("spin") or ({"axis": o3d["joint"].get("axis", [0, 1, 0]), "rpm": o3d["joint"]["rpm"]} if (o3d.get("joint") or {}).get("rpm") else None)
            if spin:
                rpm = float(spin.get("rpm", 60.0))
                axis = spin.get("axis") or [0, 1, 0]
                ang = 2.0 * math.pi * (rpm / 60.0) * t_sec
                spin_target.rotation_euler = Euler((ang * float(axis[0]), ang * float(axis[1]), ang * float(axis[2])), "XYZ")

        fp = frames_dir / f"b_{f:06d}.png"
        sc.render.filepath = str(fp)
        bpy.ops.render.render(write_still=True)
        frame_hashes.append(hashlib.sha256(fp.read_bytes()).hexdigest())

    # Encode plate MP4 via FFmpeg
    mp4_path = out_dir / "plate_3d.mp4"
    subprocess.run([
        FFMPEG, "-v", "error", "-y",
        "-framerate", str(fps),
        "-i", str(frames_dir / "b_%06d.png"),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-preset", "fast",
        "-movflags", "+faststart",
        str(mp4_path),
    ], check=True)

    # Save mid-frame preview JPG
    mid = frames_dir / f"b_{dur_frames // 2:06d}.png"
    preview_jpg = out_dir / "blender_preview.jpg"
    if mid.is_file():
        subprocess.run([FFMPEG, "-v", "error", "-y", "-i", str(mid), "-q:v", "3", str(preview_jpg)], check=True)

    # Verify decode
    dec = subprocess.run([FFMPEG, "-v", "error", "-i", str(mp4_path), "-f", "null", "-"], capture_output=True, text=True)
    decode_ok = dec.returncode == 0 and dec.stderr.strip() == ""

    # Clean intermediate PNGs to conserve disk
    for fp in frames_dir.glob("b_*.png"):
        fp.unlink()
    frames_dir.rmdir()

    (out_dir / "frame_hashes.json").write_text(json.dumps({"fps": fps, "width": W, "height": H, "frame_count": len(frame_hashes), "hashes": frame_hashes}), encoding="utf-8")
    elapsed = round(time.monotonic() - t0, 3)
    res = {
        "status": "ok",
        "mp4": str(mp4_path),
        "preview_jpg": str(preview_jpg),
        "frame_count": len(frame_hashes),
        "decode_ok": decode_ok,
        "actual_renderer": f"blender_{bpy.app.version_string}_cycles_cpu",
        "renderer_version": bpy.app.version_string,
        "acceleration_backend": "cpu_cycles",
        "samples": samples,
        "render_seconds": elapsed,
        "render_fps": round(len(frame_hashes) / max(elapsed, 1e-6), 2),
        "bytes": mp4_path.stat().st_size,
    }
    print(json.dumps(res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
