// Video Studio V5 Frame-Based Timeline Schema (version 5.0.0) and Legacy Project Importer.
import crypto from 'node:crypto';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { LIMITS_TABLE, ASSET_SYSTEM_DOCS } from './ai_guide.js';

export const SCHEMA_VERSION = '5.0.0';

export const ASPECT_PRESETS = {
  '16:9': [1920, 1080],
  '9:16': [1080, 1920],
  '1:1': [1080, 1080],
  '4:5': [1080, 1350],
};

export const EASING_TYPES = [
  'linear',
  'ease_in',
  'ease_out',
  'ease_in_out',
  'cubic_bezier',
  'spring',
  'overshoot',
  'bounce',
  'elastic',
  'step',
];

export const LAYER_TYPES = [
  'text',
  'rich_text',
  'image',
  'video',
  'shape',
  'vector_path',
  'mask',
  'background',
  'gradient',
  'object_3d',
  'plate_3d',
  'particles',
  'camera',
  'light',
  'caption',
  'group',
  'composition_ref',
  // Editable SaaS UI components (exposing underlying editable properties/layers)
  'ui_email_composer',
  'ui_browser_window',
  'ui_research_panel',
  'ui_search_results',
  'ui_data_table',
  'ui_contact_card',
  'ui_dashboard',
  'ui_workflow_diagram',
  'ui_notification',
  'ui_chart',
  'ui_progress',
  'ui_input',
  'ui_button',
  'ui_cursor',
  'ui_connector',
  'svg_graphic',
  'map_geo',
];

export const RENDERER_TYPES = ['2d', '3d_moderngl', '3d_blender', 'hybrid'];
export const TRANSITION_TYPES = ['none', 'dissolve', 'wipe', 'mask', 'blade', 'shared_object'];
export const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'add', 'darken', 'lighten'];

const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'identifier must be alphanumeric/._-');
const hexColor = z.string().min(3).max(40);
const vec2 = z.tuple([z.number(), z.number()]);
const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export const EasingSpec = z.object({
  type: z.enum(EASING_TYPES).default('ease_in_out'),
  bezier: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  stiffness: z.number().positive().max(2000).optional(),
  damping: z.number().positive().max(200).optional(),
  mass: z.number().positive().max(50).optional(),
  overshoot: z.number().min(0).max(5).optional(),
  initial_velocity: z.number().min(-50).max(50).default(0),
});

export const Keyframe = z.object({
  frame: z.number().int().min(0).max(360000).describe('Integer frame relative to scene start (0 = first frame of scene, NOT layer start_frame).'),
  value: z.union([z.number(), z.string(), z.boolean(), vec2, vec3, z.array(z.number()).max(4)]),
  easing: EasingSpec.optional(),
  hold: z.boolean().optional(),
});

export const KeyframeTrack = z.object({
  keyframes: z.array(Keyframe).min(1).max(256),
  loop: z.enum(['none', 'cycle', 'pingpong', 'ping_pong']).default('none').describe('Loop mode: none (clamp at last keyframe), cycle (repeat from first keyframe), pingpong / ping_pong (alternate forward and backward).'),
  repeat_count: z.number().int().min(1).max(1000).optional(),
  delay_frames: z.number().int().min(0).max(36000).optional(),
});

export const PhraseAnchorSpec = z.object({
  layer_id: safeId,
  phrase: z.string().min(1).max(200),
  frame: z.number().int().min(0).optional(),
  pad_x: z.number().min(0).max(60).default(6),
  pad_y: z.number().min(0).max(60).default(4),
});

export const MotionPath = z.object({
  points: z.array(vec3).min(2).max(64).optional().describe('Array of [x, y, z] top-left positions of the layer bounding box.'),
  source_anchor: PhraseAnchorSpec.optional(),
  target_anchor: PhraseAnchorSpec.optional(),
  arc_offset: vec2.optional(),
  match_typography: z.boolean().default(true),
  mode: z.enum(['linear', 'catmull_rom', 'bezier']).default('catmull_rom'),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  follow_tangent: z.boolean().default(false),
  orient_offset_deg: z.number().min(-360).max(360).default(0),
  easing: EasingSpec.optional().describe('Optional easing along the path; defaults to { type: "ease_in_out" } when omitted.'),
});

export const ProceduralAnim = z.object({
  kind: z.enum(['noise', 'wave', 'orbit', 'spin', 'pulse', 'drift']),
  amplitude: z.number().min(0).max(1000).default(1),
  frequency: z.number().min(0).max(60).default(1),
  phase: z.number().default(0),
  seed: z.number().int().default(0),
  axis: z.enum(['x', 'y', 'z', 'scale', 'opacity', 'rotation']).default('y'),
});

export const Transform = z.object({
  x: z.number().default(0).describe('Top-left X pixel coordinate of the layer bounding box (0 = left edge of canvas).'),
  y: z.number().default(0).describe('Top-left Y pixel coordinate of the layer bounding box (0 = top edge of canvas).'),
  z: z.number().default(0),
  scale_x: z.number().default(1),
  scale_y: z.number().default(1),
  scale_z: z.number().default(1),
  rotation_x: z.number().default(0),
  rotation_y: z.number().default(0),
  rotation_z: z.number().default(0),
  anchor_x: z.number().default(0.5).describe('Legacy/metadata anchor; scale and rotation use pivot_x/pivot_y.'),
  anchor_y: z.number().default(0.5).describe('Legacy/metadata anchor; scale and rotation use pivot_x/pivot_y.'),
  pivot_x: z.number().default(0.5).describe('Normalized (0..1) pivot X within the layer box used as the origin for scale and rotation (NOT anchor_x).'),
  pivot_y: z.number().default(0.5).describe('Normalized (0..1) pivot Y within the layer box used as the origin for scale and rotation (NOT anchor_y).'),
  pivot_z: z.number().default(0),
  perspective_px: z.number().min(200).max(10000).default(1200),
});

export const TextHighlight = z.object({
  phrase: z.string().min(1).max(200),
  color: hexColor.default('#5EF0D2'),
  text_color: hexColor.optional(),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(0),
  sweep_frames: z.number().int().min(1).max(300).default(14),
  underline: z.boolean().default(false),
  selection_box: z.boolean().default(false),
});

