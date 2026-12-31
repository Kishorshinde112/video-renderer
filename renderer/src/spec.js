// Project spec: the one contract every agent (n8n, MCP clients, humans) writes.
import { z } from 'zod';

const text = (max) => z.string().min(1).max(max);
const background = z.object({
  type: z.enum(['color', 'image', 'video']).default('color'),
  src: z.string().max(2000).optional().describe('http(s) URL or a file name in the library folder'),
  color: z.string().max(40).optional(),
}).describe('Scene background. Images get a slow push-in; videos play muted.');

export const MOTION = z.enum(['calm', 'lively', 'energetic']);
export const MOTION_INFO = {
  calm: 'Slow, smooth, small movements. Corporate, documentary, serious topics.',
  lively: 'Default. Snappy reveals with moderate movement.',
  energetic: 'Fast, bouncy, big movements, scene punch-in, stronger push-in on images. Social media, promos, kids.',
};

const src = z.string().min(1).max(2000).describe('http(s) URL or the name of a file in the asset library');
const audioFile = z.object({ src }).describe('Your own recorded voice-over file');

const WPM = z.number().int().min(80).max(260);
export const DEFAULT_WPM = { calm: 130, lively: 150, energetic: 170 };

const common = {
  wpm: WPM.optional().describe('Override the project speaking pace for this scene.'),
  motion: MOTION.optional().describe('Override the project motion for this scene only.'),
  narration: z.string().max(1200).optional().describe('Voice-over text for this scene. Spoken by the TTS voice, or (with your own audio) used as the caption text. Drives scene length and captions.'),
  audio: audioFile.optional().describe('Use this recorded file as the voice-over of this scene instead of TTS. Scene length follows the file; captions follow the spoken words.'),
  duration: z.number().min(1.5).max(60).optional().describe('Seconds. Default: narration length + 0.9 s, minimum 3 s.'),
  background: background.optional(),
};

// ---- procedural 3D (rendered by engine3d/ with ModernGL, composited under HyperFrames text, labels and captions)
const v3 = z.tuple([z.number(), z.number(), z.number()]);
const cue = z.union([z.number().min(0), z.string().min(1).max(40)])
  .describe('Seconds from the scene start, or a word from this scene\'s narration: the moment that word is spoken');
export const KITS3D = {
  centrifugal_pump: {
    description: 'End-suction centrifugal pump on a baseplate with motor: volute casing, semi-open impeller (backward-curved vanes), suction and discharge nozzles, bearing frame, shaft, coupling. Has an animated quarter cutaway and a pressure-coloured fluid model (suction -> eye -> vanes -> volute -> discharge).',
    anchors: ['suction', 'eye', 'impeller', 'vane_tip', 'volute', 'discharge', 'shaft', 'bearing_frame', 'coupling', 'motor'],
    objects: ['impeller', 'volute', 'front_cover', 'back_cover', 'suction', 'suction_flange', 'discharge_flange', 'bearing_frame', 'shaft', 'coupling', 'motor', 'fan_cover', 'terminal_box', 'baseplate', 'casing_foot', 'frame_foot', 'motor_feet'],
    options: { rpm: 'visual impeller speed (default 42; real 1450-2900 rpm would strobe on video)', vanes: 'number of vanes (default 6)', casing: 'material', motor: 'material', impeller: 'material' },
  },
};
export const MATERIALS3D = ['painted_blue', 'painted_red', 'painted_gray', 'painted_yellow', 'cast_iron', 'steel', 'brushed_steel', 'chrome', 'bronze', 'copper', 'aluminium', 'rubber', 'plastic_white', 'plastic_black', 'concrete'];
export const SKY_PRESETS3D = ['studio_dark', 'studio_light', 'dawn', 'morning', 'noon', 'sunset', 'night'];
export const ACTOR_ACTIONS3D = ['idle', 'walk', 'run', 'cycle', 'sit', 'teach', 'eat', 'bath', 'sleep', 'wake'];
export const SHAPES3D = { box: 'params.size [x,y,z]', rounded_box: 'params.size', cylinder: 'params.radius, height (axis z)', tube: 'params.radius, inner, height',
  sphere: 'params.radius', torus: 'params.radius, thickness', capsule: 'params.radius, height (axis z)', cone: 'params.radius, height (axis z)',
  dome: 'params.radius (upper hemisphere)', mesh: 'params.path (.obj file path or library asset), normalize',
  gear: 'params.teeth, module, width, bore (axis z)', finned_cylinder: 'params.radius, height, fins',
  impeller: 'params.radius, vanes', pipe: 'params.path [[x,y,z],...], radius, inner' };
