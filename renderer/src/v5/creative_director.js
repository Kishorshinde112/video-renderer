// Video Studio V5 — Phase 11A: Declarative AI Creative Director & Storyboard Engine.
// External AI agents (ChatGPT, Claude, Gemini, MCP clients) make all creative decisions.
// Zero internal LLM API calls; zero template lock-in. Presets remain optional starting points.
import crypto from 'node:crypto';
import { z } from 'zod';
import { SCHEMA_VERSION, ASPECT_PRESETS, RENDERER_TYPES, TRANSITION_TYPES, TimelineV5 } from './schema.js';

const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'identifier must be alphanumeric/._-');
const hexColor = z.string().min(3).max(40);

export const MOTION_LANGUAGES = [
  'crisp_saas',
  'cinematic_macro',
  'documentary_editorial',
  'kinetic_bold',
  'audio_reactive',
  'technical_blueprint',
  'minimal_luxury',
  'custom',
];

export const CAMERA_MOVES = [
  'static',
  'dolly',
  'truck',
  'pedestal',
  'orbit',
  'pan',
  'tilt',
  'zoom',
  'rack_focus',
  'track_object',
  'handheld',
];

export const ScriptBeatSpec = z.object({
  beat_id: safeId,
  label: z.string().min(1).max(120),
  summary: z.string().max(1000),
  narration_text: z.string().max(2000).optional(),
  target_duration_seconds: z.number().min(0.2).max(300).optional(),
  emotional_tone: z.string().max(80).optional(),
});

export const CreativeBriefSpec = z.object({
  title: z.string().min(1).max(160),
  target_audience: z.string().min(1).max(240),
  goal: z.string().min(1).max(500),
  duration_seconds: z.number().min(1).max(600),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1', '4:5', 'custom']).default('9:16'),
  width: z.number().int().min(64).max(7680).optional(),
  height: z.number().int().min(64).max(7680).optional(),
  fps: z.number().int().min(1).max(120).default(30),
  tone: z.string().min(1).max(120).default('confident, clear, modern'),
  language: z.enum(['en', 'hi', 'mr']).default('en'),
  key_messages: z.array(z.string().min(1).max(240)).min(1).max(16),
  script_beats: z.array(ScriptBeatSpec).max(60).default([]),
  visual_storytelling_strategy: z.string().max(1000).optional(),
  reference_profile: z.record(z.any()).optional(), // optional output of analyze_reference
  creative_direction_id: safeId.default('dir_primary'),
  direction_notes: z.string().max(1000).optional(),
});

export const VisualIdentitySpec = z.object({
  palette: z.object({
    bg_primary: hexColor.default('#06121F'),
    bg_secondary: hexColor.default('#0F233A'),
    surface: hexColor.default('#132B45'),
    text_primary: hexColor.default('#F2F8FA'),
    text_muted: hexColor.default('#9DB4C6'),
    accent: hexColor.default('#5EF0D2'),
    accent_secondary: hexColor.default('#FF6B57'),
  }).default({}),
  typography: z.object({
    heading_font: z.string().min(1).max(80).default('Inter'),
    body_font: z.string().min(1).max(80).default('Inter'),
    script_hint: z.enum(['latin', 'devanagari', 'mixed']).default('latin'),
    min_mobile_px: z.number().int().min(14).max(96).default(28),
  }).default({}),
  lighting_mood: z.string().max(160).default('high-contrast studio with rim separation'),
  motion_language: z.enum(MOTION_LANGUAGES).default('crisp_saas'),
  art_direction_notes: z.string().max(1000).optional(),
  grade_preset: z.enum(['neutral', 'teal_orange', 'warm_archival', 'monochrome_editorial', 'neon_vivid', 'blueprint', 'custom']).default('neutral'),
});

export const RecurringObjectSpec = z.object({
  object_id: safeId,
  name: z.string().min(1).max(120),
  kind: z.enum(['text', 'shape', 'vector_path', 'ui_component', 'object_3d', 'image', 'marker', 'other']).default('other'),
  continuity_note: z.string().max(400).optional(),
});