export const TextStyle = z.object({
  font_family: z.string().min(1).max(80).default('Inter'),
  font_weight: z.number().int().min(100).max(900).default(600),
  font_fallback: z.array(z.string().max(80)).max(6).default(['Noto Sans Devanagari']),
  font_size: z.number().min(8).max(400).default(42),
  color: hexColor.optional().describe('Optional alias for top-level layer.color (text color). Prefer top-level layer.color.'),
  line_height: z.number().min(0.8).max(3).default(1.25),
  letter_spacing: z.number().min(-20).max(60).default(0),
  align: z.enum(['left', 'center', 'right']).default('left'),
  wrap: z.boolean().default(true),
  max_width: z.number().min(20).max(8000).optional(),
  animation_mode: z.enum(['none', 'word', 'character', 'typing', 'kinetic', 'counter', 'word_rise', 'word_pop', 'char_rise', 'char_fade', 'typewriter', 'line_rise', 'line_fade', 'line_mask_reveal', 'tracking_expand', 'path_reveal']).default('none'),
  stagger_frames: z.number().int().min(0).max(120).default(2),
  slide_y_px: z.number().min(-300).max(300).default(26),
  typing_cursor: z.boolean().default(false),
  auto_fit: z.object({
    enabled: z.boolean().default(false),
    min_font_size: z.number().min(12).max(120).default(18),
    max_font_size: z.number().min(16).max(200).default(96),
    max_lines: z.number().int().min(1).max(20).default(4),
    padding_x: z.number().min(0).max(120).default(16),
    padding_y: z.number().min(0).max(120).default(12),
  }).optional(),
  counter_from: z.number().optional(),
  counter_to: z.number().optional(),
  counter_prefix: z.string().max(12).optional(),
  counter_suffix: z.string().max(12).optional(),
  counter_decimals: z.number().int().min(0).max(4).optional(),
  highlights: z.array(TextHighlight).max(24).optional(),
  reveal_mask: z.object({
    direction: z.enum(['up', 'down', 'left', 'right', 'center_split']).default('up'),
    start_frame: z.number().int().min(0).optional(),
    duration_frames: z.number().int().min(1).max(300).default(18),
    feather_px: z.number().min(0).max(40).default(6),
    easing: EasingSpec.optional(),
  }).optional(),
  text_path: z.object({
    svg_path: z.string().max(4000).optional(),
    arc_radius: z.number().min(20).max(4000).optional(),
    start_angle_deg: z.number().min(-720).max(720).default(-150),
    sweep_angle_deg: z.number().min(-720).max(720).default(120),
    offset: z.number().min(-2).max(2).default(0),
    upright: z.boolean().default(false),
    align: z.enum(['start', 'center', 'end']).default('start'),
  }).optional(),
  stroke_outline: z.object({
    color: hexColor.default('#5EF0D2'),
    width: z.number().min(0).max(16).default(2),
  }).optional(),
  shape_transition: z.object({
    target_shape: z.enum(['pill', 'underline', 'box']).default('pill'),
    progress: z.number().min(0).max(1).default(0),
    color: hexColor.optional(),
  }).optional(),
  text_backdrop: z.object({
    enabled: z.boolean().default(false),
    color: hexColor.default('rgba(6, 10, 18, 0.72)'),
    padding_x: z.number().min(0).max(80).default(22),
    padding_y: z.number().min(0).max(60).default(14),
    radius: z.number().min(0).max(64).default(14),
    gradient_scrim: z.boolean().default(false),
  }).optional(),
  mobile_safe: z.boolean().default(false),
  language: z.enum(['en', 'hi', 'mr']).optional(),
});

export const RichSpan = z.object({
  text: z.string().max(1000),
  color: hexColor.optional(),
  font_weight: z.number().int().min(100).max(900).optional(),
  highlight_color: hexColor.optional(),
  highlight_progress: z.number().min(0).max(1).default(1),
  highlight_padding: z.number().min(0).max(40).default(8),
  highlight_radius: z.number().min(0).max(40).default(8),
  underline_color: hexColor.optional(),
  underline_progress: z.number().min(0).max(1).default(0),
  underline_width: z.number().min(1).max(20).default(4),
  strike_progress: z.number().min(0).max(1).default(0),
  gradient_colors: z.array(hexColor).min(2).max(4).optional(),
});

export const SheenSpec = z.object({
  enabled: z.boolean().default(false),
  position: z.number().min(-0.5).max(1.5).default(0.5),
  width: z.number().min(0.02).max(0.8).default(0.18),
  intensity: z.number().min(0).max(2).default(0.55),
  angle_deg: z.number().min(-90).max(90).default(24),
  color: hexColor.default('#FFFFFF'),
});

export const Anchor3DSpec = z.object({
  anchor_name: safeId,
  offset_x: z.number().default(0),
  offset_y: z.number().default(0),
  hide_when_occluded: z.boolean().default(true),
  draw_leader: z.boolean().default(true),
  leader_color: hexColor.default('#5EF0D2'),
  leader_width: z.number().min(1).max(12).default(2),
});

export const RouteStyleSpec = z.object({
  dash_length: z.number().min(0).max(200).default(0),
  dash_gap: z.number().min(0).max(200).default(0),
  dash_offset: z.number().default(0),
  arrow_head: z.boolean().default(false),
  arrow_size: z.number().min(4).max(80).default(18),
  taper: z.boolean().default(false),
  marker_progress: z.number().min(0).max(1).optional(),
  marker_kind: z.enum(['dot', 'vessel', 'arrow']).default('dot'),
  marker_color: hexColor.default('#5EF0D2'),
  glow_width: z.number().min(0).max(60).default(0),
});

export const CursorFxSpec = z.object({
  click_frames: z.array(z.number().int().min(0)).max(50).default([]),
  ripple_color: hexColor.default('#5EF0D2'),
  ripple_radius: z.number().min(10).max(240).default(64),
  selection_box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  selection_color: hexColor.default('rgba(94,240,210,0.22)'),
  selection_progress: z.number().min(0).max(1).default(0),
  drag_ghost_text: z.string().max(120).optional(),
  drag_ghost_fill: hexColor.default('rgba(94,240,210,0.92)'),
  drag_ghost_color: hexColor.default('#06121F'),
  target_layer_id: safeId.optional(),
  target_phrase: z.string().max(200).optional(),
  selection_local_box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  track_selection_edge: z.boolean().default(false),
  drag_ghost_start_frame: z.number().int().min(0).optional(),
  drag_ghost_end_frame: z.number().int().min(0).optional(),
  drag_ghost_after_selection: z.boolean().default(true),
});

export const PaperTextureSpec = z.object({
  enabled: z.boolean().default(false),
  intensity: z.number().min(0).max(1).default(0.18),
  warm_tint: hexColor.default('#E8DEC8'),
});

export const LayoutStackSpec = z.object({
  direction: z.enum(['vertical', 'horizontal']).default('vertical'),
  gap: z.number().min(0).max(400).default(24),
  padding: z.number().min(0).max(400).default(0),
  auto_height: z.boolean().default(false),
  child_ids: z.array(safeId).min(1).max(32),
});

export const PostGradeSpec = z.object({
  enabled: z.boolean().default(false),
  lut_preset: z.enum(['none', 'cinematic_teal_orange', 'kodak_2383', 'noir_clean', 'warm_doc', 'custom_cube']).default('none'),
  lut_cube_asset: z.string().max(300).optional(),
  lut_strength: z.number().min(0).max(1).default(0.75),
  aces_tonemap: z.boolean().default(false),
  lift: vec3.default([0, 0, 0]),
  gamma: vec3.default([1, 1, 1]),
  gain: vec3.default([1, 1, 1]),
  halation: z.number().min(0).max(1).default(0),
  chromatic_aberration: z.number().min(0).max(8).default(0),
  film_grain: z.number().min(0).max(0.3).default(0),
  bloom: z.number().min(0).max(1.5).default(0),
  vignette: z.number().min(0).max(1).default(0),
  contrast: z.number().min(0.2).max(3).default(1),
  saturation: z.number().min(0).max(3).default(1),
  exposure: z.number().min(-3).max(3).default(0),
});

export const MechanicalConstraintSpec = z.object({
  type: z.enum(['gear_ratio', 'crank_slider']),
  driver_id: safeId,
  driver_teeth: z.number().int().min(4).max(200).optional(),
  driven_teeth: z.number().int().min(4).max(200).optional(),
  phase_offset_deg: z.number().default(0),
  crank_radius: z.number().positive().max(20).optional(),
  rod_length: z.number().positive().max(40).optional(),
  axis: vec3.default([0, 0, 1]),
  slide_axis: vec3.default([1, 0, 0]),
  role: z.enum(['driven_gear', 'piston', 'conrod']).optional(),
});

