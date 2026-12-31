import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateTimelineSpec } from '../../src/v5/validator.js';
import { buildColabScene3DShot } from '../../src/v5/colab_bridge.js';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_DIR = '/data/spikes/studio-v5-staging/renderer_v5';

test('11C: Validator checks mobile_safe min font size and Devanagari font fallback', () => {
  const tl = {
    schema_version: '5.0.0',
    title: 'Mobile & Hindi check',
    fps: 30,
    width: 1080,
    height: 1920,
    scenes: [{
      scene_id: 's1',
      duration_frames: 60,
      renderer: '2d',
      layers: [{
        layer_id: 't1',
        type: 'text',
        start_frame: 0,
        end_frame: 60,
        text: 'विश्वसनीय समुद्री ऊर्जा',
        color: '#F2F8FA',
        transform: { x: 80, y: 400 },
        text_style: {
          font_family: 'Inter',
          font_fallback: ['Arial'],
          font_size: 20,
          mobile_safe: true,
          language: 'hi',
          animation_mode: 'line_mask_reveal',
          reveal_mask: { direction: 'center_split', duration_frames: 15, feather_px: 8 },
        },
      }],
    }],
  };
  const res = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl });
  assert.equal(res.valid, true);
  const codes = new Set((res.layout_audit?.warnings || []).map((w) => w.code));
  assert.ok(codes.has('MOBILE_TEXT_TOO_SMALL'), `expected MOBILE_TEXT_TOO_SMALL in ${[...codes]}`);
  assert.ok(codes.has('DEVANAGARI_FONT_FALLBACK_MISSING'), `expected DEVANAGARI_FONT_FALLBACK_MISSING in ${[...codes]}`);
});

test('11C: Devanagari grapheme clustering, line_mask_reveal, reveal_mask, tracking_expand, text_path & shape_transition render cleanly', () => {
  const py = `
import sys, numpy as np
sys.path.insert(0, ${JSON.stringify(RENDER_DIR)})
import phase11_fx as p11
import render_frames as rf

# 1. Devanagari ligatures stay grouped (halant/matra/nukta)
clusters_hi = p11.split_grapheme_clusters("विश्वसनीय मराठी")
joined = "".join(clusters_hi)
assert joined == "विश्वसनीय मराठी"
assert len(clusters_hi) < len("विश्वसनीय मराठी"), f"expected clustering, got {clusters_hi}"

# 2. Scene with line_mask_reveal + tracking_expand + reveal_mask + text_path + shape_transition
qc = {"small_text_count": 0, "margin_warnings": 0}
sc = {
    "scene_id": "s11c", "renderer": "2d", "duration_frames": 40,
    "layers": [
        {"layer_id": "l_hi", "type": "text", "start_frame": 0, "end_frame": 40, "text": "विश्वसनीय मराठी", "color": "#F2F8FA",
         "transform": {"x": 40, "y": 40}, "text_style": {"font_size": 36, "language": "hi", "animation_mode": "line_mask_reveal", "stagger_frames": 2}},
        {"layer_id": "l_arc", "type": "text", "start_frame": 0, "end_frame": 40, "text": "STUDIO V5", "color": "#5EF0D2",
         "transform": {"x": 240, "y": 260}, "text_style": {"font_size": 28, "text_path": {"arc_radius": 110, "start_angle_deg": -160, "sweep_angle_deg": 140}}},
        {"layer_id": "l_mask", "type": "text", "start_frame": 0, "end_frame": 40, "text": "REVEAL", "color": "#FF6B57",
         "transform": {"x": 40, "y": 140}, "text_style": {"font_size": 40, "animation_mode": "tracking_expand", "reveal_mask": {"direction": "center_split", "start_frame": 0, "duration_frames": 18, "feather_px": 6}, "shape_transition": {"target_shape": "pill", "progress": 0.4, "color": "#5EF0D2"}}},
    ],
}
_, im1 = rf._render_scene_frame_core(sc, 2, 2, 480, 320, 30, "#06121F", qc, "", {})
_, im2 = rf._render_scene_frame_core(sc, 22, 22, 480, 320, 30, "#06121F", qc, "", {})
a1, a2 = np.asarray(im1), np.asarray(im2)
assert not np.array_equal(a1, a2)
assert a2.mean() > 8.0
print("PHASE11_C_OK", len(clusters_hi), round(float(a2.mean()), 2))
`;
  const proc = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 30000 });
  assert.equal(proc.status, 0, `PY_GL 11C failed: ${proc.stderr || proc.stdout}`);
  assert.match(proc.stdout, /PHASE11_C_OK/);
});

