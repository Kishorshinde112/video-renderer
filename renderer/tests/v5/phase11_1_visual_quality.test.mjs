import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { validateTimelineSpec, runLayoutAndContrastAudit, findMissingBundledGlyphs } from '../../src/v5/validator.js';
import { buildQualityReport } from '../../src/v5/feedback.js';
import { getTimelineSchemaPayload } from '../../src/v5/schema.js';
import { ALL_BENCHMARKS } from '../../benchmarks/phase11_universal_benchmarks.mjs';

const PY_GL = '/data/spikes/studio/.venv-gl/bin/python';
const RENDER_DIR = '/data/spikes/studio-v5-staging/renderer_v5';

test('Phase 11.1 schema advertises new capabilities', () => {
  const payload = getTimelineSchemaPayload();
  assert.equal(payload.capabilities.mixed_script_font_fallback, true);
  assert.equal(payload.capabilities.geographic_map_layer, true);
  assert.equal(payload.capabilities.text_backdrop_scrim, true);
  assert.equal(payload.capabilities.multiband_fft_spectrum_8band, true);
  assert.equal(payload.capabilities.pixel_visual_audit, true);
  assert.equal(payload.capabilities.safe_margin_auto_layout, true);
  assert.equal(payload.capabilities.gpu_motion_trails, true);
});

test('Phase 11.1 validator catches MISSING_GLYPH, VIEWPORT_OVERFLOW, CAMERA_CROP_RISK, MOTION_BLUR_BOUNDS_OVERFLOW, PATH_LABEL_COLLISION, UI_TEXT_COLLISION', () => {
  assert.ok(findMissingBundledGlyphs('Suction → Impeller', 700).includes('→'));
  assert.deepEqual(findMissingBundledGlyphs('पश्चिमी तट · Konkan | 1684 — टेस्ट', 700), []);

  const badTl = {
    schema_version: '5.0.0',
    title: 'Validation Regression Probe',
    width: 1080, height: 1920, fps: 30,
    background_color: '#06121F',
    scenes: [{
      scene_id: 's1', name: 'Bad', duration_frames: 60, renderer: '2d',
      camera: { zoom: 1.4 },
      layers: [
        // Missing arrow glyph + motion blur edge clip + camera crop risk
        { layer_id: 't_miss', type: 'text', z_index: 2, start_frame: 0, end_frame: 60, text: 'Flow → Out', color: '#FFFFFF', transform: { x: 2, y: 100 }, text_style: { font_size: 40, font_weight: 700 }, motion_blur: { enabled: true, shutter_angle: 240, samples: 4 } },
        // Curved text_path overflowing left/right/top
        { layer_id: 't_arc', type: 'text', z_index: 3, start_frame: 0, end_frame: 60, text: 'BIG ARC', color: '#FFFFFF', transform: { x: 60, y: 200 }, text_style: { font_size: 36, text_path: { arc_radius: 400, start_angle_deg: -180, sweep_angle_deg: 180 } } },
        // Path vs label collision
        { layer_id: 'p_route', type: 'shape', z_index: 1, start_frame: 0, end_frame: 60, width: 400, height: 160, stroke: '#5EF0D2', transform: { x: 200, y: 700 }, procedural_shape: { kind: 'wave', wave_amp: 30 } },
        { layer_id: 't_on_path', type: 'text', z_index: 4, start_frame: 0, end_frame: 60, text: 'COLLIDING LABEL', color: '#FFFFFF', transform: { x: 220, y: 740 }, text_style: { font_size: 36 } },
        // UI card vs text collision
        { layer_id: 'ui_card', type: 'ui_notification', z_index: 1, start_frame: 0, end_frame: 60, width: 420, height: 180, transform: { x: 200, y: 1100 } },
        { layer_id: 't_on_ui', type: 'text', z_index: 4, start_frame: 0, end_frame: 60, text: 'OVER CARD', color: '#FFFFFF', transform: { x: 240, y: 1140 }, text_style: { font_size: 36 } },
      ],
    }],
  };
  const audit = runLayoutAndContrastAudit(badTl);
  const codes = new Set(audit.warnings.map((w) => w.code));
  assert.ok(codes.has('MISSING_GLYPH'), `expected MISSING_GLYPH in ${[...codes]}`);
  assert.ok(codes.has('VIEWPORT_OVERFLOW'), `expected VIEWPORT_OVERFLOW in ${[...codes]}`);
  assert.ok(codes.has('CAMERA_CROP_RISK'), `expected CAMERA_CROP_RISK in ${[...codes]}`);
  assert.ok(codes.has('MOTION_BLUR_BOUNDS_OVERFLOW'), `expected MOTION_BLUR_BOUNDS_OVERFLOW in ${[...codes]}`);
  assert.ok(codes.has('PATH_LABEL_COLLISION'), `expected PATH_LABEL_COLLISION in ${[...codes]}`);
  assert.ok(codes.has('UI_TEXT_COLLISION'), `expected UI_TEXT_COLLISION in ${[...codes]}`);
});