export const Object3DSpec = z.object({
  kit: z.string().max(60).optional(),
  kit_options: z.record(z.any()).optional(),
  shape: z.string().max(60).optional(),
  params: z.record(z.any()).optional(),
  mesh_asset: z.string().max(300).optional(), // GLTF/GLB/OBJ library asset name
  material: z.string().max(60).optional(),
  metallic: z.number().min(0).max(1).optional(),
  roughness: z.number().min(0).max(1).optional(),
  transparent: z.boolean().optional(),
  pivot: vec3.optional(),
  joint: z.object({
    type: z.enum(['fixed', 'hinge', 'slider', 'ball', 'gear']),
    axis: vec3.default([0, 0, 1]),
    rpm: z.number().min(-1200).max(1200).optional(),
    min_angle: z.number().optional(),
    max_angle: z.number().optional(),
  }).optional(),
  exploded_offset: vec3.optional(),
  cutaway: z.object({
    enabled: z.boolean().default(false),
    plane_normal: vec3.default([1, 0, 0]),
    offset: z.number().default(0),
    start_frame: z.number().int().min(0).optional(),
    end_frame: z.number().int().min(0).optional(),
  }).optional(),
  spin: z.object({ axis: vec3.default([0, 0, 1]), rpm: z.number().min(-1200).max(1200) }).optional(),
  look: z.enum(['technical', 'realistic']).optional(),
  explode_factor: z.number().min(0).max(2).default(0),
  explode_keyframes: KeyframeTrack.optional(),
  mechanical_constraint: MechanicalConstraintSpec.optional(),
  cutaway_hatch_color: hexColor.optional(),
  anchors: z.record(vec3).optional(),
  part_id: safeId.optional(),
  position: vec3.optional(),
  rotation: vec3.optional(),
  scale: z.union([z.number(), vec3]).optional(),
  parent: safeId.optional(),
  emissive: vec3.optional(),
  material_keys: z.array(z.object({
    t: z.number().min(0),
    color: vec3.optional(),
    metallic: z.number().min(0).max(1).optional(),
    roughness: z.number().min(0.035).max(1).optional(),
    emissive: vec3.optional(),
    opacity: z.number().min(0).max(1).optional(),
  })).max(64).optional(),
  cross_section: z.object({
    enabled: z.boolean().default(false),
    plane_normal: vec3.default([0, 0, 1]),
    offset: z.number().default(0),
    offset_keys: z.array(z.object({ t: z.number().min(0), offset: z.number() })).max(64).optional(),
    hatch_color: vec3.optional(),
  }).optional(),
  assembly_keys: z.array(z.object({ t: z.number().min(0), factor: z.number().min(0).max(3) })).max(64).optional(),
  gltf_animation: z.object({
    clip_index: z.number().int().min(0).max(16).default(0),
    loop: z.boolean().default(true),
    speed: z.number().min(-10).max(10).default(1),
  }).optional(),
});