test('11D: Synthetic GLB loader, perspective vs orthographic, DoF rack focus, 3-point lighting, rig tracking & bridge propagation', () => {
  // Verify colab_bridge propagates Phase 11D camera_spec, lighting, glb shape, material_keys, cross_section
  const shot = buildColabScene3DShot({
    scene_id: 'sc_prod',
    duration_frames: 90,
    renderer: '3d_moderngl',
    camera: { projection: 'orthographic', ortho_scale: 2.2, focal_length_mm: 85, dof: { enabled: true, focus_distance: 4.0, strength: 0.7 }, rig: { type: 'orbit', orbit_radius: 4.0 } },
    lighting: { preset: 'studio_dark', fill_intensity: 0.7, rim_intensity: 1.4, key_keys: [{ t: 0, intensity: 1.2 }, { t: 2, intensity: 2.8 }] },
    layers: [{
      layer_id: 'hero',
      type: 'object_3d',
      start_frame: 0,
      end_frame: 90,
      object_3d: {
        mesh_asset: 'sample.glb',
        material_keys: [{ t: 0, roughness: 0.6 }, { t: 2, roughness: 0.15 }],
        cross_section: { enabled: true, plane_normal: [1, 0, 0], offset: 0.2 },
        assembly_keys: [{ t: 0, factor: 0 }, { t: 2, factor: 1 }],
      },
    }],
  }, 30);
  assert.equal(shot.dynamic.objects[0].shape, 'glb');
  assert.equal(shot.dynamic.camera_spec.projection, 'orthographic');
  assert.equal(shot.dynamic.camera_spec.focal_length_mm, 85);
  assert.equal(shot.dynamic.lighting.rim_intensity, 1.4);
  assert.ok(shot.dynamic.objects[0].material_keys.length === 2);
  assert.ok(shot.dynamic.objects[0].cross_section.enabled === true);

  // Real ModernGL 3D render verification on local llvmpipe
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-glb-'));
  try {
    const py = `
import sys, json, struct, os, numpy as np
sys.path.insert(0, ${JSON.stringify(RENDER_DIR)})
from engine3d_v5 import geom, gl, scene as e3d_scene

# Build a minimal valid binary GLB cube/tetrahedron
verts = np.array([
    [-0.5,-0.5, 0.5], [ 0.5,-0.5, 0.5], [ 0.0, 0.6, 0.5],
    [-0.5,-0.5,-0.5], [ 0.5,-0.5,-0.5], [ 0.0, 0.6,-0.5],
], dtype='<f4')
tris = np.array([[0,1,2],[3,5,4],[0,3,1],[1,3,4],[1,4,2],[2,4,5],[2,5,0],[0,5,3]], dtype='<u2')
vbytes = verts.tobytes()
ibytes = tris.tobytes()
pad_v = (4 - (len(vbytes) % 4)) % 4
pad_i = (4 - (len(ibytes) % 4)) % 4
bin_blob = vbytes + b'\\x00'*pad_v + ibytes + b'\\x00'*pad_i
gltf = {
    "asset": {"version": "2.0"},
    "buffers": [{"byteLength": len(bin_blob)}],
    "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": len(vbytes), "target": 34962},
        {"buffer": 0, "byteOffset": len(vbytes)+pad_v, "byteLength": len(ibytes), "target": 34963},
    ],
    "accessors": [
        {"bufferView": 0, "componentType": 5126, "count": len(verts), "type": "VEC3"},
        {"bufferView": 1, "componentType": 5123, "count": tris.size, "type": "SCALAR"},
    ],
    "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
}
jbytes = json.dumps(gltf).encode('utf-8')
jpad = (4 - (len(jbytes) % 4)) % 4
jbytes += b' '*jpad
total = 12 + 8 + len(jbytes) + 8 + len(bin_blob)
glb_path = os.path.join(${JSON.stringify(tmpDir)}, 'test.glb')
with open(glb_path, 'wb') as f:
    f.write(struct.pack('<III', 0x46546C67, 2, total))
    f.write(struct.pack('<II', len(jbytes), 0x4E4F534A)); f.write(jbytes)
    f.write(struct.pack('<II', len(bin_blob), 0x004E4942)); f.write(bin_blob)

P, N, T = geom.load_gltf(glb_path, normalize=True)
assert P.shape == (6, 3) and T.shape == (8, 3)

# Test camera rig orbit + track_object + focal length FOV
fov = e3d_scene.resolve_focal_fov({"focal_length_mm": 85, "sensor_width_mm": 36}, 55)
assert 20 < fov < 28, f"unexpected 85mm FOV: {fov}"
wm = {"hero": np.array([[1,0,0,1.5],[0,1,0,0.5],[0,0,1,-0.5],[0,0,0,1]], float)}
cp, ct, _ = e3d_scene.apply_camera_rig([0,1,5], [0,0,0], fov, {"rig": {"type": "orbit", "target_object_id": "hero", "orbit_radius": 3.0, "orbit_speed_deg_s": 45}}, 1.0, 4.0, wm)
assert np.allclose(ct, [1.5, 0.5, -0.5])

# Render perspective vs orthographic vs DoF blur on ModernGL
r = gl.Renderer(320, 180, msaa=2, shadow=512, bloom=0.35, style='realistic')
m = r.mesh((P, N, T))
m_bg = r.mesh(geom.box(0.8, 0.8, 0.8))
items = [
    {"mesh": m, "M": gl.trans((0, 0, 0)), "mat": "chrome", "clip": None, "opacity": 1.0},
    {"mesh": m_bg, "M": gl.trans((1.1, 0, -4.5)), "mat": "copper", "clip": None, "opacity": 1.0},
]
f_persp = np.frombuffer(r.render(items, (0, 0.6, 3.2), (0, 0, 0), 42.0, projection='perspective'), dtype=np.uint8)
f_ortho = np.frombuffer(r.render(items, (0, 0.6, 3.2), (0, 0, 0), 42.0, projection='orthographic', ortho_scale=1.6), dtype=np.uint8)
f_dof = np.frombuffer(r.render(items, (0, 0.6, 3.2), (0, 0, 0), 42.0, projection='perspective', dof={"enabled": True, "focus_distance": 3.2, "strength": 0.9}), dtype=np.uint8)
assert not np.array_equal(f_persp, f_ortho), "ortho must differ from perspective"
assert not np.array_equal(f_persp, f_dof), "DoF must visibly blur out-of-focus background"
# Cross-section clip mode=1 check
items_cs = [{"mesh": m, "M": gl.trans((0, 0, 0)), "mat": "chrome", "clip": (1, (1.0, 0.0, 0.0, 0.0), (0,0,0,0)), "opacity": 1.0}]
f_cs = np.frombuffer(r.render(items_cs, (0, 0.6, 3.2), (0, 0, 0), 42.0), dtype=np.uint8)
assert not np.array_equal(f_persp, f_cs)
print("PHASE11_D_GL_OK")
`;
    const proc = spawnSync(PY_GL, ['-c', py], { encoding: 'utf8', timeout: 60000 });
    assert.equal(proc.status, 0, `PY_GL 11D failed: ${proc.stderr || proc.stdout}`);
    assert.match(proc.stdout, /PHASE11_D_GL_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
