// Video Studio V5 — AI Developer Experience Module:
// Single source of truth for start_here routing guide, LIMITS_TABLE, get_recipes (11 recipes + 3 full 30-45s examples),
// MCP documentation resources (studio://docs/*), and MCP prompt (build_v5_video).

export const LIMITS_TABLE = {
  catalog_max_scenes: 60,
  v5_max_scenes: 120,
  v5_max_layers_per_scene: 120,
  v5_max_layers_budget_cap: 500,
  v5_max_frames_default: 18000,
  v5_max_frames_hard_cap: 360000,
  v5_max_audio_tracks: 64,
  v5_max_nested_compositions: 32,
  upload_max_media_bytes_v5: 52428800,
  upload_max_library_media_bytes: 300000000,
  upload_max_timeline_json_prod_bytes: 2097152,
  upload_max_timeline_json_staging_bytes: 5242880,
  v5_register_json_max_bytes: 15728640,
  render_still_max_frames: 6,
  render_still_scales: [0.5, 1],
  supported_gpus: ['T4', 'L4', 'A100', 'H100'],
  default_gpu: 'T4',
  music_volume_max_under_voiceover: 0.12,
};

export const ASSET_SYSTEM_DOCS = {
  rule: 'ONE asset system: put bare Studio library filenames directly in asset_src (e.g. "HC_VO05-01_02_co-ultrasonic-proof.jpg" or "HC_CLIP_hose-test.mp4"). They auto-register per owner (SHA-256 deduplicated) on first render use. You do NOT need to call register_asset for library files.',
  discovery_tool: 'get_asset_catalog({ include_library: true })',
  upload_routes: {
    media_or_json_library: 'POST /api/assets?name=<filename> (images, video, audio up to 300 MB; .json up to 2 MB on prod / 5 MB on staging)',
    v5_base64_or_library: 'register_asset({ name, content_base64 | library_filename, kind? }) (up to 50 MB media, 15 MB .json)',
  },
  supported_extensions: {
    images: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
    video: ['.mp4', '.mov', '.webm', '.mkv'],
    audio: ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac'],
    vector: ['.svg'],
    fonts: ['.ttf', '.otf', '.woff2'],
    luts: ['.cube'],
    models_3d: ['.glb', '.gltf', '.obj'],
    timelines: ['.json'],
  },
  procedural_audio_prefixes: {
    sfx: 'synth:* (e.g. synth:beep, synth:whoosh, synth:tick, synth:water_hiss, synth:sonar_ping, synth:chime, synth:impact)',
    music_beds: 'bed:* (e.g. bed:ambient_maritime, bed:tech_pulse, bed:documentary_warm, bed:calm_corporate, bed:tension_underscore)',
  },
};