export const Layer = z.object({
  layer_id: safeId,
  object_id: safeId.optional(), // stable cross-scene shared-object identity
  name: z.string().max(120).optional(),
  type: z.enum(LAYER_TYPES),
  parent_id: safeId.optional(),
  z_index: z.number().int().min(-10000).max(10000).default(0),
  visible: z.boolean().default(true),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(0),
  transform: Transform.default({}),
  width: z.number().min(0).max(16384).optional(),
  height: z.number().min(0).max(16384).optional(),
  opacity: z.number().min(0).max(1).default(1),
  color: hexColor.optional().describe('Canonical text/foreground color (e.g. #F8FAFC).'),
  fill: hexColor.optional().describe('Background fill color for shapes or text box backdrop (NOT text color!).'),
  stroke: hexColor.optional(),
  stroke_width: z.number().min(0).max(200).optional(),
  corner_radius: z.number().min(0).max(1000).optional(),
  blur: z.number().min(0).max(200).optional(),
  shadow: z.object({
    x: z.number().default(0),
    y: z.number().default(12),
    blur: z.number().min(0).default(24),
    color: hexColor.default('rgba(0,0,0,0.45)'),
  }).optional(),
  glow: z.object({
    radius: z.number().min(0).default(16),
    color: hexColor.default('#5EF0D2'),
    intensity: z.number().min(0).max(5).default(0.6),
  }).optional(),
  clip: z.boolean().default(false),
  mask_layer_id: safeId.optional(),
  matte_mode: z.enum(['alpha', 'alpha_inverted', 'luma', 'luma_inverted']).default('alpha'),
  z_depth: z.number().min(-10).max(10).default(0),
  blend_mode: z.enum(BLEND_MODES).default('normal'),
  motion_blur: z.object({ enabled: z.boolean().default(false), shutter_angle: z.number().min(0).max(360).default(180), samples: z.number().int().min(1).max(16).default(4), mode: z.enum(['directional', 'subframe']).default('directional') }).optional(),
  glass: z.object({
    enabled: z.boolean().default(false),
    blur_radius: z.number().min(1).max(60).default(16),
    tint: hexColor.default('rgba(255,255,255,0.10)'),
    border_color: hexColor.default('rgba(255,255,255,0.28)'),
    border_width: z.number().min(0).max(8).default(1.5),
  }).optional(),
  audio_reactive: z.object({
    enabled: z.boolean().default(false),
    track_id: safeId.optional(),
    property: z.enum(['scale', 'opacity', 'y', 'rotation_z', 'glow', 'sheen', 'wave_amp', 'arc_end']).default('scale'),
    band: z.enum(['rms', 'bass', 'mid', 'high', 'beat_pulse']).default('rms'),
    gain: z.number().min(0).max(10).default(1.0),
    smoothing: z.number().min(0).max(0.95).default(0.35),
    min_val: z.number().default(0.0),
    max_val: z.number().default(1.0),
  }).optional(),
  morph_points: z.array(vec2).min(3).max(64).optional(),
  text: z.string().max(4000).optional(),
  text_style: TextStyle.optional(),
  asset_src: z.string().max(2000).optional(),
  asset_version: z.string().max(128).optional(),
  gradient: z.object({
    kind: z.enum(['linear', 'radial']).default('linear'),
    angle: z.number().default(135).describe('Degrees: 0 = left->right, 90 = top->bottom, 180 = right->left (differs from CSS gradient angles).'),
    stops: z.array(z.object({ at: z.number().min(0).max(1), color: hexColor })).min(2).max(12),
  }).optional(),
  shape_kind: z.enum(['rect', 'rounded_rect', 'ellipse', 'line', 'polygon', 'arrow', 'path']).optional(),
  svg_path: z.string().max(8000).optional(),
  object_3d: Object3DSpec.optional(),
  plate_ref: z.object({ plate_id: safeId, cache_key: z.string().max(128).optional(), frame_offset: z.number().int().min(0).default(0) }).optional(),
  trim_path: z.object({
    start: z.number().min(0).max(1).default(0),
    end: z.number().min(0).max(1).default(1),
    offset: z.number().min(-10).max(10).default(0),
    dash_array: z.array(z.number().positive().max(500)).max(16).optional(),
    dash_offset: z.number().min(-2000).max(2000).default(0),
  }).optional(),
  procedural_shape: z.object({
    kind: z.enum(['polygon', 'star', 'ring', 'arc', 'wave', 'grid', 'spectrum_bars', 'radial_spectrum']),
    sides: z.number().int().min(3).max(32).default(6),
    inner_ratio: z.number().min(0.1).max(0.95).default(0.5),
    start_angle_deg: z.number().min(-720).max(720).default(0),
    end_angle_deg: z.number().min(-720).max(720).default(270),
    thickness: z.number().min(1).max(300).default(16),
    wave_amp: z.number().min(0).max(600).default(32),
    wave_freq: z.number().min(0.1).max(24).default(3),
    wave_phase: z.number().min(-1000).max(1000).default(0),
    grid_cols: z.number().int().min(2).max(32).default(6),
    grid_rows: z.number().int().min(2).max(32).default(6),
    bar_count: z.number().int().min(4).max(96).default(24),
    bar_gap: z.number().min(1).max(40).default(8),
    bar_radius: z.number().min(0).max(32).default(6),
    min_bar_height: z.number().min(2).max(120).default(12),
    inner_radius: z.number().min(12).max(800).default(120),
    accent_color: hexColor.optional(),
    mirror: z.boolean().default(false),
  }).optional(),
  safe_margin_clamp: z.boolean().default(false),
  map_geo: z.object({
    bounds: z.object({
      x: z.number().default(0),
      y: z.number().default(0),
      width: z.number().positive(),
      height: z.number().positive(),
    }).optional(),
    lon_range: z.tuple([z.number(), z.number()]).default([56, 78]),
    lat_range: z.tuple([z.number(), z.number()]).default([8, 26]),
    ocean_color_top: hexColor.default('#061522'),
    ocean_color_bottom: hexColor.default('#0C293D'),
    land_color: hexColor.default('#1B2E38'),
    coast_color: hexColor.default('#4C8899'),
    grid_color: hexColor.default('#24475B'),
    glow_color: hexColor.default('#1B5670'),
    border_color: hexColor.optional(),
    border_width: z.number().min(0).max(12).default(2),
    corner_radius: z.number().min(0).max(64).default(0),
    show_grid: z.boolean().default(true),
    show_vignette: z.boolean().default(true),
    grid_step_deg: z.number().min(1).max(30).default(5),
    route_progress: z.number().min(0).max(1).default(1),
    landmasses: z.array(z.object({
      name: z.string().max(120).optional(),
      points: z.array(z.tuple([z.number(), z.number()])).min(3).max(200),
      fill: hexColor.optional(),
      stroke: hexColor.optional(),
      stroke_width: z.number().min(0).max(8).default(2),
    })).max(32).optional(),
    region_labels: z.array(z.object({
      lon: z.number(),
      lat: z.number(),
      text: z.string().max(120),
      color: hexColor.optional(),
      font_size: z.number().int().min(12).max(96).default(26),
      font_weight: z.number().int().min(100).max(900).default(400),
      opacity: z.number().min(0).max(1).default(0.72),
    })).max(32).optional(),
    routes: z.array(z.object({
      name: z.string().max(120).optional(),
      points: z.array(z.tuple([z.number(), z.number()])).min(2).max(200),
      color: hexColor.default('#F5C453'),
      glow_color: hexColor.optional(),
      track_color: hexColor.optional(),
      width: z.number().min(1).max(24).default(5),
      dash_array: z.array(z.number().positive().max(200)).max(8).optional(),
      progress: z.number().min(0).max(1).optional(),
      show_marker: z.boolean().default(true),
      marker_color: hexColor.optional(),
      marker_radius: z.number().min(3).max(36).default(10),
    })).max(16).optional(),
    markers: z.array(z.object({
      lon: z.number(),
      lat: z.number(),
      label: z.string().max(120).optional(),
      color: hexColor.default('#5EF0D2'),
      radius: z.number().min(2).max(24).default(7),
      font_size: z.number().int().min(12).max(72).default(24),
      label_dx: z.number().min(-400).max(400).default(16),
      label_dy: z.number().min(-300).max(300).default(-16),
      label_bg: hexColor.optional(),
      label_color: hexColor.optional(),
    })).max(48).optional(),
  }).optional(),
  motion_trail: z.object({
    samples: z.number().int().min(0).max(12).default(0),
    step_frames: z.number().min(0.25).max(6).default(1),
    decay: z.number().min(0.1).max(0.95).default(0.62),
    tint: hexColor.optional(),
  }).optional(),
  distortion: z.object({
    type: z.enum(['none', 'wave', 'ripple', 'turbulence', 'chromatic']).default('none'),
    amplitude: z.number().min(0).max(60).default(0),
    frequency: z.number().min(0.1).max(20).default(3),
    speed: z.number().min(-10).max(10).default(1),
    center: vec2.optional(),
    chroma_px: z.number().min(0).max(24).default(0),
  }).optional(),
  follow_path_orient: z.boolean().default(false),
  orient_offset_deg: z.number().min(-360).max(360).default(0),
  continuous_across_scenes: z.boolean().default(false),
  particles: z.object({
    count: z.number().int().min(1).max(5000).default(80),
    speed: z.number().min(0).max(50).default(1),
    size: z.number().min(0.5).max(80).default(4),
    color: hexColor.default('#5EF0D2'),
    color_end: hexColor.optional(),
    seed: z.number().int().default(1),
    emitter_shape: z.enum(['full_canvas', 'point', 'line', 'box', 'ring']).default('full_canvas'),
    emitter_pos: vec2.optional(),
    emitter_size: vec2.optional(),
    velocity_range: vec2.optional(),
    angle_range_deg: vec2.optional(),
    gravity: vec2.optional(),
    drag: z.number().min(0).max(1).default(0),
    turbulence: z.number().min(0).max(2).default(0),
    attractor: z.object({
      x: z.number().min(-4000).max(8000),
      y: z.number().min(-4000).max(8000),
      strength: z.number().min(-500).max(500).default(120),
      radius: z.number().min(10).max(4000).default(400),
    }).optional(),
    lifetime_frames: z.number().int().min(5).max(600).default(120),
    size_over_life: vec2.optional(),
    audio_burst_threshold: z.number().min(0).max(1).optional(),
  }).optional(),
  ui_props: z.record(z.any()).optional(), // editable component fields for ui_* layers
  composition_ref: z.object({
    composition_id: safeId,
    time_offset_frames: z.number().int().default(0),
    params: z.record(z.any()).optional().describe('Parameter values interpolated into {{param}} tokens inside the referenced nested_composition.'),
    layer_overrides: z.record(z.record(z.any())).optional().describe('Per-layer-id deep-merge overrides applied to child layers of the instantiated composition.'),
  }).optional(),
  keyframes: z.record(KeyframeTrack).default({}),
  motion_path: MotionPath.optional(),
  procedural: z.array(ProceduralAnim).max(8).optional(),
  sheen: SheenSpec.optional(),
  rich_spans: z.array(RichSpan).max(64).optional(),
  anchor_3d: Anchor3DSpec.optional(),
  route_style: RouteStyleSpec.optional(),
  cursor_fx: CursorFxSpec.optional(),
  paper_texture: PaperTextureSpec.optional(),
  layout_stack: LayoutStackSpec.optional(),
  allow_overlap: z.boolean().default(false),
  exact_box: z.boolean().default(false),
  metadata: z.record(z.any()).optional(),
});

export const Constraint = z.object({
  constraint_id: safeId,
  type: z.enum(['attach_label', 'connect_arrow', 'follow_object', 'maintain_spacing', 'fit_container', 'align_group', 'shared_continuity']),
  source_id: safeId,
  target_id: safeId,
  secondary_target_id: safeId.optional(),
  offset: vec3.optional(),
  spacing: z.number().optional(),
  alignment: z.enum(['left', 'center', 'right', 'top', 'middle', 'bottom']).optional(),
  params: z.record(z.any()).optional(),
});

export const CameraSpec = z.object({
  projection: z.enum(['perspective', 'orthographic']).default('perspective'),
  ortho_scale: z.number().min(0.1).max(100).default(2.8),
  focal_length_mm: z.number().min(12).max(300).optional(),
  sensor_width_mm: z.number().min(10).max(70).default(36),
  fov: z.number().min(5).max(120).default(55),
  zoom: z.number().min(0.1).max(20).default(1),
  pos: vec3.default([0, 1.8, 5]),
  target: vec3.default([0, 0, 0]),
  rotation: vec3.default([0, 0, 0]),
  rig: z.object({
    type: z.enum(['free', 'dolly', 'truck', 'pedestal', 'orbit', 'track_object']).default('free'),
    target_object_id: safeId.optional(),
    orbit_radius: z.number().min(0.5).max(50).default(4.5),
    orbit_speed_deg_s: z.number().min(-180).max(180).default(24),
    orbit_elevation_deg: z.number().min(-70).max(85).default(22),
    dolly_distance: z.number().min(-30).max(30).default(0),
    truck_distance: z.number().min(-30).max(30).default(0),
    pedestal_distance: z.number().min(-30).max(30).default(0),
    start_frame: z.number().int().min(0).optional(),
    end_frame: z.number().int().min(1).optional(),
  }).optional(),
  dof: z.object({
    enabled: z.boolean().default(false),
    focus_distance: z.number().positive().default(5),
    aperture: z.number().min(0.5).max(32).default(2.8),
    strength: z.number().min(0).max(1).default(0.6),
    focus_keys: z.array(z.object({ t: z.number().min(0), focus_distance: z.number().positive(), strength: z.number().min(0).max(1).optional() })).max(64).optional(),
  }).optional(),
  parallax_strength: z.number().min(0).max(2).default(0),
  roll_deg: z.number().min(-180).max(180).default(0),
  handheld_shake: z.object({
    enabled: z.boolean().default(false),
    amplitude_px: z.number().min(0).max(80).default(6),
    frequency_hz: z.number().min(0.1).max(20).default(1.8),
    seed: z.number().int().default(7),
  }).optional(),
  keyframes: z.record(KeyframeTrack).default({}),
});