export const ShotPlanSpec = z.object({
  shot_id: safeId,
  scene_id: safeId,
  beat_ref: safeId.optional(),
  title: z.string().max(120).optional(),
  start_frame: z.number().int().min(0),
  duration_frames: z.number().int().min(1).max(72000),
  renderer: z.enum(RENDERER_TYPES).default('2d'),
  composition_rule: z.string().max(240).default('rule_of_thirds'),
  visual_hierarchy: z.array(z.string().max(200)).max(12).default([]),
  camera_direction: z.object({
    move: z.enum(CAMERA_MOVES).default('static'),
    projection: z.enum(['perspective', 'orthographic']).default('perspective'),
    focal_length_mm: z.number().min(12).max(300).optional(),
    fov: z.number().min(5).max(120).optional(),
    notes: z.string().max(400).optional(),
  }).default({}),
  choreography: z.string().max(600).optional(),
  recurring_object_ids: z.array(safeId).max(20).default([]),
  transition_in: z.object({
    type: z.enum(TRANSITION_TYPES).default('none'),
    duration_frames: z.number().int().min(0).max(300).default(0),
    shared_object_ids: z.array(safeId).max(20).optional(),
  }).default({}),
  audio_cues: z.array(z.object({
    cue_id: safeId,
    kind: z.enum(['voiceover', 'music', 'sfx']).default('sfx'),
    description: z.string().max(240),
    offset_frames: z.number().int().min(0).default(0),
  })).max(24).default([]),
  narration_text: z.string().max(2000).optional(),
  headline_text: z.string().max(300).optional(),
  emotional_intensity: z.number().min(0).max(1).default(0.5),
  background_color: hexColor.optional(),
});

export const SoundDirectionSpec = z.object({
  music_mood: z.string().max(200).optional(),
  target_bpm: z.number().min(40).max(240).optional(),
  voice_style: z.string().max(200).optional(),
  ducking_strategy: z.string().max(240).default('smooth lookahead ducking under narration'),
  sfx_density: z.enum(['minimal', 'balanced', 'cinematic', 'rhythmic']).default('balanced'),
  target_lufs: z.number().min(-35).max(-8).default(-16),
});

export const StoryboardV5 = z.object({
  schema_version: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  storyboard_id: safeId.optional(),
  creative_direction_id: safeId.default('dir_primary'),
  preset_starting_point: z.string().max(80).optional(), // strictly optional hint
  brief: CreativeBriefSpec,
  visual_identity: VisualIdentitySpec.default({}),
  recurring_objects: z.array(RecurringObjectSpec).max(64).default([]),
  shots: z.array(ShotPlanSpec).min(1).max(120),
  sound_direction: SoundDirectionSpec.default({}),
  continuity_rules: z.array(z.string().max(300)).max(32).default([]),
  metadata: z.record(z.any()).optional(),
});

function resolveDimensions(brief) {
  if (brief.aspect_ratio !== 'custom' && ASPECT_PRESETS[brief.aspect_ratio]) {
    const [w, h] = ASPECT_PRESETS[brief.aspect_ratio];
    return { width: brief.width || w, height: brief.height || h };
  }
  return { width: brief.width || 1920, height: brief.height || 1080 };
}

export function validateStoryboard(input) {
  const parsed = StoryboardV5.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      issues: parsed.error.issues.map((iss) => ({
        code: 'SCHEMA_VALIDATION',
        severity: 'error',
        path: iss.path.join('.'),
        message: iss.message,
      })),
      summary: null,
    };
  }
  const sb = parsed.data;
  const issues = [];
  const shotIds = new Set();
  const sceneIds = new Set();
  const recurringIds = new Set(sb.recurring_objects.map((o) => o.object_id));
  const beatIds = new Set(sb.brief.script_beats.map((b) => b.beat_id));
  const rendererMix = {};
  let cursor = 0;

  for (const shot of sb.shots) {
    if (shotIds.has(shot.shot_id)) {
      issues.push({ code: 'DUPLICATE_SHOT_ID', severity: 'error', path: `shots.${shot.shot_id}`, message: `Duplicate shot_id '${shot.shot_id}'` });
    }
    shotIds.add(shot.shot_id);
    if (sceneIds.has(shot.scene_id)) {
      issues.push({ code: 'DUPLICATE_SCENE_ID', severity: 'error', path: `shots.${shot.shot_id}.scene_id`, message: `Duplicate scene_id '${shot.scene_id}'` });
    }
    sceneIds.add(shot.scene_id);
    if (shot.start_frame > cursor) {
      issues.push({ code: 'SHOT_TIMELINE_GAP', severity: 'warning', path: `shots.${shot.shot_id}.start_frame`, message: `Gap of ${shot.start_frame - cursor} frame(s) before shot '${shot.shot_id}'` });
    } else if (shot.start_frame < cursor) {
      issues.push({ code: 'SHOT_OVERLAP', severity: 'warning', path: `shots.${shot.shot_id}.start_frame`, message: `Shot '${shot.shot_id}' starts ${cursor - shot.start_frame} frame(s) before previous shot ends` });
    }
    cursor = Math.max(cursor, shot.start_frame + shot.duration_frames);
    rendererMix[shot.renderer] = (rendererMix[shot.renderer] || 0) + 1;

    if (shot.beat_ref && beatIds.size > 0 && !beatIds.has(shot.beat_ref)) {
      issues.push({ code: 'UNKNOWN_BEAT_REF', severity: 'warning', path: `shots.${shot.shot_id}.beat_ref`, message: `beat_ref '${shot.beat_ref}' not listed in brief.script_beats` });
    }
    for (const oid of shot.recurring_object_ids) {
      if (!recurringIds.has(oid)) {
        issues.push({ code: 'UNDECLARED_RECURRING_OBJECT', severity: 'warning', path: `shots.${shot.shot_id}.recurring_object_ids`, message: `object_id '${oid}' not declared in recurring_objects` });
      }
    }
    for (const soid of shot.transition_in.shared_object_ids || []) {
      if (!recurringIds.has(soid)) {
        issues.push({ code: 'UNDECLARED_SHARED_OBJECT', severity: 'warning', path: `shots.${shot.shot_id}.transition_in.shared_object_ids`, message: `shared object_id '${soid}' not declared in recurring_objects` });
      }
    }
  }

  const targetFrames = Math.round(sb.brief.duration_seconds * sb.brief.fps);
  if (Math.abs(cursor - targetFrames) > sb.brief.fps) {
    issues.push({
      code: 'DURATION_MISMATCH',
      severity: 'warning',
      path: 'brief.duration_seconds',
      message: `Total shot frames (${cursor}) differs from brief duration target (${targetFrames}) by > 1s`,
    });
  }
  const { width, height } = resolveDimensions(sb.brief);
  const isVertical = height > width;
  if (isVertical && sb.visual_identity.typography.min_mobile_px < 24) {
    issues.push({
      code: 'MOBILE_READABILITY_WARNING',
      severity: 'warning',
      path: 'visual_identity.typography.min_mobile_px',
      message: `min_mobile_px (${sb.visual_identity.typography.min_mobile_px}) is small for vertical ${width}x${height}; recommend >= 28px`,
    });
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    valid: !hasError,
    issues,
    storyboard: sb,
    summary: {
      creative_direction_id: sb.creative_direction_id,
      total_frames: cursor,
      duration_seconds: Number((cursor / sb.brief.fps).toFixed(3)),
      shot_count: sb.shots.length,
      width,
      height,
      fps: sb.brief.fps,
      renderer_mix: rendererMix,
      recurring_object_count: sb.recurring_objects.length,
      motion_language: sb.visual_identity.motion_language,
    },
  };
}