export function getStartHereGuide() {
  return {
    recommended_default: 'V5',
    summary: 'Start here. Use V5 for any custom design, motion graphics, 3D scene, or multi-chapter video. Only use LEGACY Catalog tools for fast template slideshows.',
    routing_table: [
      {
        use_case: 'Quick template slideshow (LEGACY)',
        max_scenes: LIMITS_TABLE.catalog_max_scenes,
        tools: ['studio_catalog', 'create_project', 'update_scene', 'render', 'get_project'],
      },
      {
        use_case: 'Designed 2D / motion graphics / 3D video (V5 — recommended)',
        max_scenes: LIMITS_TABLE.v5_max_scenes,
        workflow: [
          '1. start_here (this guide) + get_asset_catalog({ include_library: true })',
          '2. get_timeline_schema({ section: "index" | "layer:text" | "layer:object_3d" | "audio" | "camera" | "post_grade" })',
          '3. get_recipes({ recipe: "..." }) or get_recipes({ example: "documentary_explainer" | "technical_3d_explainer" | "social_reel" })',
          '4. validate_timeline({ timeline }) — read every warning.fix_hint before rendering!',
          '5. create_project_v5({ timeline }) (returns compact response; pass verbose: true for full spec)',
          '6. render_still_v5({ project_id, scene_id, frames: [0, mid, last], scale: 0.5 }) — fast 2D visual check (~1-3s, no GPU)',
          '7. render_project_v5({ project_id, mode: "preview", gpu: "T4", request_id }) — poll get_render_result until status is "ready"|"failed"|"cancelled"|"timed_out"',
          '8. inspect_frame / inspect_frame_range on the finished job_id',
        ],
      },
      {
        use_case: 'Single-scene fix (fast iteration)',
        tools: ['get_scene', 'replace_scene_v5 (saves directly)', 'render_still_v5 (2D check)', 'render_project_v5({ project_id, scene_ids: [scene_id], mode: "preview", request_id })'],
        alternative_patch_flow: ['propose_scene_edit', 'apply_scene_edit'],
      },
      {
        use_case: 'Long videos (>100 KB JSON / chapters)',
        tools: [
          'Upload JSON via POST /api/assets?name=chapter.json (or register_asset kind="timeline_json")',
          'create_project_v5_from_asset({ timeline_asset })',
          'append_scenes_v5({ project_id, expected_revision, scenes: [...] })',
          'Render each chapter -> concat_renders_v5({ job_ids: [...] }) -> issue_result_link({ job_id, artifact_id })',
        ],
      },
      {
        use_case: '3D scene (two boxes, mechanical kit, GLB/OBJ, cross-section)',
        tools: ['get_recipes({ recipe: "scene_3d_cross_section" })', 'get_timeline_schema({ section: "layer:object_3d" })', 'render_project_v5({ project_id, scene_ids: [scene_id], mode: "preview", gpu: "T4", request_id })', 'inspect_frame'],
        note: 'render_still_v5 refuses 3D scenes (never fakes 3D with 2D). Use a short single-scene T4 preview (~35-45s) and inspect_frame.',
      },
      {
        use_case: 'Assets & audio',
        tools: ['get_asset_catalog', 'register_asset', 'get_timeline_schema({ section: "audio" })'],
        rule: ASSET_SYSTEM_DOCS.rule,
      },
      {
        use_case: 'Approvals, finals & public posting',
        rules: [
          'Owner MCP identity can directly run apply_scene_edit, replace_project_timeline, rollback_project, resume_render, append_scenes_v5, replace_scene_v5, and full-timeline previews.',
          'If any action returns APPROVAL_REQUIRED, call request_approval({ project_id, action, ... }) for a private one-click approval_url.',
          'render_project_v5 with mode="final" (1080p, T4, no auto-retry) is allowed ONLY on explicit owner request.',
          'render_business_reel triggers PUBLIC POSTING — call ONLY when the owner explicitly asks for a business reel.',
        ],
      },
    ],
    critical_v5_rules: [
      'transform.x / y are TOP-LEFT pixel coordinates (0,0 = top-left canvas).',
      'Text color is top-level layer.color (text_style.color is also accepted as an alias). layer.fill on text is the BACKGROUND box fill, NOT text color. Shapes use shape_kind (not shape).',
      'Scale and rotation use pivot_x / pivot_y (0..1), NOT anchor_x / anchor_y.',
      'Keyframe frame values are SCENE-RELATIVE (0 = first frame of scene), NOT layer-relative.',
      'Keep music volume <= 0.12 (0.08-0.10 recommended) whenever voiceover is present; auto-ducking is ON by default.',
      'Gradient stops support rgba(...), rgb(...), #RRGGBBAA, and transparent (alpha-blended over layers below).',
      'For 3D scenes, set renderer: "3d_moderngl" and use object_3d.shape ("box", "rounded_box", "cylinder", "sphere", "torus", "cone", etc.) with camera.pos/target/keyframes.',
      'Always use render_still_v5 for 2D layout checks BEFORE dispatching a Colab GPU job.',
    ],
    limits: LIMITS_TABLE,
    assets: ASSET_SYSTEM_DOCS,
    resources: ['studio://docs/start', 'studio://docs/v5-rules', 'studio://docs/recipes'],
    prompt: 'build_v5_video',
  };
}