const object3d = z.object({
  id: z.string().max(40).describe('Kit part id to restyle/animate, or a new id'),
  shape: z.enum(Object.keys(SHAPES3D)).optional().describe('Omit to restyle a kit part'),
  params: z.record(z.any()).optional(),
  material: z.enum(MATERIALS3D).optional(), color: v3.optional().describe('linear RGB 0-1 override'), emissive: v3.optional().describe('linear RGB glow; values > 1 trigger bloom'),
  metallic: z.number().min(0).max(1).optional(), roughness: z.number().min(0).max(1).optional(),
  texture: z.string().max(200).optional().describe('image asset name: albedo texture'),
  position: v3.optional(), rotation: v3.optional().describe('degrees'), scale: z.union([z.number(), v3]).optional(), parent: z.string().max(40).optional(),
  spin: z.object({ axis: v3.default([0, 0, 1]), rpm: z.number().min(-600).max(600) }).optional(),
  keys: z.array(z.object({ at: cue, position: v3.optional(), rotation: v3.optional(), opacity: z.number().min(0).max(1).optional() })).max(24).optional(),
  clip: z.boolean().optional().describe('Include in the animated cutaway'),
});
const actor3d = z.object({
  id: z.string().max(40),
  action: z.enum(ACTOR_ACTIONS3D).default('idle'),
  actions: z.array(z.object({ at: cue, action: z.enum(ACTOR_ACTIONS3D) })).max(16).optional(),
  position: v3.optional(),
  yaw: z.number().optional().describe('degrees around Y; omitted on moving keys auto-faces travel direction'),
  scale: z.number().min(0.2).max(5).optional(),
  shirt: v3.optional(), pants: v3.optional(), skin: v3.optional(), hair: v3.optional(), shoes: v3.optional(),
  backpack: z.boolean().optional(), backpack_color: v3.optional(),
  bike: z.object({ color: v3.optional() }).nullable().optional().describe('Attach a 3D bicycle with spinning spoked wheels & pedaling IK'),
  keys: z.array(z.object({ at: cue, position: v3.optional(), yaw: z.number().optional(), action: z.enum(ACTOR_ACTIONS3D).optional() })).max(24).optional(),
});
const label3d = z.object({ text: text(40), sub: text(60).optional(), anchor: z.union([z.string().max(40), v3]).describe('Kit anchor, actor_<id>, or 3D point'),
  at: cue, until: cue.optional() });