/**
 * Compile a validated StoryboardV5 into an editable TimelineV5 skeleton.
 * Preserves creative freedom: every scene, layer, camera, grade, and audio track
 * is ordinary declarative TimelineV5 JSON that the AI can freely patch/replace.
 */
export function compileStoryboardToTimeline(storyboardInput) {
  const checked = validateStoryboard(storyboardInput);
  if (!checked.valid) {
    const msg = checked.issues.filter((i) => i.severity === 'error').map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new Error(`Invalid storyboard: ${msg}`);
  }
  const sb = checked.storyboard;
  const { width, height } = resolveDimensions(sb.brief);
  const fps = sb.brief.fps;
  const pal = sb.visual_identity.palette;
  const typo = sb.visual_identity.typography;
  const dirId = sb.creative_direction_id;

  const gradeMap = {
    neutral: { enabled: false },
    teal_orange: { enabled: true, preset: 'teal_orange', contrast: 1.06, saturation: 1.08, vignette: 0.22, bloom: 0.14, grain: 0.015 },
    warm_archival: { enabled: true, preset: 'warm_archival', contrast: 1.04, saturation: 0.88, vignette: 0.28, grain: 0.03 },
    monochrome_editorial: { enabled: true, preset: 'monochrome', contrast: 1.18, saturation: 0.0, vignette: 0.2, grain: 0.025 },
    neon_vivid: { enabled: true, preset: 'vivid', contrast: 1.1, saturation: 1.24, bloom: 0.28, halation: 0.18, vignette: 0.16 },
    blueprint: { enabled: true, preset: 'cool_technical', contrast: 1.08, saturation: 0.96, vignette: 0.18 },
    custom: { enabled: false },
  };
  const postGrade = gradeMap[sb.visual_identity.grade_preset] || { enabled: false };

  const scenes = [];
  const audioTracks = [];
  const markers = [];
  let globalCursor = 0;

  for (let i = 0; i < sb.shots.length; i++) {
    const shot = sb.shots[i];
    const dur = shot.duration_frames;
    const fov = shot.camera_direction.fov ?? (shot.camera_direction.focal_length_mm
      ? Math.round((2 * Math.atan(36 / (2 * shot.camera_direction.focal_length_mm)) * 180) / Math.PI)
      : 50);

    const layers = [
      {
        layer_id: `${shot.scene_id}_bg`,
        type: 'gradient',
        z_index: 0,
        start_frame: 0,
        end_frame: dur,
        width,
        height,
        gradient: {
          kind: 'linear',
          angle: 135 + (i % 3) * 20,
          stops: [
            { at: 0, color: shot.background_color || pal.bg_primary },
            { at: 1, color: pal.bg_secondary },
          ],
        },
      },
    ];

    if (shot.headline_text) {
      const fSize = Math.max(typo.min_mobile_px, Math.round(Math.min(width, height) * (height > width ? 0.068 : 0.056)));
      layers.push({
        layer_id: `${shot.scene_id}_headline`,
        type: 'text',
        z_index: 10,
        start_frame: 0,
        end_frame: dur,
        color: pal.text_primary,
        text: shot.headline_text,
        transform: {
          x: Math.round(width * 0.08),
          y: Math.round(height * 0.36),
        },
        text_style: {
          font_family: typo.heading_font,
          font_weight: 700,
          font_fallback: ['Noto Sans Devanagari'],
          font_size: fSize,
          max_width: Math.round(width * 0.84),
          align: 'left',
          language: sb.brief.language,
          animation_mode: 'word_rise',
          stagger_frames: 2,
        },
        keyframes: {
          opacity: {
            keyframes: [
              { frame: 0, value: 0 },
              { frame: Math.min(8, Math.max(1, dur - 1)), value: 1, easing: { type: 'ease_out' } },
            ],
          },
        },
      });
    }

    if (shot.renderer === '3d_moderngl' || shot.renderer === '3d_blender') {
      layers.push({
        layer_id: `${shot.scene_id}_hero3d`,
        type: 'object_3d',
        z_index: 5,
        start_frame: 0,
        end_frame: dur,
        object_3d: {
          shape: 'torus',
          material: 'brushed_steel',
          spin: { axis: [0, 1, 0], rpm: 18 },
        },
      });
    }

    scenes.push({
      scene_id: shot.scene_id,
      name: shot.title || shot.shot_id,
      duration_frames: dur,
      renderer: shot.renderer,
      background_color: shot.background_color || pal.bg_primary,
      camera: {
        projection: shot.camera_direction.projection,
        fov: Math.max(5, Math.min(120, fov)),
        zoom: 1,
        pos: [0, 1.4, 5],
        target: [0, 0, 0],
      },
      post_grade: postGrade.enabled ? postGrade : undefined,
      transition_in: {
        type: shot.transition_in.type,
        duration_frames: shot.transition_in.duration_frames,
        ...(shot.transition_in.shared_object_ids?.length ? { shared_object_ids: shot.transition_in.shared_object_ids } : {}),
      },
      layers,
      metadata: {
        shot_id: shot.shot_id,
        composition_rule: shot.composition_rule,
        visual_hierarchy: shot.visual_hierarchy,
        camera_move: shot.camera_direction.move,
        camera_notes: shot.camera_direction.notes,
        choreography: shot.choreography,
        emotional_intensity: shot.emotional_intensity,
        recurring_object_ids: shot.recurring_object_ids,
      },
    });

    markers.push({
      marker_id: `mk_${shot.shot_id}`,
      kind: 'chapter',
      frame: globalCursor,
      label: shot.title || shot.shot_id,
    });

    if (shot.narration_text) {
      audioTracks.push({
        track_id: `vo_${shot.shot_id}`,
        kind: 'voiceover',
        tts_text: shot.narration_text,
        start_frame: globalCursor,
        end_frame: globalCursor + dur,
        volume: 1.0,
        normalize_lufs: sb.sound_direction.target_lufs,
      });
    }
    globalCursor += dur;
  }

  const timeline = {
    schema_version: SCHEMA_VERSION,
    title: sb.brief.title,
    description: `${sb.brief.goal} (direction: ${dirId})`,
    fps,
    width,
    height,
    aspect_preset: sb.brief.aspect_ratio,
    seed: Number.parseInt(crypto.createHash('sha256').update(dirId).digest('hex').slice(0, 6), 16),
    background_color: pal.bg_primary,
    language: sb.brief.language,
    master_audio: {
      normalize_lufs: sb.sound_direction.target_lufs,
      true_peak_db: -1.5,
      lra: 11,
      two_pass_loudnorm: true,
      sample_rate: 48000,
    },
    markers,
    audio_tracks: audioTracks,
    scenes,
    creative_direction: {
      storyboard_id: sb.storyboard_id || null,
      creative_direction_id: dirId,
      preset_starting_point: sb.preset_starting_point || null,
      target_audience: sb.brief.target_audience,
      tone: sb.brief.tone,
      motion_language: sb.visual_identity.motion_language,
      lighting_mood: sb.visual_identity.lighting_mood,
      continuity_rules: sb.continuity_rules,
      reference_profile_attached: Boolean(sb.brief.reference_profile),
    },
  };

  return TimelineV5.parse(timeline);
}

export function generateStoryboardId() {
  return `sb_${crypto.randomBytes(8).toString('hex')}`;
}