export const RECIPES = {
  title_card: {
    description: '16:9 full-bleed photo with smooth left-to-right gradient scrim, accent bar, kicker, bold title, and subtitle.',
    scene_fragment: {
      scene_id: 'title_card',
      duration_frames: 120,
      renderer: '2d',
      layers: [
        {
          layer_id: 'bg_photo', type: 'image', z_index: 0, start_frame: 0, end_frame: 120,
          width: 1920, height: 1080, transform: { x: 0, y: 0, pivot_x: 0.5, pivot_y: 0.5 },
          asset_src: 'HC_VO05-01_02_co-ultrasonic-proof.jpg',
          keyframes: {
            scale_x: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 119, value: 1.08, easing: { type: 'ease_in_out' } }] },
            scale_y: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 119, value: 1.08, easing: { type: 'ease_in_out' } }] },
          },
        },
        {
          layer_id: 'scrim', type: 'gradient', z_index: 1, start_frame: 0, end_frame: 120, width: 1920, height: 1080,
          gradient: { kind: 'linear', angle: 0, stops: [{ at: 0.0, color: 'rgba(6,10,18,0.92)' }, { at: 0.58, color: 'rgba(6,10,18,0.12)' }] },
        },
        {
          layer_id: 'kicker', type: 'text', z_index: 3, start_frame: 0, end_frame: 120,
          width: 720, height: 48, transform: { x: 120, y: 360 }, text: 'MODULE 5 • VERIFICATION',
          color: '#5EF0D2', text_style: { font_size: 26, font_weight: 700, letter_spacing: 3 },
        },
        {
          layer_id: 'headline', type: 'text', z_index: 3, start_frame: 0, end_frame: 120,
          width: 900, height: 180, transform: { x: 120, y: 416 }, text: 'Proving It Is Weathertight',
          color: '#F8FAFC', text_style: { font_size: 72, font_weight: 700, line_height: 1.12, animation_mode: 'line_mask_reveal' },
        },
        {
          layer_id: 'accent_bar', type: 'shape', shape_kind: 'rect', z_index: 3, start_frame: 0, end_frame: 120,
          width: 140, height: 6, transform: { x: 120, y: 598 }, fill: '#5EF0D2',
        },
      ],
    },
  },
  lower_third: {
    description: 'Clean broadcast lower-third pill with left accent stripe and two-line speaker/topic label.',
    layers: [
      { layer_id: 'lt_bg', type: 'shape', shape_kind: 'rounded_rect', corner_radius: 14, z_index: 10, start_frame: 10, end_frame: 140, width: 620, height: 112, transform: { x: 96, y: 880 }, fill: 'rgba(8,15,28,0.88)', stroke: 'rgba(94,240,210,0.4)', stroke_width: 2 },
      { layer_id: 'lt_bar', type: 'shape', shape_kind: 'rect', z_index: 11, start_frame: 10, end_frame: 140, width: 8, height: 76, transform: { x: 114, y: 898 }, fill: '#5EF0D2' },
      { layer_id: 'lt_title', type: 'text', z_index: 12, start_frame: 10, end_frame: 140, width: 560, height: 48, transform: { x: 140, y: 896 }, text: 'Chief Officer — Deck Inspection', color: '#F8FAFC', text_style: { font_size: 32, font_weight: 700 } },
      { layer_id: 'lt_sub', type: 'text', z_index: 12, start_frame: 10, end_frame: 140, width: 560, height: 36, transform: { x: 140, y: 944 }, text: 'Cargo Hold #3 • Cross-Joint Seal Check', color: '#CBD5E1', text_style: { font_size: 22, font_weight: 400 } },
    ],
  },
  callout_leader: {
    description: 'Target dot + leader connector line + high-contrast callout card.',
    layers: [
      { layer_id: 'co_dot', type: 'shape', shape_kind: 'ellipse', z_index: 10, start_frame: 15, end_frame: 120, width: 20, height: 20, transform: { x: 760, y: 510 }, fill: '#5EF0D2', stroke: '#06121F', stroke_width: 3 },
      { layer_id: 'co_line', type: 'ui_connector', z_index: 9, start_frame: 15, end_frame: 120, transform: { x: 770, y: 520 }, width: 220, height: 120, stroke: '#5EF0D2', stroke_width: 3, ui_props: { x1: 770, y1: 520, x2: 960, y2: 390, arrow: false, progress: 1 } },
      { layer_id: 'co_box', type: 'shape', shape_kind: 'rounded_rect', corner_radius: 14, z_index: 11, start_frame: 15, end_frame: 120, width: 380, height: 74, transform: { x: 960, y: 353 }, fill: 'rgba(6,12,24,0.92)', stroke: '#5EF0D2', stroke_width: 2 },
      { layer_id: 'co_txt', type: 'text', z_index: 12, start_frame: 15, end_frame: 120, width: 352, height: 50, transform: { x: 974, y: 368 }, text: 'Packing Seal Contact', color: '#F8FAFC', text_style: { font_size: 28, font_weight: 700, align: 'center' } },
    ],
  },
  gauge: {
    description: 'Reusable parameterised arc gauge nested composition + composition_ref usage.',
    nested_composition: {
      composition_id: 'gauge_comp',
      name: 'Arc Gauge',
      width: 320, height: 320, duration_frames: 180,
      params_schema: { value: { type: 'number', default: 50 }, arc_deg: { type: 'number', default: 180 }, label: { type: 'string', default: 'SEAL' }, color: { type: 'string', default: '#38BDF8' } },
      layers: [
        { layer_id: 'card', type: 'shape', shape_kind: 'rounded_rect', corner_radius: 26, z_index: 0, start_frame: 0, end_frame: 180, width: 300, height: 300, transform: { x: 10, y: 10 }, fill: 'rgba(8,15,28,0.88)', stroke: '{{color}}', stroke_width: 3 },
        { layer_id: 'bg_ring', type: 'shape', z_index: 1, start_frame: 0, end_frame: 180, width: 210, height: 210, transform: { x: 55, y: 32 }, fill: 'rgba(30,41,59,0.55)', stroke: 'rgba(148,163,184,0.35)', stroke_width: 16, procedural_shape: { kind: 'ring', thickness: 16, start_angle_deg: 0, end_angle_deg: 360 } },
        { layer_id: 'val_arc', type: 'shape', z_index: 2, start_frame: 0, end_frame: 180, width: 210, height: 210, transform: { x: 55, y: 32 }, fill: '{{color}}', stroke: '{{color}}', stroke_width: 16, procedural_shape: { kind: 'arc', thickness: 16, start_angle_deg: -90, end_angle_deg: '{{arc_deg}}' } },
        { layer_id: 'val_txt', type: 'text', z_index: 3, start_frame: 0, end_frame: 180, width: 220, height: 70, transform: { x: 50, y: 108 }, text: '{{value}}%', color: '#F8FAFC', text_style: { font_size: 52, font_weight: 700, align: 'center' } },
        { layer_id: 'lbl_txt', type: 'text', z_index: 3, start_frame: 0, end_frame: 180, width: 260, height: 40, transform: { x: 30, y: 256 }, text: '{{label}}', color: '{{color}}', text_style: { font_size: 22, font_weight: 700, align: 'center' } },
      ],
    },
    usage_layer: {
      layer_id: 'gauge_port', type: 'composition_ref', z_index: 5, start_frame: 0, end_frame: 120,
      width: 320, height: 320, transform: { x: 160, y: 380 },
      composition_ref: { composition_id: 'gauge_comp', params: { value: 86, arc_deg: 220, label: 'PORT SEAL', color: '#F59E0B' } },
    },
  },
  ripple_ring: {
    description: '2-keyframe cycle-looped sonar/ultrasonic pulse ring centered using pivot_x/y 0.5.',
    layer: {
      layer_id: 'sonar_pulse', type: 'shape', shape_kind: 'ellipse', z_index: 6, start_frame: 0, end_frame: 180,
      width: 160, height: 160, transform: { x: 880, y: 460, pivot_x: 0.5, pivot_y: 0.5 },
      fill: 'rgba(0,0,0,0)', stroke: '#38BDF8', stroke_width: 6,
      keyframes: {
        scale_x: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.55 }, { frame: 36, value: 2.2, easing: { type: 'ease_out' } }] },
        scale_y: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.55 }, { frame: 36, value: 2.2, easing: { type: 'ease_out' } }] },
        opacity: { loop: 'cycle', keyframes: [{ frame: 0, value: 0.92 }, { frame: 36, value: 0.0, easing: { type: 'ease_out' } }] },
      },
    },
  },
  counter_stat: {
    description: 'Animated numeric counter card (uses animation_mode: "counter" + value/text).',
    layer: {
      layer_id: 'stat_num', type: 'text', z_index: 8, start_frame: 0, end_frame: 120,
      width: 420, height: 120, transform: { x: 750, y: 440 }, text: '98%',
      color: '#5EF0D2', text_style: { font_size: 92, font_weight: 700, align: 'center', animation_mode: 'counter' },
    },
  },
  route_marker: {
    description: 'Animated route polyline draw-on with moving vessel/marker dot using route_style.marker_progress.',
    layer: {
      layer_id: 'route_line', type: 'vector_path', z_index: 5, start_frame: 0, end_frame: 150,
      width: 1920, height: 1080, transform: { x: 0, y: 0 }, stroke: '#5EF0D2', stroke_width: 6,
      svg_path: 'M 220 760 Q 720 340 1680 420',
      route_style: { marker_color: '#F59E0B', marker_radius: 14, dashed: true, marker_progress: 0 },
      keyframes: {
        trim_end: { keyframes: [{ frame: 0, value: 0.0 }, { frame: 120, value: 1.0, easing: { type: 'ease_in_out' } }] },
        'route_style.marker_progress': { keyframes: [{ frame: 0, value: 0.0 }, { frame: 120, value: 1.0, easing: { type: 'ease_in_out' } }] },
      },
    },
  },
  split_screen: {
    description: 'Side-by-side 16:9 visual comparison with crisp divider bar and headers.',
    layers: [
      { layer_id: 'left_img', type: 'image', z_index: 0, start_frame: 0, end_frame: 150, width: 956, height: 1080, transform: { x: 0, y: 0 }, asset_src: 'HC_VO05-01_01_co-visual-walk-check.jpg' },
      { layer_id: 'right_img', type: 'image', z_index: 0, start_frame: 0, end_frame: 150, width: 956, height: 1080, transform: { x: 964, y: 0 }, asset_src: 'HC_VO05-02_01_ultrasonic-receiver-joint.jpg' },
      { layer_id: 'divider', type: 'shape', shape_kind: 'rect', z_index: 2, start_frame: 0, end_frame: 150, width: 8, height: 1080, transform: { x: 956, y: 0 }, fill: '#5EF0D2' },
      { layer_id: 'left_lbl', type: 'text', z_index: 4, start_frame: 0, end_frame: 150, width: 420, height: 54, transform: { x: 60, y: 60 }, text: 'VISUAL CHECK', color: '#FFFFFF', text_style: { font_size: 34, font_weight: 700 } },
      { layer_id: 'right_lbl', type: 'text', z_index: 4, start_frame: 0, end_frame: 150, width: 460, height: 54, transform: { x: 1024, y: 60 }, text: 'ULTRASONIC PROOF', color: '#5EF0D2', text_style: { font_size: 34, font_weight: 700 } },
    ],
  },
  photo_push_in: {
    description: 'Ken Burns smooth push-in toward a focal point using pivot_x/pivot_y (0..1).',
    layer: {
      layer_id: 'push_photo', type: 'image', z_index: 0, start_frame: 0, end_frame: 180,
      width: 1920, height: 1080, transform: { x: 0, y: 0, pivot_x: 0.65, pivot_y: 0.45 },
      asset_src: 'HC_VO05-01_02_co-ultrasonic-proof.jpg',
      keyframes: {
        scale_x: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 179, value: 1.18, easing: { type: 'ease_in_out' } }] },
        scale_y: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 179, value: 1.18, easing: { type: 'ease_in_out' } }] },
      },
    },
  },
  scene_3d_cross_section: {
    description: 'True 3D (3d_moderngl) starter scene: two boxes (one with cross-section), orbit/dolly camera move, studio lighting, ACES post_grade, and crisp 2D overlay label.',
    scene_fragment: {
      scene_id: 'scene_3d_demo',
      duration_frames: 120,
      renderer: '3d_moderngl',
      background_color: '#08111E',
      camera: {
        type: 'orbit',
        projection: 'perspective',
        fov: 48,
        pos: [3.2, 2.2, 4.6],
        target: [0, 0.3, 0],
        keyframes: {
          pos: { keyframes: [{ frame: 0, value: [3.6, 2.3, 4.8] }, { frame: 119, value: [-1.8, 1.9, 4.4], easing: { type: 'ease_in_out' } }] },
          target: { keyframes: [{ frame: 0, value: [0, 0.25, 0] }, { frame: 119, value: [0.2, 0.35, 0] }] },
        },
      },
      lighting: { preset: 'studio_dark' },
      post_grade: { enabled: true, aces_tonemap: true, contrast: 1.06, saturation: 1.05, vignette: 0.2 },
      layers: [
        {
          layer_id: 'box_port', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 120,
          object_3d: {
            shape: 'rounded_box',
            position: [-1.1, 0.0, 0.0],
            scale: [1.0, 0.85, 1.0],
            material: 'steel',
            metallic: 0.72,
            roughness: 0.32,
            cross_section: { enabled: true, plane_normal: [0, 0, 1], offset: 0.0 },
          },
        },
        {
          layer_id: 'box_stbd', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 120,
          object_3d: {
            shape: 'box',
            position: [1.1, 0.0, 0.0],
            scale: [1.0, 1.2, 1.0],
            material: 'accent',
            metallic: 0.45,
            roughness: 0.38,
            emissive: [0.05, 0.25, 0.35],
          },
        },
        {
          layer_id: 'label_overlay', type: 'text', z_index: 10, start_frame: 0, end_frame: 120,
          width: 780, height: 80, transform: { x: 96, y: 72 },
          text: '3D Dual-Block Cutaway Comparison',
          color: '#F8FAFC', text_style: { font_size: 40, font_weight: 700 },
        },
      ],
    },
  },
  music_sfx_layout: {
    description: 'Recommended balanced audio mix: VO at 1.0, music bed at 0.09 (auto-ducks under VO!), and crisp transition SFX.',
    audio_tracks: [
      { track_id: 'vo_main', kind: 'voiceover', tts_text: 'Visual inspection confirms clean seating before ultrasonic testing begins.', start_frame: 10, end_frame: 160, volume: 1.0 },
      { track_id: 'music_bed', kind: 'music', asset_src: 'bed:ambient_maritime', start_frame: 0, end_frame: 180, volume: 0.09, fade_in_frames: 15, fade_out_frames: 24 },
      { track_id: 'sfx_intro', kind: 'sfx', asset_src: 'synth:whoosh', start_frame: 0, end_frame: 22, volume: 0.45 },
      { track_id: 'sfx_confirm', kind: 'sfx', asset_src: 'synth:beep', start_frame: 90, end_frame: 105, volume: 0.5 },
    ],
  },
};