export const BLOCKS = {
  colab_v4: z.object({block:z.literal('colab_v4'),scene:z.enum(['ship','deck','seal','pivot','lift','wheel','open','out','pump']),heading:text(65),narration:text(450)}).strict().describe('Studio V4 Colab T4. Use only colab_v4 blocks, landscape, TTS and captions. Preview 720p or final 1080p MP4. Requires server Colab auth. No CPU fallback.'),
  scene3d: z.object({ ...common, block: z.literal('scene3d'), kicker: text(60).optional(), heading: text(80).optional(),
    kit: z.enum(Object.keys(KITS3D)).optional(), kit_options: z.record(z.any()).optional(),
    objects: z.array(object3d).max(60).optional(), hide: z.array(z.string().max(40)).max(30).optional(),
    actors: z.array(actor3d).max(12).optional().describe('Articulated 3D characters with walk/run/cycle/sit/teach/eat/bath/sleep/wake animations and optional 3D bicycles'),
    flows: z.array(z.object({ path: z.array(v3).min(2).max(40), count: z.number().int().min(10).max(3000).default(400), speed: z.number().min(0.05).max(20).default(1),
      color: v3.optional(), size: z.number().min(0.005).max(0.2).optional(), spread: z.number().min(0).max(2).optional(), at: cue.optional(), until: cue.optional() })).max(8).optional()
      .describe('Particle streams along a path (pipes, air, current)'),
    camera: z.array(z.object({ at: cue, pos: v3, target: v3, fov: z.number().min(10).max(90).default(35) })).max(16).optional()
      .describe('Camera keys; smooth spline between them. Omit to use the kit shot plan'),
    cut: z.object({ at: cue, until: cue.optional() }).nullable().optional().describe('When the kit cutaway opens; null = never'),
    flow: z.object({ at: cue, until: cue.optional() }).nullable().optional().describe('When the kit fluid runs; null = never'),
    labels: z.array(label3d).max(10).optional().describe('Callouts that follow a 3D point on screen'),
    highlight: z.array(z.object({ object: z.string().max(40), at: cue, until: cue.optional() })).max(12).optional().describe('Rim glow on a part'),
    background: z.enum(['dark', 'light']).default('dark'),
    sky: z.enum(SKY_PRESETS3D).optional().describe('Time-of-day sky and lighting preset for realistic look'),
    sky_keys: z.array(z.object({ at: cue, preset: z.enum(SKY_PRESETS3D) })).max(8).optional().describe('Animate sky and sun angle over time'),
    look: z.enum(['technical', 'realistic']).default('technical')
      .describe('technical = flat blueprint shading with edge lines, realistic = metal/paint materials, shadows, reflections'),
    chapters: z.array(z.object({ at: cue, title: text(50) })).max(8).optional()
      .describe('Step titles shown top-left as "01 / 05 Title", switching on the cue; also marks the progress bar') })
    .describe('Colab T4 GPU 3D. Use scene3d for custom objects, animated actors, keyframed cameras, kits, particles and tracked labels. Mix with 2D blocks. No CPU fallback. Keep colab_v4 separate.'),

  title: z.object({ block: z.literal('title'), kicker: text(60).optional(), heading: text(80), subheading: text(160).optional(), ...common })
    .describe('Hero title card with kinetic word reveal. Use for openings and chapter starts.'),
  media: z.object({ block: z.literal('media'), heading: text(80).optional(), subheading: text(160).optional(), ...common })
    .describe('Full-frame image or video (set background) with an optional lower-third title. Use for b-roll and visuals.'),
  bullets: z.object({ block: z.literal('bullets'), heading: text(80), items: z.array(text(90)).min(2).max(5), ...common })
    .describe('Heading plus 2-5 points revealed one by one. Use for lists, steps, features.'),
  stat: z.object({ block: z.literal('stat'), value: z.number(), prefix: z.string().max(4).optional(), suffix: z.string().max(12).optional(),
    decimals: z.number().int().min(0).max(2).optional(), label: text(120), ...common })
    .describe('One big animated number with a label. Use for a key figure.'),
  chart: z.object({ block: z.literal('chart'), heading: text(80), unit: z.string().max(12).optional(),
    data: z.array(z.object({ label: text(24), value: z.number().min(0) })).min(2).max(8),
    highlight: z.number().int().min(0).optional().describe('Index of the bar to emphasise'), ...common })
    .describe('Animated bar chart, 2-8 bars, with values.'),
  callout: z.object({ block: z.literal('callout'), heading: text(80).optional(), label: text(40), sublabel: text(80).optional(),
    x: z.number().min(0).max(1).describe('Point to mark, 0-1 across the frame'), y: z.number().min(0).max(1).describe('0-1 down the frame'), ...common })
    .describe('Marks one point of an image/video background with a ring, leader line and label box. Set background.'),
  end: z.object({ block: z.literal('end'), heading: text(80), subheading: text(160).optional(), cta: text(60).optional(), ...common })
    .describe('Closing card with optional call to action.'),
};

export const Scene = z.discriminatedUnion('block', Object.values(BLOCKS));

export const Spec = z.object({
  title: text(120),
  format: z.enum(['landscape', 'portrait', 'square']).default('landscape').describe('landscape 1920x1080, portrait 1080x1920, square 1080x1080'),
  style: z.enum(['midnight', 'daylight']).default('midnight'),
  wpm: WPM.optional().describe('Speaking pace in words per minute (80-260). Sets voice speed and, without a voice, how long each scene stays. Default by motion: calm 130, lively 150 (natural voice speed), energetic 170. "Faster" = raise it, "slower" = lower it.'),
  motion: MOTION.default('lively').describe('Animation energy: calm, lively (default) or energetic. "More animation" = energetic, "less/smoother" = calm.'),
  language: z.enum(['en', 'hi', 'mr']).default('en'),
  voice: z.string().max(60).nullable().optional().describe('Edge voice id, e.g. en-US-AndrewNeural, hi-IN-SwaraNeural, mr-IN-AarohiNeural. null = no voice-over.'),
  voiceover: audioFile.optional().describe('One recorded voice-over for the whole video. It is split across scenes in proportion to their narration word counts (give every scene its narration). Overrides TTS.'),
  music: z.object({ src, volume: z.number().min(0).max(1).default(0.15).describe('0-1, relative to the voice'), duck: z.boolean().default(true).describe('Lower the music while someone speaks') })
    .optional().describe('Background music; loops to the video length and fades out at the end.'),
  captions: z.boolean().default(true),
  brand: z.string().max(60).optional().describe('Small label shown top-left on every scene'),
  scenes: z.array(Scene).min(1).max(60),
});

export const DEFAULT_VOICE = { en: 'en-US-AndrewNeural', hi: 'hi-IN-SwaraNeural', mr: 'mr-IN-AarohiNeural' };
export const FORMATS = { landscape: [1920, 1080], portrait: [1080, 1920], square: [1080, 1080] };