test('Phase 11.1 all six benchmarks validate cleanly with zero MISSING_GLYPH, LOW_CONTRAST, or overlap warnings', () => {
  assert.equal(ALL_BENCHMARKS.length, 6);
  for (const [id, fn] of ALL_BENCHMARKS) {
    const tl = fn();
    const res = validateTimelineSpec({ schema_version: '5.0.0', timeline: tl });
    assert.equal(res.valid, true, `${id} failed validation: ${JSON.stringify(res.issues)}`);
    const badCodes = (res.layout_audit?.warnings || []).filter((w) =>
      ['MISSING_GLYPH', 'LOW_CONTRAST', 'TEXT_OVERLAP', 'PATH_LABEL_COLLISION', 'UI_TEXT_COLLISION', 'VIEWPORT_OVERFLOW'].includes(w.code)
    );
    assert.deepEqual(badCodes, [], `${id} had unexpected warnings: ${JSON.stringify(badCodes)}`);
  }
});

test('Phase 11.1 Python renderer regressions: mixed-script Devanagari, 4-line tight sprite, text_path, map_geo, spectrum_bars/radial_spectrum, safe_margin_clamp', () => {
  const out = execFileSync(PY_GL, ['-c', `
import json, sys, math
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, ${JSON.stringify(RENDER_DIR)})
from phase11_fx import split_script_runs, get_font_cmaps_for_dir, render_map_geo_rgba, render_procedural_shape_rgba, render_text_on_path_rgba, find_missing_glyphs
from glyph_atlas import GlyphAtlas
import render_frames as rf

# 1. Mixed-script Devanagari + Latin/punctuation splits cleanly without losing conjuncts
deva_c, inter_c = get_font_cmaps_for_dir('/data/video-studio/fonts', 700)
runs = split_script_runs('कोंकण · Konkan | 1684', deva_c, inter_c)
assert any(not fb and 'कोंकण' in t for t, fb in runs), f'Devanagari run broken: {runs}'
assert any(fb and '·' in t for t, fb in runs), f'Punctuation not routed to Inter: {runs}'
assert find_missing_glyphs('कोंकण · Konkan | 1684', '/data/video-studio/fonts', 700) == []

# 2. GlyphAtlas renders mixed-script tight sprite with fallback_font cleanly
ga = GlyphAtlas()
f_deva = rf.get_font(48, 700, True)
f_inter = rf.get_font(48, 700, False)
sp, ox, oy = ga.render_text_tight(['पश्चिमी तट · Konkan | 1684'], f_deva, (255, 255, 255, 255), max_w=900, lh=64, devanagari=True, fallback_font=f_inter)
assert sp.width > 200 and sp.height > 28

# 3. 4-line tall kinetic text is NOT cropped on _render_tight_sprite!
tall_ly = {
    'layer_id': 'f_w1', 'type': 'text', 'start_frame': 0, 'end_frame': 150,
    'text': 'BUILD\\nLOUD.\\nSHIP\\nFAST.', 'color': '#F5EFE6',
    'transform': {'x': 72, 'y': 196},
    'text_style': {'font_size': 124, 'font_weight': 900, 'line_height': 1.0, 'max_width': 680, 'animation_mode': 'line_mask_reveal', 'stagger_frames': 4},
}
st_tall = {'x': 72.0, 'y': 196.0, 'scale_x': 1.0, 'scale_y': 1.0, 'rotation_z': 0.0, 'opacity': 1.0, 'width': 680.0, 'height': 0.0, 'glow_boost': 1.0}
sp_tall, _, _ = rf._render_tight_sprite(tall_ly, st_tall, 40, 40, 1080, 1920, 30, {'small_text_count': 0, 'margin_warnings': 0}, '', {}, {'f_w1': st_tall}, ga)
assert sp_tall is not None and sp_tall.height >= 420, f'4-line text cropped! height={getattr(sp_tall, "height", None)}'

# 4. Curved text_path actually curves (bounding box height >> font size)
tp_canvas = Image.new('RGBA', (1080, 600), (0, 0, 0, 0))
render_text_on_path_rgba(
    tp_canvas, 'PROGRAMMABLE · V5', rf.get_font(30, 700, False), (200, 30, 30, 255),
    {'arc_radius': 240, 'start_angle_deg': -150, 'sweep_angle_deg': 120, 'align': 'center'},
    540, 400, 2.0, rf.parse_svg_path_points, rf.has_devanagari, rf.measure_text_spaced,
)
bb = tp_canvas.getbbox()
assert bb and (bb[3] - bb[1]) > 70, f'text_path looks flat! bbox={bb}'

# 5. map_geo renders ocean + landmass + route + labeled markers
map_img = render_map_geo_rgba(
    960, 540,
    {
        'bounds': {'x': 0, 'y': 0, 'width': 960, 'height': 540},
        'lon_range': [55, 78], 'lat_range': [11, 26],
        'landmasses': [{'points': [[69, 26], [78, 26], [78, 11], [72, 19]]}],
        'routes': [{'points': [[73, 17], [59, 23]], 'color': '#F5C453'}],
        'markers': [{'lon': 72.8, 'lat': 19.0, 'label': 'मुंबई · Mumbai'}],
    },
    1.0, 0.7, 0.0, rf.hex_to_rgba, rf.get_font, rf.has_devanagari, rf.draw_text_mixed_script,
)
assert np.asarray(map_img).std() > 15.0

# 6. spectrum_bars and radial_spectrum respond genuinely to different FFT bands
def _draw_spec(kind, bands):
    im = Image.new('RGBA', (400, 400), (0, 0, 0, 0))
    render_procedural_shape_rgba(ImageDraw.Draw(im), {'kind': kind, 'bar_count': 16, 'inner_radius': 80}, 20, 20, 360, 360, (0, 245, 212, 255), (241, 91, 181, 255), 8, audio_bands=bands)
    return np.asarray(im, dtype=np.int16)

for k in ('spectrum_bars', 'radial_spectrum'):
    a = _draw_spec(k, [0.1] * 8)
    b = _draw_spec(k, [0.95, 0.2, 0.9, 0.3, 0.85, 0.4, 0.9, 0.5])
    delta = int(np.abs(a - b).sum())
    assert delta > 50000, f'{k} did not react to FFT bands (delta={delta})'

# 7. safe_margin_clamp clamps out-of-bounds layer inside safe rect
st_clamp = {'x': -120.0, 'y': 2000.0, 'width': 200.0, 'height': 80.0, 'scale_x': 1.0, 'scale_y': 1.0}
rf.apply_safe_margin_clamp([{'layer_id': 'c1', 'safe_margin_clamp': True}], {'c1': st_clamp}, 1080, 1920)
assert st_clamp['x'] >= 1080 * 0.045 - 0.1 and st_clamp['y'] + 80 <= 1920 * 0.88 + 0.1

print(json.dumps({'ok': True, 'tall_h': sp_tall.height, 'arc_h': bb[3] - bb[1]}))
`], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.ok(parsed.tall_h >= 420);
  assert.ok(parsed.arc_h > 70);
});

test('Phase 11.1 visual_audit.py catches PIXEL_LOW_CONTRAST, PIXEL_INVISIBLE_LAYER, PIXEL_EDGE_CLIP and merges into buildQualityReport', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11_1_audit_'));
  try {
    const tl = {
      schema_version: '5.0.0', width: 640, height: 360, fps: 30,
      scenes: [{
        scene_id: 's_pix', duration_frames: 30,
        layers: [
          { layer_id: 't_invis', type: 'text', start_frame: 0, end_frame: 30, text: 'HIDDEN', color: '#FFFFFF', transform: { x: 40, y: 40 }, width: 200, height: 50, text_style: { font_size: 32 } },
          { layer_id: 't_lowc', type: 'text', start_frame: 0, end_frame: 30, text: 'DIM', color: '#888888', transform: { x: 40, y: 150 }, width: 200, height: 50, text_style: { font_size: 32 } },
          { layer_id: 't_miss', type: 'text', start_frame: 0, end_frame: 30, text: 'X → Y', color: '#FFFFFF', transform: { x: 300, y: 220 }, width: 200, height: 50, text_style: { font_size: 32 } },
        ],
      }],
    };
    const tlPath = path.join(tmpDir, 'tl.json');
    const outPath = path.join(tmpDir, 'pixel_audit.json');
    const framesDir = path.join(tmpDir, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.writeFileSync(tlPath, JSON.stringify(tl));

    // Synthesize frames with: solid background at t_invis, faint low-contrast patch at t_lowc, bright white edge clip bar
    execFileSync(PY_GL, ['-c', `
import numpy as np
from PIL import Image
for idx in (4, 15, 26):
    arr = np.full((360, 640, 3), 24, dtype=np.uint8)
    # Bright edge clip along top & right borders
    arr[0:6, :] = 245
    arr[:, 634:640] = 245
    # Low-contrast patch inside t_lowc ROI (24 vs 48 => ~1.25:1)
    arr[158:192, 55:190] = 86
    # t_invis ROI left completely uniform (24)
    Image.fromarray(arr, 'RGB').save(f'${framesDir}/frame_{idx:05d}.png')
`]);
    execFileSync(PY_GL, [path.join(RENDER_DIR, 'visual_audit.py'), '--timeline', tlPath, '--frames-dir', framesDir, '--out', outPath], { encoding: 'utf8' });
    const pa = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    const pCodes = new Set(pa.issues.map((i) => i.code));
    assert.ok(pCodes.has('PIXEL_INVISIBLE_LAYER'), `missing PIXEL_INVISIBLE_LAYER in ${[...pCodes]}`);
    assert.ok(pCodes.has('PIXEL_LOW_CONTRAST'), `missing PIXEL_LOW_CONTRAST in ${[...pCodes]}`);
    assert.ok(pCodes.has('PIXEL_EDGE_CLIP'), `missing PIXEL_EDGE_CLIP in ${[...pCodes]}`);
    assert.ok(pCodes.has('MISSING_GLYPH'), `missing MISSING_GLYPH in ${[...pCodes]}`);

    const qr = buildQualityReport({ timeline: tl, pixelAuditPath: outPath });
    assert.equal(qr.objective_checks.metrics.pixel_audit_sampled_frames, 3);
    assert.ok(qr.objective_checks.issues.some((i) => i.source === 'pixel_audit' && i.code === 'PIXEL_INVISIBLE_LAYER'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