export const EXAMPLE_TIMELINES = {
  documentary_explainer: {
    schema_version: '5.0.0',
    title: 'Example: Documentary Explainer (36s, 16:9)',
    fps: 30, width: 1920, height: 1080, aspect_preset: '16:9', language: 'en',
    scenes: [
      {
        scene_id: 'doc_01_intro', duration_frames: 360, renderer: '2d',
        layers: [
          { layer_id: 'bg1', type: 'image', z_index: 0, start_frame: 0, end_frame: 360, width: 1920, height: 1080, transform: { x: 0, y: 0, pivot_x: 0.6, pivot_y: 0.5 }, asset_src: 'HC_VO05-01_01_co-visual-walk-check.jpg', keyframes: { scale_x: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 359, value: 1.1 }] }, scale_y: { keyframes: [{ frame: 0, value: 1.0 }, { frame: 359, value: 1.1 }] } } },
          { layer_id: 'scrim1', type: 'gradient', z_index: 1, start_frame: 0, end_frame: 360, width: 1920, height: 1080, gradient: { kind: 'linear', angle: 0, stops: [{ at: 0.0, color: 'rgba(6,10,18,0.9)' }, { at: 0.6, color: 'rgba(6,10,18,0.1)' }] } },
          { layer_id: 't1', type: 'text', z_index: 3, start_frame: 0, end_frame: 360, width: 960, height: 90, transform: { x: 110, y: 400 }, text: 'Step 1: Visual Walk-Check', color: '#F8FAFC', text_style: { font_size: 64, font_weight: 700 } },
          { layer_id: 's1', type: 'text', z_index: 3, start_frame: 0, end_frame: 360, width: 960, height: 100, transform: { x: 110, y: 510 }, text: 'Check packing rubbers and cross-joint alignment first.', color: '#CBD5E1', text_style: { font_size: 32 } },
        ],
      },
      {
        scene_id: 'doc_02_ultrasonic', duration_frames: 360, renderer: '2d',
        layers: [
          { layer_id: 'bg2', type: 'image', z_index: 0, start_frame: 0, end_frame: 360, width: 1920, height: 1080, asset_src: 'HC_VO05-01_02_co-ultrasonic-proof.jpg' },
          { layer_id: 'scrim2', type: 'gradient', z_index: 1, start_frame: 0, end_frame: 360, width: 1920, height: 1080, gradient: { kind: 'linear', angle: 90, stops: [{ at: 0.0, color: 'rgba(6,10,18,0.0)' }, { at: 0.68, color: 'rgba(6,10,18,0.0)' }, { at: 1.0, color: 'rgba(6,10,18,0.88)' }] } },
          { layer_id: 'lt2', type: 'text', z_index: 3, start_frame: 0, end_frame: 360, width: 1400, height: 76, transform: { x: 110, y: 900 }, text: 'Step 2: Ultrasonic Tightness Test', color: '#5EF0D2', text_style: { font_size: 50, font_weight: 700 } },
        ],
      },
      {
        scene_id: 'doc_03_joint', duration_frames: 360, renderer: '2d',
        layers: [
          { layer_id: 'bg3', type: 'image', z_index: 0, start_frame: 0, end_frame: 360, width: 1920, height: 1080, asset_src: 'HC_VO05-02_01_ultrasonic-receiver-joint.jpg' },
          { layer_id: 'scrim3', type: 'gradient', z_index: 1, start_frame: 0, end_frame: 360, width: 1920, height: 1080, gradient: { kind: 'linear', angle: 90, stops: [{ at: 0.0, color: 'rgba(6,10,18,0.0)' }, { at: 0.65, color: 'rgba(6,10,18,0.0)' }, { at: 1.0, color: 'rgba(6,10,18,0.9)' }] } },
          { layer_id: 'lt3', type: 'text', z_index: 3, start_frame: 0, end_frame: 360, width: 1400, height: 76, transform: { x: 110, y: 900 }, text: 'Record Every Reading Below 10% OHA', color: '#F8FAFC', text_style: { font_size: 50, font_weight: 700 } },
        ],
      },
    ],
    audio_tracks: [
      { track_id: 'vo', kind: 'voiceover', tts_text: 'Begin with a thorough visual walk check along every joint before placing the ultrasonic receiver. Record each reading for verification.', start_frame: 15, end_frame: 1020, volume: 1.0 },
      { track_id: 'bed', kind: 'music', asset_src: 'bed:documentary_warm', start_frame: 0, end_frame: 1080, volume: 0.09, fade_in_frames: 20, fade_out_frames: 30 },
      { track_id: 'sfx1', kind: 'sfx', asset_src: 'synth:whoosh', start_frame: 350, end_frame: 372, volume: 0.4 },
      { track_id: 'sfx2', kind: 'sfx', asset_src: 'synth:sonar_ping', start_frame: 718, end_frame: 745, volume: 0.4 },
    ],
  },
  technical_3d_explainer: {
    schema_version: '5.0.0',
    title: 'Example: Technical 3D Explainer (32s, 16:9)',
    fps: 30, width: 1920, height: 1080, aspect_preset: '16:9', language: 'en',
    scenes: [
      {
        scene_id: 'tech_3d_cutaway', duration_frames: 480, renderer: '3d_moderngl', background_color: '#08111E',
        camera: {
          type: 'orbit', projection: 'perspective', fov: 48, pos: [3.6, 2.2, 4.8], target: [0, 0.3, 0],
          keyframes: { pos: { keyframes: [{ frame: 0, value: [3.6, 2.2, 4.8] }, { frame: 479, value: [-2.4, 2.0, 4.4], easing: { type: 'ease_in_out' } }] } },
        },
        lighting: { preset: 'studio_dark' },
        post_grade: { enabled: true, aces_tonemap: true, contrast: 1.05, vignette: 0.18 },
        layers: [
          { layer_id: 'housing_block', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 480, object_3d: { shape: 'rounded_box', position: [-1.1, 0, 0], scale: [1, 0.9, 1], material: 'steel', metallic: 0.72, roughness: 0.32, cross_section: { enabled: true, plane_normal: [0, 0, 1], offset: 0 } } },
          { layer_id: 'seal_block', type: 'object_3d', z_index: 1, start_frame: 0, end_frame: 480, object_3d: { shape: 'box', position: [1.1, 0, 0], scale: [0.95, 1.15, 0.95], material: 'accent', metallic: 0.45, roughness: 0.38 } },
          { layer_id: 'lbl3d', type: 'text', z_index: 10, start_frame: 0, end_frame: 480, width: 900, height: 80, transform: { x: 96, y: 72 }, text: '3D Seal Compression Architecture', color: '#F8FAFC', text_style: { font_size: 44, font_weight: 700 } },
        ],
      },
      {
        scene_id: 'tech_2d_summary', duration_frames: 480, renderer: '2d',
        layers: [
          { layer_id: 'bg_sum', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 480, width: 1920, height: 1080, gradient: { kind: 'linear', angle: 135, stops: [{ at: 0, color: '#06121F' }, { at: 1, color: '#0D2438' }] } },
          { layer_id: 'h_sum', type: 'text', z_index: 2, start_frame: 0, end_frame: 480, width: 1400, height: 100, transform: { x: 260, y: 380 }, text: 'Key Takeaway: Continuous Compression', color: '#5EF0D2', text_style: { font_size: 62, font_weight: 700, align: 'center' } },
          { layer_id: 'sub_sum', type: 'text', z_index: 2, start_frame: 0, end_frame: 480, width: 1200, height: 80, transform: { x: 360, y: 510 }, text: 'Verify uniform contact across every cross-joint seam.', color: '#E2E8F0', text_style: { font_size: 36, align: 'center' } },
        ],
      },
    ],
    audio_tracks: [
      { track_id: 'vo', kind: 'voiceover', tts_text: 'Notice how the steel housing meets the elastomeric seal block under uniform compression across the joint.', start_frame: 20, end_frame: 900, volume: 1.0 },
      { track_id: 'bed', kind: 'music', asset_src: 'bed:tech_pulse', start_frame: 0, end_frame: 960, volume: 0.08 },
    ],
  },
  social_reel: {
    schema_version: '5.0.0',
    title: 'Example: Vertical Social Reel (30s, 9:16)',
    fps: 30, width: 1080, height: 1920, aspect_preset: '9:16', language: 'en',
    scenes: [
      {
        scene_id: 'reel_hook', duration_frames: 300, renderer: '2d',
        layers: [
          { layer_id: 'bg_r1', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 300, width: 1080, height: 1920, gradient: { kind: 'radial', stops: [{ at: 0, color: '#102A43' }, { at: 1, color: '#06121F' }] } },
          { layer_id: 'hook_txt', type: 'text', z_index: 2, start_frame: 0, end_frame: 300, width: 880, height: 220, transform: { x: 100, y: 740 }, text: '3 Checks Every Ship Needs', color: '#F8FAFC', text_style: { font_size: 76, font_weight: 700, align: 'center', line_height: 1.15 } },
        ],
      },
      {
        scene_id: 'reel_stat', duration_frames: 300, renderer: '2d',
        layers: [
          { layer_id: 'bg_r2', type: 'image', z_index: 0, start_frame: 0, end_frame: 300, width: 1080, height: 1920, asset_src: 'HC_VO05-01_02_co-ultrasonic-proof.jpg' },
          { layer_id: 'scrim_r2', type: 'gradient', z_index: 1, start_frame: 0, end_frame: 300, width: 1080, height: 1920, gradient: { kind: 'linear', angle: 90, stops: [{ at: 0, color: 'rgba(6,10,18,0.82)' }, { at: 0.5, color: 'rgba(6,10,18,0.35)' }, { at: 1, color: 'rgba(6,10,18,0.85)' }] } },
          { layer_id: 'stat_r2', type: 'text', z_index: 3, start_frame: 0, end_frame: 300, width: 880, height: 150, transform: { x: 100, y: 800 }, text: '100% SEALED', color: '#5EF0D2', text_style: { font_size: 78, font_weight: 700, align: 'center' } },
        ],
      },
      {
        scene_id: 'reel_cta', duration_frames: 300, renderer: '2d',
        layers: [
          { layer_id: 'bg_r3', type: 'gradient', z_index: 0, start_frame: 0, end_frame: 300, width: 1080, height: 1920, gradient: { kind: 'linear', angle: 135, stops: [{ at: 0, color: '#0B1D35' }, { at: 1, color: '#06121F' }] } },
          { layer_id: 'cta_r3', type: 'text', z_index: 2, start_frame: 0, end_frame: 300, width: 880, height: 160, transform: { x: 100, y: 820 }, text: 'Inspect Before Sailing', color: '#F8FAFC', text_style: { font_size: 64, font_weight: 700, align: 'center' } },
        ],
      },
    ],
    audio_tracks: [
      { track_id: 'music_reel', kind: 'music', asset_src: 'bed:tech_pulse', start_frame: 0, end_frame: 900, volume: 0.25, fade_in_frames: 15, fade_out_frames: 30 },
      { track_id: 'sfx_hit', kind: 'sfx', asset_src: 'synth:impact', start_frame: 0, end_frame: 25, volume: 0.5 },
    ],
  },
};