export const LightingSpec = z.object({
  preset: z.enum(['studio_dark', 'studio_light', 'dawn', 'morning', 'noon', 'sunset', 'night']).default('studio_dark'),
  ambient_intensity: z.number().min(0).max(5).default(0.5),
  key_intensity: z.number().min(0).max(10).default(1.8),
  key_position: vec3.default([4, 6, 4]),
  key_color: vec3.optional(),
  key_keys: z.array(z.object({
    t: z.number().min(0),
    direction: vec3.optional(),
    color: vec3.optional(),
    intensity: z.number().min(0).max(12).optional(),
  })).max(64).optional(),
  fill_color: vec3.optional(),
  fill_intensity: z.number().min(0).max(10).default(0.45),
  rim_color: vec3.optional(),
  rim_intensity: z.number().min(0).max(10).default(0.8),
  shadows: z.boolean().default(true),
  ao: z.boolean().default(true),
  reflections: z.boolean().default(true),
});

export const TransitionSpec = z.object({
  type: z.enum(TRANSITION_TYPES).default('none'),
  duration_frames: z.number().int().min(0).max(300).default(0),
  easing: EasingSpec.optional(),
  shared_object_ids: z.array(safeId).max(20).optional(),
  mask_direction: z.enum(['left', 'right', 'up', 'down', 'radial']).optional(),
  arc_px: z.number().min(-600).max(600).default(-90),
});

export const SceneV5 = z.object({
  scene_id: safeId,
  name: z.string().max(120).optional(),
  duration_frames: z.number().int().min(1).max(72000),
  in_frame: z.number().int().min(0).default(0),
  out_frame: z.number().int().min(1).optional(),
  handle_in_frames: z.number().int().min(0).max(300).default(0),
  handle_out_frames: z.number().int().min(0).max(300).default(0),
  playback_rate: z.number().min(0.1).max(16).default(1),
  reverse: z.boolean().default(false),
  time_remap: z.array(z.object({ output_frame: z.number().int().min(0), source_frame: z.number().min(0) })).max(64).optional(),
  renderer: z.enum(RENDERER_TYPES).default('2d'),
  background_color: hexColor.default('#06121F'),
  camera: CameraSpec.default({}),
  lighting: LightingSpec.optional(),
  post_grade: PostGradeSpec.optional(),
  strict_layout_qc: z.boolean().default(false),
  transition_in: TransitionSpec.default({ type: 'none', duration_frames: 0 }),
  transition_out: TransitionSpec.default({ type: 'none', duration_frames: 0 }),
  layers: z.array(Layer).max(200).default([]),
  constraints: z.array(Constraint).max(100).default([]),
  metadata: z.record(z.any()).optional(),
});

export const AudioTrack = z.object({
  track_id: safeId,
  kind: z.enum(['voiceover', 'music', 'sfx']),
  asset_src: z.string().max(2000).optional(),
  asset_version: z.string().max(128).optional(),
  tts_text: z.string().max(4000).optional(),
  voice_id: z.string().max(80).optional(),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  in_frame: z.number().int().min(0).default(0),
  out_frame: z.number().int().min(0).optional(),
  volume: z.number().min(0).max(2).default(1),
  volume_keyframes: KeyframeTrack.optional(),
  fade_in_frames: z.number().int().min(0).max(600).default(0),
  fade_out_frames: z.number().int().min(0).max(600).default(0),
  crossfade_frames: z.number().int().min(0).max(600).default(0),
  crossfade_from: safeId.optional(),
  bus_id: safeId.optional(),
  pan: z.number().min(-1).max(1).default(0),
  pan_keyframes: KeyframeTrack.optional(),
  highpass_hz: z.number().min(20).max(12000).optional(),
  lowpass_hz: z.number().min(80).max(22000).optional(),
  pitch_semitones: z.number().min(-12).max(12).default(0),
  playback_rate: z.number().min(0.25).max(4).default(1),
  reverse: z.boolean().default(false),
  duck_under: z.array(safeId).max(10).optional().describe('Track IDs to duck under. Omit on kind=music tracks to auto-duck under all voiceover tracks; pass [] to explicitly disable ducking.'),
  auto_duck_voiceover: z.boolean().default(true).describe('When true (default) on kind=music tracks and duck_under is omitted, automatically ducks under all voiceover tracks.'),
  duck_db: z.number().min(-40).max(0).default(-11),
  duck_attack_ms: z.number().min(5).max(500).default(35),
  duck_release_ms: z.number().min(50).max(2000).default(420),
  duck_lookahead_ms: z.number().min(0).max(300).default(80),
  tts_rate: z.string().regex(/^[+-]\d{1,2}%$/).default('+0%'),
  sync_to_beats: z.boolean().default(false),
  loop: z.boolean().default(false),
  normalize_lufs: z.number().min(-40).max(-5).default(-16),
  word_timestamps: z.array(z.object({ word: z.string(), start_frame: z.number().int().min(0), end_frame: z.number().int().min(0) })).max(5000).optional(),
  sentence_timestamps: z.array(z.object({ text: z.string(), start_frame: z.number().int().min(0), end_frame: z.number().int().min(0) })).max(1000).optional(),
  beat_frames: z.array(z.number().int().min(0)).max(5000).optional(),
});

export const TimelineMarker = z.object({
  marker_id: safeId,
  kind: z.enum(['timeline', 'narration', 'beat', 'chapter', 'cue']),
  frame: z.number().int().min(0),
  label: z.string().max(120),
});

export const NestedComposition = z.object({
  composition_id: safeId,
  name: z.string().max(120).optional(),
  width: z.number().int().min(64).max(7680),
  height: z.number().int().min(64).max(4320),
  duration_frames: z.number().int().min(1).max(72000),
  params_schema: z.record(z.any()).optional().describe('Optional parameter definitions/defaults (e.g. { value: { type: "number", default: 50 }, label: { default: "LABEL" }, color: { default: "#38BDF8" } }).'),
  layers: z.array(Layer).max(200).default([]),
});