export function getRecipesPayload({ recipe = null, example = null } = {}) {
  if (recipe) {
    const hit = RECIPES[recipe];
    if (!hit) {
      return { error: `Unknown recipe '${recipe}'`, available_recipes: Object.keys(RECIPES), available_examples: Object.keys(EXAMPLE_TIMELINES) };
    }
    return { recipe, ...hit };
  }
  if (example) {
    const hit = EXAMPLE_TIMELINES[example];
    if (!hit) {
      return { error: `Unknown example '${example}'`, available_recipes: Object.keys(RECIPES), available_examples: Object.keys(EXAMPLE_TIMELINES) };
    }
    return { example, timeline: hit };
  }
  return {
    usage: 'Pass recipe="<name>" for a copy-paste component snippet, or example="<name>" for a complete 30-45s timeline.',
    recipes: Object.fromEntries(Object.entries(RECIPES).map(([k, v]) => [k, v.description])),
    examples: Object.fromEntries(Object.entries(EXAMPLE_TIMELINES).map(([k, v]) => [
      k,
      { title: v.title, aspect: v.aspect_preset, resolution: `${v.width}x${v.height}`, scenes: v.scenes.length, duration_s: Math.round(v.scenes.reduce((a, s) => a + s.duration_frames, 0) / v.fps) },
    ])),
  };
}

export function renderStartDocMarkdown() {
  const g = getStartHereGuide();
  const lines = [
    '# Video Studio V5 — Start Here Guide',
    '',
    g.summary,
    '',
    '## Routing Table',
    ...g.routing_table.map((r) => `- **${r.use_case}**: ${(r.tools || r.workflow || r.rules || []).join(r.tools ? ' -> ' : ' | ')}`),
    '',
    '## Limits Table',
    ...Object.entries(LIMITS_TABLE).map(([k, v]) => `- \`${k}\`: \`${JSON.stringify(v)}\``),
  ];
  return lines.join('\n');
}

export function renderV5RulesMarkdown() {
  const g = getStartHereGuide();
  return [
    '# Video Studio V5 — Authoring Rules & Asset System',
    '',
    '## Critical Coordinate, Timing & Quality Rules',
    ...g.critical_v5_rules.map((r, i) => `${i + 1}. ${r}`),
    '',
    '## One Asset System',
    ASSET_SYSTEM_DOCS.rule,
    `- Discovery: \`${ASSET_SYSTEM_DOCS.discovery_tool}\``,
    `- Upload: \`${ASSET_SYSTEM_DOCS.upload_routes.media_or_json_library}\``,
    ...Object.entries(ASSET_SYSTEM_DOCS.supported_extensions).map(([k, v]) => `- **${k}**: ${v.join(', ')}`),
    ...Object.entries(ASSET_SYSTEM_DOCS.procedural_audio_prefixes).map(([k, v]) => `- **${k}**: ${v}`),
  ].join('\n');
}