export const TimelineV5 = z.object({
  schema_version: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  title: z.string().min(1).max(160),
  description: z.string().max(1000).optional(),
  fps: z.number().int().min(1).max(120).default(30),
  width: z.number().int().min(64).max(7680).default(1920),
  height: z.number().int().min(64).max(7680).default(1080),
  aspect_preset: z.enum(['16:9', '9:16', '1:1', '4:5', 'custom']).default('16:9'),
  seed: z.number().int().default(42),
  color_space: z.enum(['srgb', 'rec709', 'p3']).default('rec709'),
  background_color: hexColor.default('#06121F'),
  language: z.enum(['en', 'hi', 'mr']).default('en'),
  supersample: z.union([z.literal(1), z.literal(2)]).default(1),
  segment_frames: z.number().int().min(15).max(600).default(60),
  budgets: z.object({
    max_frames: z.number().int().min(1).max(360000).default(18000),
    max_layers_per_scene: z.number().int().min(1).max(500).default(120),
    max_pixels: z.number().int().min(4096).max(33177600).default(8294400),
    max_polish_passes: z.number().int().min(0).max(5).default(2),
  }).default({}),
  master_audio: z.object({
    normalize_lufs: z.number().min(-35).max(-8).default(-16),
    true_peak_db: z.number().min(-6).max(-0.5).default(-1.5),
    lra: z.number().min(1).max(20).default(11),
    two_pass_loudnorm: z.boolean().default(true),
    sample_rate: z.number().int().min(16000).max(96000).default(48000),
  }).optional(),
  markers: z.array(TimelineMarker).max(1000).default([]),
  audio_tracks: z.array(AudioTrack).max(64).default([]),
  persistent_layers: z.array(Layer).max(32).default([]),
  nested_compositions: z.array(NestedComposition).max(32).default([]),
  scenes: z.array(SceneV5).min(1).max(120),
  creative_direction: z.object({
    storyboard_id: z.string().max(80).nullable().optional(),
    creative_direction_id: z.string().max(80).optional(),
    preset_starting_point: z.string().max(80).nullable().optional(),
    target_audience: z.string().max(240).optional(),
    tone: z.string().max(120).optional(),
    motion_language: z.string().max(80).optional(),
    lighting_mood: z.string().max(160).optional(),
    continuity_rules: z.array(z.string().max(300)).max(32).optional(),
    reference_profile_attached: z.boolean().optional(),
  }).optional(),
  metadata: z.record(z.any()).optional(),
});


export const ANIMATABLE_KEYFRAME_PROPERTIES = {
  common: [
    'transform.x', 'transform.y', 'transform.z',
    'transform.scale_x', 'transform.scale_y',
    'transform.rotation_x', 'transform.rotation_y', 'transform.rotation_z',
    'transform.perspective_px',
    'x', 'y', 'z', 'scale_x', 'scale_y',
    'rotation_x', 'rotation_y', 'rotation_z', 'perspective_px',
    'opacity', 'width', 'height', 'sheen.position',
  ],
  by_layer_type: {
    text: ['font_size', 'letter_spacing', 'line_height', 'text_path_offset', 'morph_progress', 'shape_transition_progress'],
    rich_text: ['font_size', 'letter_spacing', 'line_height', 'text_path_offset', 'morph_progress', 'shape_transition_progress'],
    caption: ['font_size', 'letter_spacing', 'line_height'],
    gradient: ['gradient_angle', 'gradient_shift'],
    shape: ['trim_start', 'trim_end', 'trim_offset', 'trim_path.start', 'trim_path.end', 'trim_path.offset', 'arc_end', 'wave_phase', 'morph_progress'],
    vector_path: ['stroke_progress', 'trim_start', 'trim_end', 'trim_offset', 'dash_offset', 'trim_path.start', 'trim_path.end', 'trim_path.offset', 'trim_path.dash_offset', 'route_progress', 'route_style.marker_progress', 'route_style.dash_offset', 'morph_progress'],
    svg_graphic: ['stroke_progress', 'trim_start', 'trim_end', 'trim_offset', 'dash_offset', 'trim_path.start', 'trim_path.end', 'trim_path.offset', 'trim_path.dash_offset'],
    map_geo: ['route_progress', 'route_style.marker_progress', 'route_style.dash_offset'],
    ui_progress: ['progress', 'value'],
    ui_chart: ['progress', 'value'],
    ui_connector: ['progress', 'trim_end', 'trim_path.end'],
    ui_cursor: ['cursor_fx.selection_progress'],
    ui_research_panel: ['strikethrough_progress'],
    ui_browser_window: ['strikethrough_progress'],
    ui_email_composer: ['strikethrough_progress'],
    ui_dashboard: ['strikethrough_progress'],
    ui_notification: ['strikethrough_progress'],
    ui_contact_card: ['strikethrough_progress'],
    image: ['morph_progress'],
    video: [],
    composition_ref: [],
    particles: [],
  },
  camera: ['pos', 'target', 'rotation', 'x', 'y', 'z', 'zoom', 'fov', 'roll_deg', 'focal_length_mm', 'dof_focus', 'dof_aperture'],
  aliases: {
    'trim_path.start': 'trim_start',
    'trim_path.end': 'trim_end',
    'trim_path.offset': 'trim_offset',
    'trim_path.dash_offset': 'dash_offset',
    'x': 'transform.x',
    'y': 'transform.y',
    'z': 'transform.z',
    'scale_x': 'transform.scale_x',
    'scale_y': 'transform.scale_y',
    'rotation_x': 'transform.rotation_x',
    'rotation_y': 'transform.rotation_y',
    'rotation_z': 'transform.rotation_z',
    'perspective_px': 'transform.perspective_px',
  },
  patterns: ['rich_span.<span_id>'],
  all_layer_keys: [
    'transform.x', 'transform.y', 'transform.z',
    'transform.scale_x', 'transform.scale_y',
    'transform.rotation_x', 'transform.rotation_y', 'transform.rotation_z',
    'transform.perspective_px',
    'x', 'y', 'z', 'scale_x', 'scale_y',
    'rotation_x', 'rotation_y', 'rotation_z', 'perspective_px',
    'opacity', 'width', 'height', 'sheen.position',
    'font_size', 'letter_spacing', 'line_height', 'text_path_offset',
    'morph_progress', 'shape_transition_progress',
    'gradient_angle', 'gradient_shift',
    'trim_start', 'trim_end', 'trim_offset', 'dash_offset',
    'trim_path.start', 'trim_path.end', 'trim_path.offset', 'trim_path.dash_offset',
    'arc_end', 'wave_phase', 'stroke_progress',
    'route_progress', 'route_style.marker_progress', 'route_style.dash_offset',
    'progress', 'value', 'strikethrough_progress', 'cursor_fx.selection_progress',
  ],
};

export const COORDINATE_AND_TIMING_RULES = {
  layer_position: 'transform.x and transform.y are the TOP-LEFT pixel coordinates of the layer bounding box. (0, 0) is top-left of canvas.',
  pivot_vs_anchor: 'Scale and rotation use pivot_x / pivot_y (normalized 0..1 within layer box), NOT anchor_x / anchor_y.',
  keyframe_timebase: 'Keyframe frame values are SCENE-RELATIVE integers (0 = first frame of scene), NOT layer-relative (layer.start_frame).',
  keyframe_loops: 'Supported track loop modes: "none" (clamp), "cycle" (repeat from first keyframe), "pingpong" / "ping_pong" (alternate forward/backward).',
  motion_path_coords: 'motion_path.points are [x, y, z] TOP-LEFT positions of the layer bounding box.',
  motion_path_default_easing: '{ type: "ease_in_out" } (cubic ease-in-out) when motion_path.easing is omitted.',
  audio_ducking: 'Music tracks (kind: "music") automatically duck under all voiceover tracks by default. Pass duck_under: [] or auto_duck_voiceover: false to disable.',
};

export const AUDIO_SFX_PRESETS = [
  { src: 'synth:whoosh', description: 'Balanced bandpassed pink-noise transition whoosh' },
  { src: 'synth:whoosh_up', description: 'Rising pink-noise sweep whoosh' },
  { src: 'synth:whoosh_down', description: 'Falling filtered pink-noise whoosh' },
  { src: 'synth:send_swoosh', description: 'Crisp UI send/dismiss swoosh' },
  { src: 'synth:tick', description: 'Crisp 2.2 kHz mechanical/meter tick' },
  { src: 'synth:type_tick', description: 'Soft keyboard typing tick' },
  { src: 'synth:click', description: 'Sharp UI button click' },
  { src: 'synth:beep', description: 'Clean 1.48 kHz instrument/ultrasonic confirmation beep' },
  { src: 'synth:sonar_ping', description: 'Maritime/ultrasonic 1.12 kHz sonar ping with decay tail' },
  { src: 'synth:water_hiss', description: 'Pressurized water spray / hose test hiss (pink noise bandpass)' },
  { src: 'synth:chime', description: 'Warm dual-tone confirmation chime' },
  { src: 'synth:pop', description: 'Playful UI bubble pop' },
  { src: 'synth:ui_select', description: 'Selection highlight confirmation tone' },
  { src: 'synth:riser', description: 'Tension-building harmonic riser' },
  { src: 'synth:impact', description: 'Sub-bass thump impact hit' },
  { src: 'synth:mech_hum', description: 'Low industrial/machinery hum bed' },
  { src: 'synth:pad', description: 'Simple sustained chord pad' },
];