export function renderRecipesMarkdown() {
  return [
    '# Video Studio V5 — Recipes & Complete Examples',
    '',
    'Call `get_recipes({ recipe: "<name>" })` or `get_recipes({ example: "<name>" })` for full JSON.',
    '',
    '## Recipes',
    ...Object.entries(RECIPES).map(([k, v]) => `- \`${k}\`: ${v.description}`),
    '',
    '## Complete 30–45s Examples',
    ...Object.entries(EXAMPLE_TIMELINES).map(([k, v]) => `- \`${k}\`: ${v.title} (${v.scenes.length} scenes, ${Math.round(v.scenes.reduce((a, s) => a + s.duration_frames, 0) / v.fps)}s)`),
  ].join('\n');
}

export function buildV5VideoPromptText({ topic = 'product explainer', duration_seconds = '30', aspect_preset = '16:9' } = {}) {
  return [
    `Build a ${duration_seconds}-second (${aspect_preset}) Video Studio V5 video about: ${topic}.`,
    'Follow these exact steps:',
    '1. Call `start_here` and `get_asset_catalog({ include_library: true })` to inspect available library assets.',
    '2. Call `get_timeline_schema({ section: "index" })` and `get_recipes()` (pull only the specific recipe or section you need).',
    '3. Keep music volume <= 0.10 whenever voiceover is present, use top-left `transform.x/y`, use `pivot_x/pivot_y` for scale/rotation, and use scene-relative keyframe frames.',
    '4. Call `validate_timeline` and fix every warning using its `fix_hint`.',
    '5. Create the project with `create_project_v5` (or `create_project_v5_from_asset` for >=100 KB timelines).',
    '6. Inspect 2D scenes quickly with `render_still_v5({ project_id, scene_id, frames: [0, mid, last], scale: 0.5 })` before dispatching a Colab GPU job.',
    '7. Dispatch `render_project_v5({ project_id, mode: "preview", gpu: "T4", request_id })` and verify with `inspect_frame` / `inspect_frame_range`. Only use `mode: "final"` if explicitly requested by the owner.',
  ].join('\n');
}