export const AUDIO_MUSIC_BEDS = [
  { src: 'bed:ambient_maritime', mood: 'maritime/technical', bpm_hint: 84, description: 'Warm low-register ocean chord pad with subtle slow swell' },
  { src: 'bed:tech_pulse', mood: 'SaaS/engineering', bpm_hint: 116, description: 'Modern clean pulse with soft harmonic triad shimmer' },
  { src: 'bed:documentary_warm', mood: 'documentary/explainer', bpm_hint: 90, description: 'Gentle warm documentary harmonic bed' },
  { src: 'bed:calm_corporate', mood: 'corporate/training', bpm_hint: 105, description: 'Bright neutral explainer underscore' },
  { src: 'bed:tension_underscore', mood: 'inspection/alert', bpm_hint: 96, description: 'Subtle low investigative pulse' },
  { src: 'synth:ambient_bed', mood: 'ambient/120bpm', bpm_hint: 120, description: 'Legacy warm 120 BPM ambient chord bed' },
];

export const REUSABLE_COMPONENT_EXAMPLES = {
  gauge: {
    nested_composition: {
      composition_id: 'gauge_comp',
      name: 'Parameterised Arc Gauge',
      width: 320,
      height: 320,
      duration_frames: 180,
      params_schema: {
        value: { type: 'number', default: 50, description: '0..100 numeric reading' },
        arc_deg: { type: 'number', default: 180, description: 'Arc end angle in degrees (value * 3.6)' },
        label: { type: 'string', default: 'PRESSURE' },
        color: { type: 'string', default: '#38BDF8' },
      },
      layers: [
        { layer_id: 'bg_ring', type: 'shape', z_index: 1, start_frame: 0, end_frame: 180, width: 280, height: 280, transform: { x: 20, y: 20 }, fill: 'rgba(15,23,42,0.75)', procedural_shape: { kind: 'ring', thickness: 22, start_angle_deg: 0, end_angle_deg: 360 } },
        { layer_id: 'val_arc', type: 'shape', z_index: 2, start_frame: 0, end_frame: 180, width: 280, height: 280, transform: { x: 20, y: 20 }, fill: '{{color}}', stroke: '{{color}}', stroke_width: 22, procedural_shape: { kind: 'arc', thickness: 22, start_angle_deg: -90, end_angle_deg: '{{arc_deg}}' } },
        { layer_id: 'val_txt', type: 'text', z_index: 3, start_frame: 0, end_frame: 180, width: 280, height: 80, transform: { x: 20, y: 112 }, text: '{{value}}%', color: '#F8FAFC', text_style: { font_size: 56, font_weight: 700, align: 'center' } },
        { layer_id: 'lbl_txt', type: 'text', z_index: 3, start_frame: 0, end_frame: 180, width: 280, height: 48, transform: { x: 20, y: 186 }, text: '{{label}}', color: '{{color}}', text_style: { font_size: 22, font_weight: 600, align: 'center' } },
      ],
    },
    usage_layer: {
      layer_id: 'gauge_port',
      type: 'composition_ref',
      z_index: 5,
      start_frame: 0,
      end_frame: 90,
      width: 320,
      height: 320,
      transform: { x: 180, y: 340 },
      composition_ref: { composition_id: 'gauge_comp', params: { value: 28, arc_deg: 100.8, label: 'PORT JOINT', color: '#38BDF8' } },
    },
  },
  ripple_emitter: {
    layer_id: 'pulse_ring',
    type: 'shape',
    width: 140,
    height: 140,
    transform: { x: 890, y: 470, pivot_x: 0.5, pivot_y: 0.5 },
    fill: 'rgba(0,0,0,0)',
    stroke: '#38BDF8',
    stroke_width: 6,
    shape_kind: 'ellipse',
    keyframes: {
      scale_x: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.6 }, { frame: 30, value: 2.2, easing: { type: 'ease_out' } }] },
      scale_y: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.6 }, { frame: 30, value: 2.2, easing: { type: 'ease_out' } }] },
      opacity: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.95 }, { frame: 30, value: 0.0, easing: { type: 'ease_out' } }] },
    },
  },
  label_tag_with_leader: {
    nested_composition: {
      composition_id: 'label_tag_comp',
      width: 420,
      height: 100,
      duration_frames: 180,
      params_schema: { text: { default: 'CHECK JOINT' }, accent: { default: '#F59E0B' } },
      layers: [
        { layer_id: 'dot', type: 'shape', shape_kind: 'ellipse', width: 16, height: 16, transform: { x: 0, y: 42 }, fill: '{{accent}}' },
        { layer_id: 'leader', type: 'shape', shape_kind: 'line', width: 70, height: 4, transform: { x: 16, y: 48 }, stroke: '{{accent}}', stroke_width: 3 },
        { layer_id: 'pill', type: 'shape', shape_kind: 'rounded_rect', corner_radius: 12, width: 320, height: 56, transform: { x: 86, y: 22 }, fill: 'rgba(6,12,24,0.88)', stroke: '{{accent}}', stroke_width: 2 },
        { layer_id: 'lbl', type: 'text', width: 300, height: 40, transform: { x: 96, y: 31 }, text: '{{text}}', text_style: { font_size: 24, font_weight: 700, color: '#FFFFFF', align: 'center' } },
      ],
    },
  },
};

const LAYER_SECTION_PROPS = {
  text: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'text', 'text_style', 'rich_spans', 'keyframes', 'shadow', 'glow'],
  rich_text: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'text', 'text_style', 'rich_spans', 'keyframes'],
  image: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'asset_src', 'asset_version', 'corner_radius', 'blend_mode', 'keyframes', 'mask_layer_id'],
  video: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'asset_src', 'corner_radius', 'blend_mode', 'keyframes'],
  gradient: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'gradient', 'blend_mode', 'keyframes'],
  shape: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'opacity', 'shape_kind', 'fill', 'stroke', 'stroke_width', 'corner_radius', 'procedural_shape', 'trim_path', 'keyframes'],
  vector_path: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'stroke', 'stroke_width', 'svg_path', 'trim_path', 'route_style', 'keyframes'],
  particles: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'particles', 'opacity', 'blend_mode'],
  object_3d: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'object_3d', 'transform'],
  composition_ref: ['layer_id', 'type', 'z_index', 'start_frame', 'end_frame', 'width', 'height', 'transform', 'composition_ref', 'opacity'],
};

const AVAILABLE_SCHEMA_SECTIONS = [
  'index', 'full', 'rules', 'limits', 'assets', 'audio', 'camera', 'post_grade',
  'keyframes', 'transitions', 'nested_compositions', 'components',
  'layer:text', 'layer:image', 'layer:video', 'layer:gradient', 'layer:shape',
  'layer:vector_path', 'layer:particles', 'layer:object_3d', 'layer:composition_ref',
];

export function getTimelineSchemaPayload(capabilities = {}, { section = null } = {}) {
  const sec = section ? String(section).trim().toLowerCase() : 'index';
  const fullCaps = {
      scene_preview_isolated: true,
      scene_preview_isolated: true,
      scene_preview_in_context: true,
      strict_renderer: true,
      frame_based_timeline: true,
      json_patch_proposals: true,
      shared_object_continuity: true,
      plate_3d_caching: true,
      feedback_loop_max_passes: 2,
      colab_gpu_rendering: false,
      blender_rendering: false,
      gpu_3d_tilt: true,
      parallax_2_5d: true,
      film_post_grade: true,
      cube_lut: true,
      inline_rich_spans: true,
      cursor_choreography: true,
      auto_layout: true,
      svg_route_animation: true,
      multiband_fft_audio: true,
      beat_detection: true,
      socket_3d_projection: true,
      explode_view: true,
      mechanical_constraints: true,
      layout_contrast_validator: true,
      audio_two_pass_loudnorm: true,
      audio_crossfade: true,
      audio_stereo_pan: true,
      audio_lookahead_ducking: true,
      audio_procedural_sfx: true,
      audio_bpm_analysis: true,
      audio_only_remux_fastpath: true,
      portable_tts_bundling: true,
      persistent_cross_scene_layers: true,
      shared_object_arc_transition: true,
      velocity_continuous_spring: true,
      track_matte_modes: true,
      auto_fit_text: true,
      cursor_selection_gated_ghost: true,
      phrase_anchor_shared_flight: true,
      atomic_phrase_handoff: true,
      frame_by_frame_collision_audit: true,
      blank_transition_gap_audit: true,
      ai_creative_director_storyboard: true,
      vector_trim_path: true,
      procedural_shapes: true,
      particle_emitters_attractors: true,
      motion_trails: true,
      animated_gradients: true,
      bounded_distortion_fx: true,
      follow_path_orient: true,
      grapheme_safe_devanagari: true,
      masked_text_reveals: true,
      curved_text_path: true,
      line_mask_typography: true,
      camera_rigs_3d: true,
      orthographic_3d_projection: true,
      focal_length_camera_3d: true,
      dof_rack_focus_3d: true,
      three_point_animated_lighting_3d: true,
      gltf_glb_loader_3d: true,
      animated_cross_section_3d: true,
      animated_material_keys_3d: true,
      mixed_script_font_fallback: true,
      geographic_map_layer: true,
      text_backdrop_scrim: true,
      multiband_fft_spectrum_8band: true,
      pixel_visual_audit: true,
      safe_margin_auto_layout: true,
      gpu_motion_trails: true,
      ...capabilities,
    };

  if (sec === 'full') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(TimelineV5, { name: 'TimelineV5', $refStrategy: 'none' }),
      coordinate_and_timing_rules: COORDINATE_AND_TIMING_RULES,
      animatable_properties: ANIMATABLE_KEYFRAME_PROPERTIES,
      audio_presets: { sfx: AUDIO_SFX_PRESETS, music_beds: AUDIO_MUSIC_BEDS, default_ducking_under_voiceover: true },
      component_examples: REUSABLE_COMPONENT_EXAMPLES,
      limits: LIMITS_TABLE,
      assets: ASSET_SYSTEM_DOCS,
      capabilities: fullCaps,
    };
  }
  if (sec === 'index') {
    return {
      schema_version: SCHEMA_VERSION,
      usage_hint: 'Pass section="<name>" to fetch only what you need (keeps context tiny). Pass section="full" for the complete 500 KB JSON schema.',
      available_sections: AVAILABLE_SCHEMA_SECTIONS,
      limits: LIMITS_TABLE,
      coordinate_and_timing_rules: COORDINATE_AND_TIMING_RULES,
      layer_types: LAYER_TYPES,
      easings: EASING_TYPES,
      renderers: RENDERER_TYPES,
      transitions: TRANSITION_TYPES,
      blend_modes: BLEND_MODES,
      capabilities: fullCaps,
    };
  }
  if (sec === 'rules') {
    return { schema_version: SCHEMA_VERSION, coordinate_and_timing_rules: COORDINATE_AND_TIMING_RULES, limits: LIMITS_TABLE, assets: ASSET_SYSTEM_DOCS };
  }
  if (sec === 'limits') {
    return { schema_version: SCHEMA_VERSION, limits: LIMITS_TABLE };
  }
  if (sec === 'assets') {
    return { schema_version: SCHEMA_VERSION, assets: ASSET_SYSTEM_DOCS };
  }
  if (sec === 'audio' || sec === 'audio_presets') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(AudioTrack, { name: 'AudioTrack', $refStrategy: 'none' }),
      audio_presets: { sfx: AUDIO_SFX_PRESETS, music_beds: AUDIO_MUSIC_BEDS, default_ducking_under_voiceover: true },
      recommended_music_volume_under_vo: '0.08 - 0.10 (max 0.12 before MUSIC_TOO_LOUD_UNDER_VO warning)',
    };
  }
  if (sec === 'camera') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(SceneV5.shape.camera, { name: 'CameraV5', $refStrategy: 'none' }),
      animatable_camera_keys: ANIMATABLE_KEYFRAME_PROPERTIES.camera,
      note: 'For 3D scenes, set renderer: "3d_moderngl" and animate camera.keyframes.pos / target / fov / roll_deg.',
    };
  }
  if (sec === 'post_grade') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(SceneV5.shape.post_grade, { name: 'PostGradeV5', $refStrategy: 'none' }),
    };
  }
  if (sec === 'keyframes') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(KeyframeTrack, { name: 'KeyframeTrack', $refStrategy: 'none' }),
      animatable_properties: ANIMATABLE_KEYFRAME_PROPERTIES,
    };
  }
  if (sec === 'transitions') {
    return {
      schema_version: SCHEMA_VERSION,
      transitions: TRANSITION_TYPES,
      schema: zodToJsonSchema(SceneV5.shape.transition_in, { name: 'TransitionV5', $refStrategy: 'none' }),
    };
  }
  if (sec === 'nested_compositions' || sec === 'components') {
    return {
      schema_version: SCHEMA_VERSION,
      schema: zodToJsonSchema(NestedComposition, { name: 'NestedComposition', $refStrategy: 'none' }),
      component_examples: REUSABLE_COMPONENT_EXAMPLES,
    };
  }
  if (sec.startsWith('layer:')) {
    const ltype = sec.slice(6);
    const fullLayer = zodToJsonSchema(Layer, { name: 'LayerV5', $refStrategy: 'none' });
    const allProps = fullLayer?.definitions?.LayerV5?.properties || fullLayer?.properties || {};
    const wanted = LAYER_SECTION_PROPS[ltype] || Object.keys(allProps).slice(0, 20);
    const filtered = {};
    for (const k of wanted) {
      if (allProps[k] !== undefined) filtered[k] = allProps[k];
    }
    return {
      schema_version: SCHEMA_VERSION,
      section: sec,
      layer_type: ltype,
      properties: filtered,
      animatable_keys: [...ANIMATABLE_KEYFRAME_PROPERTIES.common, ...(ANIMATABLE_KEYFRAME_PROPERTIES.by_layer_type[ltype] || [])],
      tip: ltype === 'object_3d'
        ? 'Use renderer: "3d_moderngl" on the scene. Supported shapes: box, rounded_box, cylinder, sphere, torus, cone, dome, capsule, spur_gear, impeller, volute, or mesh_asset (.glb/.gltf/.obj). See get_recipes({ recipe: "scene_3d_cross_section" }).'
        : 'See get_recipes() for copy-paste examples.',
    };
  }
  return {
    error: `Unknown section '${sec}'`,
    available_sections: AVAILABLE_SCHEMA_SECTIONS,
  };
}

function stableHash(s, len = 10) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, len);
}

/** Upgraded legacy-to-V5 compiler, responsive layout engine, and proportional preview scaler. */
export {
  importLegacyProjectToV5,
  compileLegacyProjectToV5,
  scaleTimelineResolution,
} from './legacy_to_v5.js';
