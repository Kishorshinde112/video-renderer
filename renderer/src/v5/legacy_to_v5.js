// Reusable Legacy-to-V5 Compiler & Responsive Portrait/Landscape/Square Layout Engine.
// Preserves full legacy Studio spec compatibility (title, bullets, end, media, stat, chart,
// callout, scene3d, kicker, subheading, items, cta, brand, voice, wpm, music, captions)
// while compiling to independent, editable V5 layers with measured TTS durations,
// bundled audio assets, word-timed short captions, and proportional preview scaling.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { SCHEMA_VERSION, TimelineV5 } from './schema.js';

const STUDIO_ROOT = '/data/spikes/studio';
const FF_BIN = '/data/video-studio/bin';
const TTS_PY = '/data/video-studio/.venv/bin/python';
const TTS_SCRIPT = path.join(STUDIO_ROOT, 'tts.py');
const VOICE_CACHE_DIR = path.join(STUDIO_ROOT, 'cache', 'voice');

export const DEFAULT_LEGACY_VOICE = {
  en: 'en-US-AndrewNeural',
  hi: 'hi-IN-SwaraNeural',
  mr: 'mr-IN-AarohiNeural',
};
export const DEFAULT_LEGACY_WPM = { calm: 130, lively: 150, energetic: 170 };
const NATURAL_WPM = 150;
const LEAD_SEC = 0.35;
const TAIL_SEC = 0.85;
const MIN_SILENT_SCENE_SEC = 3.0;
const MIN_ANY_SCENE_SEC = 1.5;

export const LEGACY_STYLES = {
  midnight: {
    bg: '#06121F',
    bg2: '#0B2239',
    text: '#F2F8FA',
    sub: '#BBD1DF',
    mute: '#9BB4C7',
    accent: '#5EF0D2',
    accent2: '#FFB547',
    accentText: '#06121F',
    cardFill: 'rgba(8,22,38,0.78)',
    cardStroke: 'rgba(94,240,210,0.34)',
    kickerFill: 'rgba(94,240,210,0.16)',
    captionFill: 'rgba(4,10,18,0.88)',
    captionText: '#F8FAFC',
    barTrack: 'rgba(255,255,255,0.22)',
  },
  daylight: {
    bg: '#F4F1EA',
    bg2: '#E9E2D4',
    text: '#14171C',
    sub: '#363C47',
    mute: '#505866',
    accent: '#E4572E',
    accent2: '#2E5EAA',
    accentText: '#FFFFFF',
    cardFill: 'rgba(255,255,255,0.92)',
    cardStroke: 'rgba(20,23,28,0.18)',
    kickerFill: 'rgba(228,87,46,0.14)',
    captionFill: 'rgba(20,23,28,0.88)',
    captionText: '#F8FAFC',
    barTrack: 'rgba(20,23,28,0.16)',
  },
};

function stableHash(input, len = 12) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, len);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function safeEven(n, min = 64) {
  return Math.max(min, Math.round(Number(n) / 2) * 2);
}

function sanitizeId(raw, fallback = 'legacy') {
  const s = String(raw || fallback).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  return (s || fallback).slice(0, 32);
}

export function rateForWpm(wpm) {
  const w = Number(wpm) || NATURAL_WPM;
  // schema.js AudioTrack.tts_rate validates /^[+-]\d{1,2}%$/
  const pct = clamp(Math.round((w / NATURAL_WPM - 1) * 100), -50, 99);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

function lightenHex(hex, amount = 0.08) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return hex || '#0B2239';
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  const mix = (c) => Math.round(c + (255 - c) * amount);
  const hx = (c) => clamp(c, 0, 255).toString(16).padStart(2, '0');
  return `#${hx(mix(r))}${hx(mix(g))}${hx(mix(b))}`;
}

function darkenHex(hex, amount = 0.22) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return hex || '#06121F';
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  const mix = (c) => Math.round(c * (1 - amount));
  const hx = (c) => clamp(c, 0, 255).toString(16).padStart(2, '0');
  return `#${hx(mix(r))}${hx(mix(g))}${hx(mix(b))}`;
}

function isLightBgHex(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return false;
  const r = parseInt(m[1].slice(0, 2), 16) / 255;
  const g = parseInt(m[1].slice(2, 4), 16) / 255;
  const b = parseInt(m[1].slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.52;
}

/** Deterministic word-wrap estimator matching validator.js width heuristic + safety margin. */
function estimateWrappedLines(text, fontSize, maxWidth) {
  const raw = String(text || '').trim();
  if (!raw) return { lines: 1, estWidth: 0 };
  const charFactor = /[\u0900-\u097F]/.test(raw) ? 0.62 : 0.58;
  const estCharW = Math.max(1, fontSize * charFactor);
  const maxChars = Math.max(6, Math.floor(Math.max(40, maxWidth) / estCharW));
  let totalLines = 0;
  let widest = 0;
  for (const para of raw.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      totalLines += 1;
      continue;
    }
    let cur = '';
    for (const w of words) {
      const cand = cur ? `${cur} ${w}` : w;
      if (cur && cand.length > maxChars) {
        totalLines += 1;
        widest = Math.max(widest, cur.length * estCharW);
        cur = w;
      } else {
        cur = cand;
      }
      // Very long single word forces wrap
      if (cur.length > maxChars) {
        const extra = Math.ceil(cur.length / maxChars) - 1;
        totalLines += extra;
        widest = Math.max(widest, maxChars * estCharW);
        cur = cur.slice(extra * maxChars);
      }
    }
    if (cur) {
      totalLines += 1;
      widest = Math.max(widest, cur.length * estCharW);
    }
  }
  return {
    lines: Math.max(1, totalLines),
    estWidth: Math.min(maxWidth, Math.ceil(widest)),
  };
}

function measureTextBox(text, fontSize, maxWidth, lineHeight = 1.24) {
  const { lines, estWidth } = estimateWrappedLines(text, fontSize, maxWidth);
  const h = Math.ceil(lines * fontSize * lineHeight) + 6;
  return { lines, w: Math.min(maxWidth, Math.max(60, estWidth)), h };
}

/** Auto-shrink fontSize until wrapped text fits within maxLines and maxHeight. */
function fitFontSize(text, preferred, minSize, maxWidth, maxLines, maxHeight, lineHeight = 1.22) {
  let fs = Math.round(preferred);
  while (fs > minSize) {
    const m = measureTextBox(text, fs, maxWidth, lineHeight);
    if (m.lines <= maxLines && m.h <= maxHeight) return { fontSize: fs, ...m };
    fs -= 2;
  }
  const m = measureTextBox(text, minSize, maxWidth, lineHeight);
  return { fontSize: minSize, ...m };
}

/** Build short readable caption pages driven by measured word timestamps (never full paragraph). */
function buildCaptionPages(narration, words, voDurSec, { isPortrait, fps, leadFrames, sceneDurFrames }) {
  const rawWords = String(narration || '').split(/\s+/).filter(Boolean);
  if (!rawWords.length) return [];

  // Align words to measured timestamps or distribute cleanly across voDurSec
  let timed = [];
  if (Array.isArray(words) && words.length === rawWords.length) {
    timed = rawWords.map((w, k) => ({
      w,
      t: Math.max(0, Number(words[k].t ?? 0)),
      d: Math.max(0.06, Number(words[k].d ?? 0.2)),
    }));
  } else if (Array.isArray(words) && words.length > 0) {
    const t0 = Math.max(0, Number(words[0].t ?? 0));
    const last = words[words.length - 1];
    const t1 = Math.max(t0 + 0.3, Number(last.t ?? 0) + Number(last.d ?? 0.25));
    const step = (t1 - t0) / rawWords.length;
    timed = rawWords.map((w, k) => ({ w, t: t0 + k * step, d: step }));
  } else {
    const dur = Math.max(0.8, voDurSec || (rawWords.length / NATURAL_WPM) * 60);
    const step = dur / rawWords.length;
    timed = rawWords.map((w, k) => ({ w, t: k * step, d: step }));
  }

  const maxWordsPerPage = isPortrait ? 5 : 8;
  const maxCharsPerPage = isPortrait ? 32 : 52;
  const pages = [];
  let cur = [];
  let curChars = 0;

  for (let i = 0; i < timed.length; i += 1) {
    const item = timed[i];
    const addLen = (cur.length ? 1 : 0) + item.w.length;
    if (cur.length && (cur.length >= maxWordsPerPage || curChars + addLen > maxCharsPerPage)) {
      pages.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(item);
    curChars += (cur.length > 1 ? 1 : 0) + item.w.length;
    const isPunctBreak = /[.,!?;:\u0964\u2014]$/.test(item.w) && cur.length >= 2;
    if (isPunctBreak && i < timed.length - 1) {
      pages.push(cur);
      cur = [];
      curChars = 0;
    }
  }
  if (cur.length) pages.push(cur);
  // Avoid orphan 1-word trailing caption card (e.g. "book.") by merging when compact
  if (pages.length >= 2 && pages[pages.length - 1].length === 1) {
    const last = pages[pages.length - 1];
    const prev = pages[pages.length - 2];
    const prevChars = prev.map((x) => x.w).join(' ').length;
    if (prev.length <= maxWordsPerPage && prevChars + 1 + last[0].w.length <= maxCharsPerPage + 8) {
      prev.push(last[0]);
      pages.pop();
    }
  }

  // Convert to strictly disjoint integer frame ranges inside [leadFrames, sceneDurFrames]
  const out = [];
  const lastEndMax = Math.max(leadFrames + 1, sceneDurFrames - 2);
  for (let p = 0; p < pages.length; p += 1) {
    const pg = pages[p];
    const nextPg = pages[p + 1];
    let sf = leadFrames + Math.max(0, Math.round(pg[0].t * fps) - 1);
    const lastW = pg[pg.length - 1];
    let ef = nextPg
      ? leadFrames + Math.max(0, Math.round(nextPg[0].t * fps) - 1)
      : leadFrames + Math.ceil(Math.max(voDurSec || 0, lastW.t + lastW.d) * fps) + 4;
    if (out.length && sf < out[out.length - 1].end_frame) {
      sf = out[out.length - 1].end_frame;
    }
    sf = clamp(sf, 0, Math.max(0, lastEndMax - 1));
    ef = clamp(Math.max(sf + 1, ef), sf + 1, lastEndMax);
    if (ef > sf) {
      out.push({
        text: pg.map((x) => x.w).join(' '),
        start_frame: sf,
        end_frame: ef,
      });
    }
  }
  return out;
}

/** Motion curve preset mapping from legacy calm/lively/energetic. */
function motionConfig(name) {
  switch (name) {
    case 'calm':
      return { enterFrames: 18, slidePx: 18, easing: { type: 'ease_out' }, staggerFrames: 12 };
    case 'energetic':
      return { enterFrames: 10, slidePx: 28, easing: { type: 'cubic_bezier', bezier: [0.16, 1, 0.3, 1] }, staggerFrames: 8 };
    default:
      return { enterFrames: 13, slidePx: 22, easing: { type: 'ease_out' }, staggerFrames: 10 };
  }
}

function slideUpKf(targetY, startF, durF, dy, easing) {
  const f0 = Math.max(0, Math.round(startF));
  const f1 = f0 + Math.max(2, Math.round(durF));
  return {
    'transform.y': {
      keyframes: [
        { frame: f0, value: Math.round(targetY + dy), easing },
        { frame: f1, value: Math.round(targetY) },
      ],
    },
    opacity: {
      keyframes: [
        { frame: f0, value: 0.25, easing },
        { frame: f1, value: 1 },
      ],
    },
  };
}

function popInKf(startF, durF, targetOpacity = 1) {
  const f0 = Math.max(0, Math.round(startF));
  const f1 = f0 + Math.max(2, Math.round(durF));
  return {
    opacity: {
      keyframes: [
        { frame: f0, value: Math.min(0.25, targetOpacity), easing: { type: 'ease_out' } },
        { frame: f1, value: targetOpacity },
      ],
    },
  };
}

function scaleKfValue(val, sx, sy, su, isY) {
  if (typeof val === 'number') return Number((val * (isY ? sy : sx)).toFixed(2));
  if (Array.isArray(val)) {
    return val.map((item, i) => (typeof item === 'number' ? Number((item * (i === 1 ? sy : i === 0 ? sx : su)).toFixed(2)) : item));
  }
  return val;
}

/**
 * Proportionally scale a V5 timeline (coordinates, sizes, fonts, paddings, radii, shadows, keyframes)
 * to a target resolution so half-res previews preserve exact full-res composition and safe margins.
 */
export function scaleTimelineResolution(timeline, targetWidth, targetHeight) {
  const cloned = structuredClone(timeline);
  const origW = Math.max(1, Number(cloned.width || 1920));
  const origH = Math.max(1, Number(cloned.height || 1080));
  const dstW = safeEven(targetWidth, 64);
  const dstH = safeEven(targetHeight, 64);
  if (dstW === origW && dstH === origH) return cloned;

  const sx = dstW / origW;
  const sy = dstH / origH;
  const su = Math.min(sx, sy);

  const scaleLayer = (ly) => {
    if (!ly || typeof ly !== 'object') return;
    if (ly.transform && typeof ly.transform === 'object') {
      if (typeof ly.transform.x === 'number') ly.transform.x = Number((ly.transform.x * sx).toFixed(2));
      if (typeof ly.transform.y === 'number') ly.transform.y = Number((ly.transform.y * sy).toFixed(2));
    }
    if (typeof ly.width === 'number') ly.width = Number((ly.width * sx).toFixed(2));
    if (typeof ly.height === 'number') ly.height = Number((ly.height * sy).toFixed(2));
    if (typeof ly.corner_radius === 'number') ly.corner_radius = Number((ly.corner_radius * su).toFixed(2));
    if (typeof ly.stroke_width === 'number') ly.stroke_width = Math.max(0.5, Number((ly.stroke_width * su).toFixed(2)));
    if (typeof ly.blur === 'number') ly.blur = Number((ly.blur * su).toFixed(2));
    if (ly.shadow && typeof ly.shadow === 'object') {
      if (typeof ly.shadow.x === 'number') ly.shadow.x = Number((ly.shadow.x * sx).toFixed(2));
      if (typeof ly.shadow.y === 'number') ly.shadow.y = Number((ly.shadow.y * sy).toFixed(2));
      if (typeof ly.shadow.blur === 'number') ly.shadow.blur = Number((ly.shadow.blur * su).toFixed(2));
    }
    if (ly.glow && typeof ly.glow === 'object' && typeof ly.glow.radius === 'number') {
      ly.glow.radius = Number((ly.glow.radius * su).toFixed(2));
    }
    if (ly.glass && typeof ly.glass === 'object') {
      if (typeof ly.glass.blur_radius === 'number') ly.glass.blur_radius = clamp(Number((ly.glass.blur_radius * su).toFixed(2)), 1, 60);
      if (typeof ly.glass.border_width === 'number') ly.glass.border_width = Number((ly.glass.border_width * su).toFixed(2));
    }
    if (ly.text_style && typeof ly.text_style === 'object') {
      const ts = ly.text_style;
      if (typeof ts.font_size === 'number') ts.font_size = Math.max(8, Number((ts.font_size * su).toFixed(2)));
      if (typeof ts.max_width === 'number') ts.max_width = Math.max(20, Number((ts.max_width * sx).toFixed(2)));
      if (typeof ts.letter_spacing === 'number') ts.letter_spacing = Number((ts.letter_spacing * sx).toFixed(2));
      if (typeof ts.slide_y_px === 'number') ts.slide_y_px = Number((ts.slide_y_px * sy).toFixed(2));
      if (ts.text_backdrop && typeof ts.text_backdrop === 'object') {
        const tb = ts.text_backdrop;
        if (typeof tb.padding_x === 'number') tb.padding_x = Number((tb.padding_x * sx).toFixed(2));
        if (typeof tb.padding_y === 'number') tb.padding_y = Number((tb.padding_y * sy).toFixed(2));
        if (typeof tb.radius === 'number') tb.radius = Number((tb.radius * su).toFixed(2));
      }
      if (ts.auto_fit && typeof ts.auto_fit === 'object') {
        if (typeof ts.auto_fit.min_font_size === 'number') ts.auto_fit.min_font_size = Math.max(12, Number((ts.auto_fit.min_font_size * su).toFixed(2)));
        if (typeof ts.auto_fit.max_font_size === 'number') ts.auto_fit.max_font_size = Math.max(16, Number((ts.auto_fit.max_font_size * su).toFixed(2)));
      }
    }
    if (ly.particles && typeof ly.particles === 'object' && typeof ly.particles.size === 'number') {
      ly.particles.size = Math.max(0.5, Number((ly.particles.size * su).toFixed(2)));
    }
    if (ly.motion_path && Array.isArray(ly.motion_path.points)) {
      ly.motion_path.points = ly.motion_path.points.map((pt) => [
        Number((pt[0] * sx).toFixed(2)),
        Number((pt[1] * sy).toFixed(2)),
        pt[2] ?? 0,
      ]);
    }
    if (ly.keyframes && typeof ly.keyframes === 'object') {
      for (const [kname, track] of Object.entries(ly.keyframes)) {
        if (!track || !Array.isArray(track.keyframes)) continue;
        const isX = kname === 'x' || kname === 'transform.x' || kname === 'width';
        const isY = kname === 'y' || kname === 'transform.y' || kname === 'height';
        const isF = kname === 'font_size';
        if (!isX && !isY && !isF) continue;
        for (const kf of track.keyframes) {
          if (kf && kf.value !== undefined) {
            if (isF && typeof kf.value === 'number') {
              kf.value = Math.max(8, Number((kf.value * su).toFixed(2)));
            } else {
              kf.value = scaleKfValue(kf.value, sx, sy, su, isY);
            }
          }
        }
      }
    }
  };

  cloned.width = dstW;
  cloned.height = dstH;
  for (const sc of cloned.scenes || []) {
    for (const ly of sc.layers || []) scaleLayer(ly);
  }
  for (const ly of cloned.persistent_layers || []) scaleLayer(ly);
  for (const nc of cloned.nested_compositions || []) {
    nc.width = Math.max(64, Math.round(nc.width * sx));
    nc.height = Math.max(64, Math.round(nc.height * sy));
    for (const ly of nc.layers || []) scaleLayer(ly);
  }
  return TimelineV5.parse(cloned);
}

/**
 * Deterministically convert a legacy v0.1 Studio project JSON into an editable TimelineV5.
 * Synchronous & backward-compatible; accepts optional pre-measured audio/asset bindings.
 */
export function importLegacyProjectToV5(legacyProject, opts = {}) {
  const spec = legacyProject?.spec || legacyProject || {};
  const pid = sanitizeId(legacyProject?.id || stableHash(spec.title || 'legacy', 12));
  const fps = Math.max(1, Number(opts.fps || 25));
  const format = spec.format || 'landscape';
  const [W, H] = format === 'portrait' ? [1080, 1920] : format === 'square' ? [1080, 1080] : [1920, 1080];
  const aspect_preset = format === 'portrait' ? '9:16' : format === 'square' ? '1:1' : '16:9';
  const isPortrait = format === 'portrait';
  const isSquare = format === 'square';
  const language = ['en', 'hi', 'mr'].includes(spec.language) ? spec.language : 'en';
  const isDeva = language === 'hi' || language === 'mr';
  const voice = spec.voice === null ? null : (spec.voice || DEFAULT_LEGACY_VOICE[language] || DEFAULT_LEGACY_VOICE.en);
  const styleName = spec.style === 'daylight' ? 'daylight' : 'midnight';
  const pal = LEGACY_STYLES[styleName];
  const captionsEnabled = spec.captions !== false;
  const rawScenes = Array.isArray(spec.scenes) ? spec.scenes : [];
  const measuredAudio = Array.isArray(opts.measuredAudio) ? opts.measuredAudio : [];
  const bundledAssets = opts.bundledAssets && typeof opts.bundledAssets === 'object' ? opts.bundledAssets : {};

  // Check if any scene carries narration so we reserve caption zone consistently
  const anyNarration = rawScenes.some((s) => String(s?.narration || '').trim().length > 0);
  const safeLeft = Math.ceil(W * (isPortrait ? 0.065 : 0.055));
  const safeRight = Math.floor(W * (isPortrait ? 0.935 : 0.945));
  const contentW = safeRight - safeLeft;
  const safeTop = Math.ceil(H * (isPortrait ? 0.105 : 0.065));
  const safeBottom = Math.floor(H * (isPortrait ? 0.87 : 0.92));

  const reserveCap = captionsEnabled && anyNarration;
  const capFontSize = isPortrait ? 42 : isSquare ? 34 : 34;
  const capPadX = isPortrait ? 24 : 26;
  const capPadY = isPortrait ? 14 : 12;
  const capBoxMaxW = Math.min(contentW - 24, isPortrait ? 890 : 1480);
  const capZoneH = reserveCap ? (isPortrait ? 210 : 145) : 0;
  const capZoneBottom = safeBottom - 16;
  const capZoneTop = capZoneBottom - capZoneH;
  const contentBottom = reserveCap ? capZoneTop - 44 : safeBottom;
  const contentTop = spec.brand ? safeTop + (isPortrait ? 58 : 48) : safeTop;
  const contentH = Math.max(240, contentBottom - contentTop);

  const fontStack = isDeva ? 'Noto Sans Devanagari' : 'Inter';
  const leadFrames = Math.round(LEAD_SEC * fps);

  const scenes = [];
  const audio_tracks = [];
  const voTrackIds = [];
  let globalCursor = 0;

  for (let idx = 0; idx < rawScenes.length; idx += 1) {
    const sc = rawScenes[idx] || {};
    const sid = `sc_${pid}_${String(idx).padStart(2, '0')}`;
    const lyPrefix = `ly_${pid}_${String(idx).padStart(2, '0')}`;
    const block = sc.block || 'title';
    const is3d = block === 'scene3d' || block === 'colab_v4';
    const scMotion = motionConfig(sc.motion || spec.motion || 'lively');
    const scWpm = Number(sc.wpm || spec.wpm || DEFAULT_LEGACY_WPM[sc.motion || spec.motion || 'lively'] || NATURAL_WPM);
    const narration = String(sc.narration || '').trim();
    const ma = measuredAudio[idx] || null;

    // 1. Duration strictly derived from measured TTS audio (or WPM estimate if synchronous)
    let voDurSec = 0;
    if (ma && Number(ma.dur) > 0) {
      voDurSec = Number(ma.dur);
    } else if (narration) {
      const wcount = narration.split(/\s+/).filter(Boolean).length;
      voDurSec = Math.max(1.0, (wcount / Math.max(80, scWpm)) * 60);
    }
    const hasExplicitDur = sc.duration != null && Number.isFinite(Number(sc.duration)) && Number(sc.duration) > 0;
    const isContinuousVo = Boolean(ma?.continuous);
    const needSec = voDurSec > 0 ? (isContinuousVo ? voDurSec : (LEAD_SEC + voDurSec + TAIL_SEC)) : MIN_SILENT_SCENE_SEC;
    let durSec = hasExplicitDur ? Number(sc.duration) : needSec;
    if (!hasExplicitDur && voDurSec > 0 && durSec < needSec) durSec = needSec;
    durSec = Math.max(MIN_ANY_SCENE_SEC, Math.round(durSec * fps) / fps);
    const durFrames = Math.max(1, Math.round(durSec * fps));
    const sceneLeadFrames = isContinuousVo ? 0 : leadFrames;

    // 2. Scene background color & palette harmony
    const bgHex = sc.background?.type === 'color' && /^#[0-9a-f]{3,8}$/i.test(sc.background.color || '')
      ? sc.background.color
      : (typeof sc.background?.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(sc.background.color) ? sc.background.color : pal.bg);
    const lightScene = isLightBgHex(bgHex);
    const textCol = lightScene ? '#14171C' : '#F2F8FA';
    const subCol = lightScene ? '#363C47' : '#C8DCE8';
    const accentCol = lightScene ? '#E4572E' : '#5EF0D2';
    const accent2Col = lightScene ? '#2E5EAA' : '#FFB547';
    const accentTextCol = lightScene ? '#FFFFFF' : '#06121F';
    const cardFill = lightScene ? 'rgba(255,255,255,0.88)' : 'rgba(8,22,38,0.72)';
    const cardStroke = lightScene ? 'rgba(20,23,28,0.18)' : 'rgba(94,240,210,0.34)';
    const kickerFill = lightScene ? 'rgba(228,87,46,0.14)' : 'rgba(94,240,210,0.16)';
    const capFill = lightScene ? 'rgba(20,23,28,0.90)' : 'rgba(4,10,18,0.88)';
    const layers = [];

    // Background gradient (smooth visual depth, matches per-scene background.color)
    const gradEnd = lightScene ? darkenHex(bgHex, 0.06) : lightenHex(bgHex, 0.08);
    layers.push({
      layer_id: `${lyPrefix}_bg_grad`,
      type: 'gradient',
      z_index: 0,
      start_frame: 0,
      end_frame: durFrames,
      allow_overlap: true,
      gradient: {
        kind: 'linear',
        angle: 145,
        stops: [
          { at: 0, color: gradEnd },
          { at: 0.55, color: bgHex },
          { at: 1, color: darkenHex(bgHex, lightScene ? 0.10 : 0.28) },
        ],
      },
    });

    // Optional media background (image or video) with subtle readability scrim
    const bgAssetRef = bundledAssets[`scene_${idx}_bg`] || (sc.background?.type !== 'color' && sc.background?.src ? sc.background.src : null);
    if (bgAssetRef && sc.background?.type === 'image') {
      layers.push({
        layer_id: `${lyPrefix}_bg_img`,
        type: 'image',
        z_index: 1,
        start_frame: 0,
        end_frame: durFrames,
        asset_src: bgAssetRef,
        width: W,
        height: H,
        allow_overlap: true,
        transform: { x: 0, y: 0, z: 0 },
      });
      layers.push({
        layer_id: `${lyPrefix}_bg_scrim`,
        type: 'shape',
        shape_kind: 'rect',
        z_index: 2,
        start_frame: 0,
        end_frame: durFrames,
        width: W,
        height: H,
        fill: lightScene ? 'rgba(244,241,234,0.62)' : 'rgba(4,10,18,0.58)',
        allow_overlap: true,
        transform: { x: 0, y: 0, z: 0 },
      });
    } else if (bgAssetRef && sc.background?.type === 'video') {
      layers.push({
        layer_id: `${lyPrefix}_bg_vid`,
        type: 'video',
        z_index: 1,
        start_frame: 0,
        end_frame: durFrames,
        asset_src: bgAssetRef,
        width: W,
        height: H,
        allow_overlap: true,
        transform: { x: 0, y: 0, z: 0 },
      });
      layers.push({
        layer_id: `${lyPrefix}_bg_vid_scrim`,
        type: 'shape',
        shape_kind: 'rect',
        z_index: 2,
        start_frame: 0,
        end_frame: durFrames,
        width: W,
        height: H,
        fill: lightScene ? 'rgba(244,241,234,0.44)' : 'rgba(4,10,18,0.42)',
        allow_overlap: true,
        transform: { x: 0, y: 0, z: 0 },
      });
    }

    // Subtle decorative accent glow stripe (bottom/top visual rhythm, never overlapping text)
    if (!is3d && block !== 'media') {
      layers.push({
        layer_id: `${lyPrefix}_accent_orb`,
        type: 'shape',
        shape_kind: 'ellipse',
        z_index: 1,
        start_frame: 0,
        end_frame: durFrames,
        width: isPortrait ? 520 : 620,
        height: isPortrait ? 520 : 620,
        fill: lightScene ? 'rgba(228,87,46,0.10)' : 'rgba(94,240,210,0.11)',
        blur: isPortrait ? 110 : 130,
        allow_overlap: true,
        transform: { x: Math.round(W * 0.52), y: Math.round(H * 0.10), z: 0 },
      });
    }

    // Optional project brand badge (top-left, safe margin)
    if (spec.brand) {
      layers.push({
        layer_id: `${lyPrefix}_brand`,
        type: 'text',
        z_index: 12,
        start_frame: 0,
        end_frame: durFrames,
        text: String(spec.brand),
        color: subCol,
        width: Math.min(480, contentW),
        height: 44,
        text_style: {
          font_family: fontStack,
          font_weight: 600,
          font_size: isPortrait ? 26 : 24,
          line_height: 1.2,
          align: 'left',
          wrap: false,
          max_width: Math.min(480, contentW),
          language,
        },
        transform: { x: safeLeft, y: safeTop, z: 0 },
      });
    }

    // 3. Reusable block layout engines
    const pushAccentBar = (idSuffix, x, y, w, startF = 4) => {
      layers.push({
        layer_id: `${lyPrefix}_${idSuffix}`,
        type: 'shape',
        shape_kind: 'rounded_rect',
        z_index: 8,
        start_frame: 0,
        end_frame: durFrames,
        width: Math.round(w),
        height: 8,
        corner_radius: 4,
        fill: accentCol,
        allow_overlap: true,
        transform: { x: Math.round(x), y: Math.round(y), z: 0 },
        keyframes: popInKf(startF, scMotion.enterFrames, 1),
      });
    };

    const pushKickerPill = (textStr, yPos, align = 'left') => {
      const kfs = isPortrait ? 30 : 24;
      const kText = String(textStr).toUpperCase();
      const kEst = measureTextBox(kText, kfs * 1.12, contentW - 64, 1.15);
      const pillW = Math.min(contentW, Math.max(220, kEst.w + 88));
      const pillH = Math.max(62, kEst.h + 22);
      const px = align === 'center' ? Math.round(safeLeft + (contentW - pillW) * 0.5) : safeLeft;
      layers.push({
        layer_id: `${lyPrefix}_kicker`,
        type: 'text',
        z_index: 10,
        start_frame: 0,
        end_frame: durFrames,
        text: kText,
        color: accentCol,
        fill: kickerFill,
        stroke: accentCol,
        stroke_width: 2,
        corner_radius: Math.round(pillH * 0.5),
        exact_box: true,
        width: pillW,
        height: pillH,
        text_style: {
          font_family: fontStack,
          font_weight: 600,
          font_size: kfs,
          line_height: 1.15,
          letter_spacing: isDeva ? 0 : 1.0,
          align: 'center',
          wrap: false,
          max_width: pillW,
          language,
          mobile_safe: isPortrait,
        },
        transform: { x: px, y: Math.round(yPos), z: 0 },
        keyframes: popInKf(0, scMotion.enterFrames, 1),
      });
      return pillH;
    };

    if (block === 'title') {
      const gapK = isPortrait ? 44 : 28;
      const gapH = isPortrait ? 42 : 28;
      const gapR = isPortrait ? 42 : 28;

      const kSize = sc.kicker ? (isPortrait ? 60 : 50) : 0;
      const hPref = isPortrait ? 92 : 96;
      const hFit = fitFontSize(sc.heading || '', hPref, isPortrait ? 54 : 52, contentW, isPortrait ? 3 : 2, contentH * 0.42, 1.14);
      const sFit = sc.subheading
        ? fitFontSize(sc.subheading, isPortrait ? 44 : 38, isPortrait ? 30 : 26, contentW, isPortrait ? 4 : 3, contentH * 0.30, 1.32)
        : null;

      const totalBlockH = (sc.kicker ? kSize + gapK : 0) + hFit.h + gapH + 8 + (sFit ? gapR + sFit.h : 0);
      let cy = contentTop + Math.max(0, Math.round((contentH - totalBlockH) * (isPortrait ? 0.42 : 0.46)));

      if (sc.kicker) {
        const kh = pushKickerPill(sc.kicker, cy, 'left');
        cy += kh + gapK;
      }
      if (sc.heading) {
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: textCol,
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.14,
            align: 'left',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 0, scMotion.enterFrames, scMotion.slidePx, scMotion.easing),
        });
        cy += hFit.h + gapH;
      }
      pushAccentBar('rule', safeLeft, cy, isPortrait ? 180 : 210, 4);
      cy += 8 + gapR;
      if (sc.subheading && sFit) {
        layers.push({
          layer_id: `${lyPrefix}_sub`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.subheading),
          color: subCol,
          width: contentW,
          height: sFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 500,
            font_size: sFit.fontSize,
            line_height: 1.32,
            align: 'left',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 6, scMotion.enterFrames + 2, Math.round(scMotion.slidePx * 0.75), scMotion.easing),
        });
      }
    } else if (block === 'bullets') {
      const items = Array.isArray(sc.items) ? sc.items.filter(Boolean).slice(0, 6) : [];
      const hFit = fitFontSize(sc.heading || '', isPortrait ? 76 : 74, isPortrait ? 48 : 44, contentW, 2, contentH * 0.24, 1.15);
      const headerGap = isPortrait ? 34 : 24;
      const listTopOffset = hFit.h + headerGap + 8 + (isPortrait ? 52 : 38);
      const availListH = Math.max(200, contentH - listTopOffset);
      const itemGap = isPortrait ? 32 : 22;
      const maxCardH = items.length ? Math.floor((availListH - itemGap * (items.length - 1)) / items.length) : 140;
      const bPadX = isPortrait ? 36 : 32;
      const bDotSpace = isPortrait ? 54 : 48;
      const bTextW = contentW - bPadX * 2 - bDotSpace;
      const bPref = isPortrait ? 42 : 34;

      // Choose uniform bullet font size that fits the longest bullet comfortably inside maxCardH
      let bFont = bPref;
      const measureAllBullets = (fsz) => items.map((it) => measureTextBox(String(it), fsz, bTextW, 1.24));
      let bMeasures = measureAllBullets(bFont);
      while (bFont > 26 && bMeasures.some((m) => m.h + 44 > maxCardH || m.lines > 3)) {
        bFont -= 2;
        bMeasures = measureAllBullets(bFont);
      }
      const cardHeights = bMeasures.map((m) => Math.max(isPortrait ? 116 : 86, Math.min(maxCardH, m.h + (isPortrait ? 56 : 42))));
      const totalListH = cardHeights.reduce((a, b) => a + b, 0) + itemGap * Math.max(0, items.length - 1);
      const totalBlockH = listTopOffset + totalListH;
      let cy = contentTop + Math.max(0, Math.round((contentH - totalBlockH) * (isPortrait ? 0.36 : 0.42)));

      if (sc.heading) {
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: textCol,
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.15,
            align: 'left',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 0, scMotion.enterFrames, scMotion.slidePx, scMotion.easing),
        });
        cy += hFit.h + headerGap;
      }
      pushAccentBar('rule', safeLeft, cy, isPortrait ? 160 : 180, 4);
      cy += 8 + (isPortrait ? 52 : 38);

      const staggerMax = Math.max(8, Math.floor((durFrames * 0.48) / Math.max(1, items.length)));
      const stepF = Math.min(scMotion.staggerFrames, staggerMax);
      items.forEach((it, bi) => {
        const ch = cardHeights[bi];
        const bm = bMeasures[bi];
        const bfStart = Math.min(Math.max(0, durFrames - 18), 6 + bi * stepF);
        // Card container (shape behind bullet text)
        layers.push({
          layer_id: `${lyPrefix}_bullet_${bi}_card`,
          type: 'shape',
          shape_kind: 'rounded_rect',
          z_index: 6,
          start_frame: 0,
          end_frame: durFrames,
          width: contentW,
          height: ch,
          corner_radius: isPortrait ? 24 : 18,
          fill: cardFill,
          stroke: cardStroke,
          stroke_width: 2,
          allow_overlap: true,
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, bfStart, scMotion.enterFrames, 18, scMotion.easing),
        });
        // Accent bullet marker dot
        const dotSize = isPortrait ? 22 : 18;
        const dotX = safeLeft + bPadX;
        const dotY = Math.round(cy + (ch - dotSize) * 0.5);
        layers.push({
          layer_id: `${lyPrefix}_bullet_${bi}_dot`,
          type: 'shape',
          shape_kind: 'ellipse',
          z_index: 8,
          start_frame: 0,
          end_frame: durFrames,
          width: dotSize,
          height: dotSize,
          fill: bi === items.length - 1 ? accent2Col : accentCol,
          allow_overlap: true,
          transform: { x: dotX, y: dotY, z: 0 },
          keyframes: slideUpKf(dotY, bfStart, scMotion.enterFrames, 18, scMotion.easing),
        });
        // Independent editable bullet text layer
        const textY = Math.round(cy + (ch - bm.h) * 0.5);
        layers.push({
          layer_id: `${lyPrefix}_bullet_${bi}_text`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(it),
          color: textCol,
          width: bTextW,
          height: bm.h,
          text_style: {
            font_family: fontStack,
            font_weight: 600,
            font_size: bFont,
            line_height: 1.24,
            align: 'left',
            wrap: true,
            max_width: bTextW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft + bPadX + bDotSpace, y: textY, z: 0 },
          keyframes: slideUpKf(textY, bfStart, scMotion.enterFrames, 18, scMotion.easing),
        });
        cy += ch + itemGap;
      });
    } else if (block === 'end') {
      const hFit = fitFontSize(sc.heading || '', isPortrait ? 84 : 84, isPortrait ? 48 : 48, contentW, isPortrait ? 3 : 2, contentH * 0.36, 1.15);
      const sFit = sc.subheading
        ? fitFontSize(sc.subheading, isPortrait ? 40 : 36, isPortrait ? 28 : 26, contentW - 40, isPortrait ? 3 : 2, contentH * 0.22, 1.3)
        : null;
      const ctaH = sc.cta ? (isPortrait ? 104 : 90) : 0;
      const ctaW = sc.cta
        ? Math.min(contentW - 60, Math.max(isPortrait ? 360 : 320, measureTextBox(String(sc.cta), isPortrait ? 40 : 36, contentW - 120, 1.1).w + 110))
        : 0;
      const gap1 = isPortrait ? 42 : 28;
      const gap2 = isPortrait ? 52 : 36;
      const totalBlockH = hFit.h + gap1 + 8 + (sFit ? gap1 + sFit.h : 0) + (sc.cta ? gap2 + ctaH : 0);
      let cy = contentTop + Math.max(0, Math.round((contentH - totalBlockH) * (isPortrait ? 0.44 : 0.48)));

      if (sc.heading) {
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: textCol,
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.15,
            align: 'center',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 0, scMotion.enterFrames, scMotion.slidePx, scMotion.easing),
        });
        cy += hFit.h + gap1;
      }
      pushAccentBar('rule', safeLeft + (contentW - (isPortrait ? 180 : 200)) * 0.5, cy, isPortrait ? 180 : 200, 4);
      cy += 8;
      if (sc.subheading && sFit) {
        cy += gap1;
        layers.push({
          layer_id: `${lyPrefix}_sub`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.subheading),
          color: subCol,
          width: contentW,
          height: sFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 500,
            font_size: sFit.fontSize,
            line_height: 1.3,
            align: 'center',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 6, scMotion.enterFrames + 2, 18, scMotion.easing),
        });
        cy += sFit.h;
      }
      if (sc.cta) {
        cy += gap2;
        const cx = Math.round(safeLeft + (contentW - ctaW) * 0.5);
        layers.push({
          layer_id: `${lyPrefix}_cta`,
          type: 'text',
          z_index: 11,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.cta),
          color: accentTextCol,
          fill: accentCol,
          corner_radius: Math.round(ctaH * 0.5),
          exact_box: true,
          width: ctaW,
          height: ctaH,
          shadow: { x: 0, y: 12, blur: 28, color: 'rgba(0,0,0,0.40)' },
          glow: { radius: 18, color: accentCol, intensity: 0.35 },
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: isPortrait ? 40 : 36,
            line_height: 1.1,
            align: 'center',
            wrap: false,
            max_width: ctaW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: cx, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 10, scMotion.enterFrames, 16, scMotion.easing),
        });
      }
    } else if (block === 'stat') {
      const valStr = `${sc.prefix || ''}${Number(sc.value ?? 0).toFixed(sc.decimals || 0)}${sc.suffix || ''}`;
      const numFit = fitFontSize(valStr, isPortrait ? 132 : 144, 68, contentW, 1, contentH * 0.35, 1.08);
      const lblFit = fitFontSize(sc.label || '', isPortrait ? 46 : 42, 28, contentW, 3, contentH * 0.30, 1.28);
      const totalH = numFit.h + 44 + 8 + 44 + lblFit.h;
      let cy = contentTop + Math.max(0, Math.round((contentH - totalH) * 0.45));
      layers.push({
        layer_id: `${lyPrefix}_stat_val`,
        type: 'text',
        z_index: 10,
        start_frame: 0,
        end_frame: durFrames,
        text: valStr,
        color: accentCol,
        width: contentW,
        height: numFit.h,
        text_style: {
          font_family: fontStack,
          font_weight: 700,
          font_size: numFit.fontSize,
          line_height: 1.08,
          align: 'center',
          wrap: false,
          max_width: contentW,
          animation_mode: 'counter',
          counter_from: 0,
          counter_to: Number(sc.value ?? 0),
          counter_prefix: sc.prefix || '',
          counter_suffix: sc.suffix || '',
          counter_decimals: sc.decimals || 0,
          language,
          mobile_safe: isPortrait,
        },
        transform: { x: safeLeft, y: Math.round(cy), z: 0 },
      });
      cy += numFit.h + 44;
      pushAccentBar('rule', safeLeft + (contentW - 180) * 0.5, cy, 180, 4);
      cy += 8 + 44;
      if (sc.label) {
        layers.push({
          layer_id: `${lyPrefix}_stat_label`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.label),
          color: textCol,
          width: contentW,
          height: lblFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 600,
            font_size: lblFit.fontSize,
            line_height: 1.28,
            align: 'center',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          keyframes: slideUpKf(cy, 6, scMotion.enterFrames, 18, scMotion.easing),
        });
      }
    } else if (block === 'chart') {
      const data = Array.isArray(sc.data) ? sc.data : [];
      const hFit = fitFontSize(sc.heading || '', isPortrait ? 68 : 66, 42, contentW, 2, contentH * 0.20, 1.15);
      let cy = contentTop + 20;
      if (sc.heading) {
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: textCol,
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.15,
            align: 'left',
            wrap: true,
            max_width: contentW,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: Math.round(cy), z: 0 },
        });
        cy += hFit.h + 44;
      }
      const chartH = Math.max(220, contentBottom - cy - 20);
      layers.push({
        layer_id: `${lyPrefix}_chart`,
        type: 'ui_chart',
        z_index: 8,
        start_frame: 0,
        end_frame: durFrames,
        width: contentW,
        height: chartH,
        fill: cardFill,
        stroke: cardStroke,
        corner_radius: 22,
        allow_overlap: true,
        transform: { x: safeLeft, y: Math.round(cy), z: 0 },
        ui_props: {
          title: '',
          chart_type: 'bar',
          color: accentCol,
          unit: sc.unit || '',
          highlight: sc.highlight,
          labels: data.map((d) => String(d.label || '')),
          values: data.map((d) => Number(d.value || 0)),
        },
      });
    } else if (block === 'media') {
      if (sc.heading || sc.subheading) {
        const hFit = sc.heading ? fitFontSize(sc.heading, isPortrait ? 64 : 62, 38, contentW - 40, 2, 180, 1.15) : null;
        const sFit = sc.subheading ? fitFontSize(sc.subheading, isPortrait ? 38 : 34, 26, contentW - 40, 2, 120, 1.25) : null;
        const lowerH = (hFit ? hFit.h : 0) + (hFit && sFit ? 20 : 0) + (sFit ? sFit.h : 0);
        let cy = contentBottom - lowerH - 24;
        if (hFit) {
          layers.push({
            layer_id: `${lyPrefix}_heading`,
            type: 'text',
            z_index: 10,
            start_frame: 0,
            end_frame: durFrames,
            text: String(sc.heading),
            color: '#F8FAFC',
            width: contentW,
            height: hFit.h,
            text_style: {
              font_family: fontStack,
              font_weight: 700,
              font_size: hFit.fontSize,
              line_height: 1.15,
              align: 'left',
              wrap: true,
              max_width: contentW,
              text_backdrop: { enabled: true, color: 'rgba(4,10,18,0.74)', padding_x: 20, padding_y: 12, radius: 14 },
              language,
              mobile_safe: isPortrait,
            },
            transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          });
          cy += hFit.h + 26;
        }
        if (sFit) {
          layers.push({
            layer_id: `${lyPrefix}_sub`,
            type: 'text',
            z_index: 10,
            start_frame: 0,
            end_frame: durFrames,
            text: String(sc.subheading),
            color: '#E2EBF2',
            width: contentW,
            height: sFit.h,
            text_style: {
              font_family: fontStack,
              font_weight: 500,
              font_size: sFit.fontSize,
              line_height: 1.25,
              align: 'left',
              wrap: true,
              max_width: contentW,
              language,
              mobile_safe: isPortrait,
            },
            transform: { x: safeLeft, y: Math.round(cy), z: 0 },
          });
        }
      }
    } else if (block === 'callout') {
      let headingBottom = contentTop;
      if (sc.heading) {
        const hFit = fitFontSize(sc.heading, isPortrait ? 60 : 58, 36, contentW, 2, 160, 1.15);
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: '#F8FAFC',
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.15,
            align: 'left',
            wrap: true,
            max_width: contentW,
            text_backdrop: { enabled: true, color: 'rgba(4,10,18,0.72)', padding_x: 20, padding_y: 12, radius: 14 },
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: contentTop, z: 0 },
        });
        headingBottom = contentTop + hFit.h + 36;
      }
      const px = Math.round(clamp(Number(sc.x ?? 0.5), 0.08, 0.92) * W);
      const py = Math.round(clamp(Number(sc.y ?? 0.5), 0.16, 0.84) * H);
      const ringSize = isPortrait ? 60 : 56;
      const pinSize = 16;
      const padX = isPortrait ? 30 : 32;
      const padY = 22;
      const subGap = 10;
      const maxTextW = Math.min(contentW - padX * 2 - 40, isPortrait ? 780 : 780);
      const primaryLbl = String(sc.label || '');
      const lFit = fitFontSize(primaryLbl, isPortrait ? 58 : 58, isPortrait ? 38 : 40, maxTextW, 2, 170, 1.15);
      const subFit = sc.sublabel
        ? fitFontSize(String(sc.sublabel), isPortrait ? 36 : 34, 24, maxTextW, 2, 100, 1.24)
        : null;
      const innerTextW = Math.max(lFit.w, subFit ? subFit.w : 0);
      const cardW = Math.min(contentW, innerTextW + padX * 2 + 8);
      const cardH = lFit.h + (subFit ? subGap + subFit.h : 0) + padY * 2;
      const minCardTop = Math.max(contentTop + 12, headingBottom);
      const maxCardTop = Math.max(minCardTop, contentBottom - cardH);
      const placeRight = px <= W * 0.52;
      const lx = Math.round(clamp(placeRight ? px + 76 : px - 76 - cardW, safeLeft, safeRight - cardW));
      let ly = py - cardH - 42;
      if (ly < minCardTop) ly = py + 52;
      ly = Math.round(clamp(ly, minCardTop, maxCardTop));

      layers.push({
        layer_id: `${lyPrefix}_leader`,
        type: 'ui_connector',
        z_index: 9,
        start_frame: 0,
        end_frame: durFrames,
        stroke: accentCol,
        stroke_width: 5,
        allow_overlap: true,
        ui_props: {
          from_layer: `${lyPrefix}_ring`,
          to_layer: `${lyPrefix}_label_card`,
          curved: false,
          arrow: false,
          backing_stroke: true,
          stroke_width: 5,
        },
      });
      layers.push({
        layer_id: `${lyPrefix}_ring`,
        type: 'shape',
        shape_kind: 'ellipse',
        z_index: 10,
        start_frame: 0,
        end_frame: durFrames,
        width: ringSize,
        height: ringSize,
        fill: 'rgba(94,240,210,0.22)',
        stroke: accentCol,
        stroke_width: 5,
        allow_overlap: true,
        transform: { x: px - Math.round(ringSize * 0.5), y: py - Math.round(ringSize * 0.5), z: 0 },
      });
      layers.push({
        layer_id: `${lyPrefix}_pin`,
        type: 'shape',
        shape_kind: 'ellipse',
        z_index: 11,
        start_frame: 0,
        end_frame: durFrames,
        width: pinSize,
        height: pinSize,
        fill: accentCol,
        allow_overlap: true,
        transform: { x: px - Math.round(pinSize * 0.5), y: py - Math.round(pinSize * 0.5), z: 0 },
      });
      layers.push({
        layer_id: `${lyPrefix}_label_card`,
        type: 'shape',
        shape_kind: 'rounded_rect',
        z_index: 10,
        start_frame: 0,
        end_frame: durFrames,
        width: cardW,
        height: cardH,
        corner_radius: 18,
        fill: lightScene ? 'rgba(255,255,255,0.94)' : 'rgba(4,10,18,0.88)',
        stroke: accentCol,
        stroke_width: 3,
        shadow: { x: 0, y: 10, blur: 24, color: 'rgba(0,0,0,0.45)' },
        allow_overlap: true,
        transform: { x: lx, y: ly, z: 0 },
      });
      layers.push({
        layer_id: `${lyPrefix}_label`,
        type: 'text',
        z_index: 11,
        start_frame: 0,
        end_frame: durFrames,
        text: primaryLbl,
        color: lightScene ? '#14171C' : '#F8FAFC',
        width: innerTextW + 8,
        height: lFit.h,
        allow_overlap: true,
        text_style: {
          font_family: fontStack,
          font_weight: 700,
          font_size: lFit.fontSize,
          line_height: 1.15,
          align: 'left',
          wrap: true,
          max_width: innerTextW + 8,
          language,
          mobile_safe: isPortrait,
        },
        transform: { x: lx + padX, y: ly + padY, z: 0 },
      });
      if (subFit) {
        layers.push({
          layer_id: `${lyPrefix}_sublabel`,
          type: 'text',
          z_index: 11,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.sublabel),
          color: lightScene ? '#363C47' : '#CBDCE8',
          width: innerTextW + 8,
          height: subFit.h,
          allow_overlap: true,
          text_style: {
            font_family: fontStack,
            font_weight: 500,
            font_size: subFit.fontSize,
            line_height: 1.24,
            align: 'left',
            wrap: true,
            max_width: innerTextW + 8,
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: lx + padX, y: ly + padY + lFit.h + subGap, z: 0 },
        });
      }
    } else if (is3d) {
      if (sc.heading) {
        const hFit = fitFontSize(sc.heading, isPortrait ? 58 : 54, 34, contentW, 2, 140, 1.15);
        layers.push({
          layer_id: `${lyPrefix}_heading`,
          type: 'text',
          z_index: 10,
          start_frame: 0,
          end_frame: durFrames,
          text: String(sc.heading),
          color: textCol,
          width: contentW,
          height: hFit.h,
          text_style: {
            font_family: fontStack,
            font_weight: 700,
            font_size: hFit.fontSize,
            line_height: 1.15,
            align: 'left',
            wrap: true,
            max_width: contentW,
            text_backdrop: { enabled: true, color: 'rgba(4,10,18,0.65)', padding_x: 18, padding_y: 10, radius: 12 },
            language,
            mobile_safe: isPortrait,
          },
          transform: { x: safeLeft, y: contentTop, z: 0 },
        });
      }
      layers.push({
        layer_id: `${lyPrefix}_3d`,
        type: 'object_3d',
        z_index: 1,
        start_frame: 0,
        end_frame: durFrames,
        object_3d: {
          kit: sc.kit || undefined,
          kit_options: sc.kit_options || undefined,
          look: sc.look || 'technical',
        },
      });
    }

    // 4. Synchronized chunked captions (never a full-screen narration paragraph)
    if (captionsEnabled && narration) {
      const capPages = buildCaptionPages(narration, ma?.words || [], voDurSec, {
        isPortrait,
        fps,
        leadFrames: sceneLeadFrames,
        sceneDurFrames: durFrames,
      });
      capPages.forEach((pg, ci) => {
        const cm = measureTextBox(pg.text, capFontSize, capBoxMaxW, 1.24);
        const capX = Math.round((W - capBoxMaxW) * 0.5);
        const capY = Math.round(capZoneTop + Math.max(0, (capZoneH - cm.h) * 0.5));
        layers.push({
          layer_id: `${lyPrefix}_cap_${String(ci).padStart(2, '0')}`,
          type: 'caption',
          z_index: 25,
          start_frame: pg.start_frame,
          end_frame: pg.end_frame,
          text: pg.text,
          color: pal.captionText,
          width: capBoxMaxW,
          height: cm.h,
          text_style: {
            font_family: fontStack,
            font_weight: 600,
            font_size: capFontSize,
            line_height: 1.24,
            align: 'center',
            wrap: true,
            max_width: capBoxMaxW,
            language,
            mobile_safe: isPortrait,
            text_backdrop: {
              enabled: true,
              color: capFill,
              padding_x: capPadX,
              padding_y: capPadY,
              radius: 16,
            },
          },
          transform: { x: capX, y: capY, z: 0 },
        });
      });
    }

    // 5. Audio track for scene narration (voiceover)
    const shouldHaveVo = Boolean(ma?.asset_src) || (Boolean(narration) && voice !== null);
    if (shouldHaveVo && voDurSec > 0) {
      const voTrackId = `aud_${pid}_vo_${String(idx).padStart(2, '0')}`;
      const voStart = globalCursor + sceneLeadFrames;
      const voEnd = isContinuousVo
        ? Math.min(globalCursor + durFrames, voStart + Math.max(1, Math.round(voDurSec * fps)))
        : Math.min(globalCursor + durFrames, voStart + Math.max(1, Math.ceil(voDurSec * fps)));
      const wordTs = Array.isArray(ma?.words)
        ? ma.words.map((w) => {
            const ws = voStart + Math.max(0, Math.round(Number(w.t || 0) * fps));
            const we = Math.max(ws + 1, voStart + Math.round((Number(w.t || 0) + Number(w.d || 0.1)) * fps));
            return { word: String(w.w || ''), start_frame: ws, end_frame: we };
          })
        : undefined;
      const trObj = {
        track_id: voTrackId,
        kind: 'voiceover',
        start_frame: voStart,
        end_frame: Math.max(voStart + 1, voEnd),
        volume: 1.0,
        tts_rate: rateForWpm(scWpm),
        normalize_lufs: -16,
      };
      if (ma?.asset_src) trObj.asset_src = ma.asset_src;
      if (narration) trObj.tts_text = narration;
      if (ma?.voice_id || voice) trObj.voice_id = ma?.voice_id || voice;
      if (wordTs?.length) {
        trObj.word_timestamps = wordTs;
        trObj.sentence_timestamps = [{
          text: narration || ma?.text || '',
          start_frame: wordTs[0].start_frame,
          end_frame: wordTs[wordTs.length - 1].end_frame,
        }];
      }
      audio_tracks.push(trObj);
      voTrackIds.push(voTrackId);
    }

    const cam0 = Array.isArray(sc.camera) && sc.camera[0] ? sc.camera[0] : null;
    scenes.push({
      scene_id: sid,
      name: sc.heading || `Scene ${idx + 1}`,
      duration_frames: durFrames,
      renderer: is3d ? '3d_moderngl' : '2d',
      background_color: bgHex,
      camera: {
        projection: 'perspective',
        fov: cam0?.fov ?? 55,
        pos: cam0?.pos ?? [0, 1.8, 5],
        target: cam0?.target ?? [0, 0, 0],
        keyframes: {},
      },
      layers,
    });
    globalCursor += durFrames;
  }

  // Optional background music track (looped & sidechain-ducked under voiceover)
  const musicSrc = opts.bundledMusicSrc || spec.music?.src;
  if (musicSrc) {
    const totalFrames = Math.max(75, globalCursor);
    audio_tracks.push({
      track_id: `aud_${pid}_music`,
      kind: 'music',
      asset_src: musicSrc,
      start_frame: 0,
      end_frame: totalFrames,
      volume: clamp(Number(spec.music?.volume ?? 0.15), 0, 1),
      loop: true,
      fade_in_frames: Math.min(Math.round(0.6 * fps), Math.floor(totalFrames / 4)),
      fade_out_frames: Math.min(Math.round(2.0 * fps), Math.floor(totalFrames / 3)),
      duck_under: spec.music?.duck === false ? [] : voTrackIds.slice(0, 10),
      duck_db: -12,
    });
  }

  const baseTl = TimelineV5.parse({
    schema_version: SCHEMA_VERSION,
    title: spec.title || `Imported Project ${pid}`,
    fps,
    width: W,
    height: H,
    aspect_preset,
    language,
    seed: 42,
    background_color: pal.bg,
    master_audio: {
      normalize_lufs: -16,
      true_peak_db: -1.5,
      lra: 11,
      two_pass_loudnorm: true,
      sample_rate: 48000,
    },
    audio_tracks,
    scenes: scenes.length ? scenes : [{ scene_id: `sc_${pid}_00`, duration_frames: 75, renderer: '2d', background_color: pal.bg, layers: [] }],
    metadata: {
      imported_from_legacy_id: pid,
      legacy_style: styleName,
      legacy_format: format,
      legacy_captions: captionsEnabled,
      legacy_voice: voice,
    },
  });

  if (opts.targetWidth && opts.targetHeight && (Number(opts.targetWidth) !== W || Number(opts.targetHeight) !== H)) {
    return scaleTimelineResolution(baseTl, opts.targetWidth, opts.targetHeight);
  }
  return baseTl;
}

// ---------------------------------------------------------------------------
// Host-side media helpers & async compiler (measures real TTS audio via ffprobe)
// ---------------------------------------------------------------------------

function probeMediaDuration(filePath) {
  const out = execFileSync(
    path.join(FF_BIN, 'ffprobe'),
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
    { encoding: 'utf8', timeout: 30000 },
  ).trim();
  const dur = parseFloat(out);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`MEDIA_DURATION_INVALID: could not probe duration of ${path.basename(filePath)}`);
  }
  return dur;
}

function synthesizeEdgeTts(textIn, voice, rate = '+0%') {
  fs.mkdirSync(VOICE_CACHE_DIR, { recursive: true });
  const key = stableHash(`${voice}|${rate}|${textIn}`, 16);
  const mp3 = path.join(VOICE_CACHE_DIR, `${key}.mp3`);
  const js = path.join(VOICE_CACHE_DIR, `${key}.json`);
  for (let k = 0; !(fs.existsSync(mp3) && fs.statSync(mp3).size > 200 && fs.existsSync(js)); k += 1) {
    try {
      execFileSync(TTS_PY, [TTS_SCRIPT, voice, mp3, js, rate], {
        input: textIn,
        timeout: 120000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      if (k >= 2) {
        const tail = String(e.stderr || e.message).split('\n').filter(Boolean).slice(-1)[0] || 'unknown';
        throw new Error(`TTS_SYNTH_FAILED (${voice}): ${tail}`);
      }
      execFileSync('sleep', [String(2 + 3 * k)]);
    }
  }
  const dur = probeMediaDuration(mp3);
  const words = JSON.parse(fs.readFileSync(js, 'utf8'));
  return { mp3, dur, words, key };
}

async function resolveExternalAsset(src, downloadDir, libraryDir) {
  if (!src) return null;
  const raw = String(src).trim();
  if (!/^https?:\/\//i.test(raw)) {
    const base = path.basename(raw);
    const hit = path.join(libraryDir, base);
    if (!fs.existsSync(hit)) {
      throw new Error(`LIBRARY_ASSET_NOT_FOUND: ${base}`);
    }
    return hit;
  }
  fs.mkdirSync(downloadDir, { recursive: true });
  const key = stableHash(raw, 16);
  const existing = fs.readdirSync(downloadDir).find((f) => f.startsWith(key));
  if (existing) return path.join(downloadDir, existing);
  const r = await fetch(raw, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`ASSET_DOWNLOAD_FAILED (${r.status}): ${raw}`);
  const ctype = r.headers.get('content-type') || '';
  if (!/^(image|video|audio)\//.test(ctype)) throw new Error(`INVALID_ASSET_MIME (${ctype}): ${raw}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 200e6) throw new Error('ASSET_TOO_LARGE (>200MB)');
  const ext = '.' + (ctype.split('/')[1] || 'bin').split(';')[0].replace('jpeg', 'jpg').replace('quicktime', 'mov').replace('mpeg', 'mp3');
  const dest = path.join(downloadDir, `${key}${ext}`);
  fs.writeFileSync(dest, buf);
  return dest;
}

/**
 * Full host-side legacy project compiler:
 *  - Synthesizes per-scene TTS via Edge-TTS (cached), or resolves recorded audio/voiceover
 *  - Measures real audio durations via ffprobe & collects WordBoundary timestamps
 *  - Bundles MP3s & background media for Colab transport
 *  - Calls importLegacyProjectToV5() with exact measured durations and preview/final scaling
 */
export async function compileLegacyProjectToV5(legacyProject, {
  mode = 'final',
  workDir,
  libraryDir = path.join(STUDIO_ROOT, 'library'),
  synthesizeAudio = true,
  fps = 25,
} = {}) {
  const spec = legacyProject?.spec || legacyProject || {};
  const pid = sanitizeId(legacyProject?.id || stableHash(spec.title || 'legacy', 12));
  const language = ['en', 'hi', 'mr'].includes(spec.language) ? spec.language : 'en';
  const voice = spec.voice === null ? null : (spec.voice || DEFAULT_LEGACY_VOICE[language] || DEFAULT_LEGACY_VOICE.en);
  const format = spec.format || 'landscape';
  const [fullW, fullH] = format === 'portrait' ? [1080, 1920] : format === 'square' ? [1080, 1080] : [1920, 1080];
  const scale = mode === 'preview' ? 0.5 : 1.0;
  const targetWidth = safeEven(fullW * scale, 320);
  const targetHeight = safeEven(fullH * scale, 180);

  if (!workDir) {
    throw new Error('compileLegacyProjectToV5 requires workDir');
  }
  const bundledAudioDir = path.join(workDir, 'bundled_audio');
  const downloadDir = path.join(workDir, 'downloads');
  fs.mkdirSync(bundledAudioDir, { recursive: true });

  const bundledAudioFiles = {};
  const bundledAssetFiles = {};
  const bundledBgRefs = {};
  const measuredAudio = [];
  const audioMeta = [];

  const scenes = Array.isArray(spec.scenes) ? spec.scenes : [];

  // Optional single whole-project recorded voiceover.
  // When scenes supply explicit `duration`, slice continuously at those exact scene boundaries (no 0.9s pad).
  // Otherwise fall back to splitting proportionally by narration word counts.
  let splitVoiceover = {};
  if (spec.voiceover?.src) {
    const voFile = await resolveExternalAsset(spec.voiceover.src, downloadDir, libraryDir);
    const totalVoDur = probeMediaDuration(voFile);
    const explicitDurs = scenes.map((sc) => (
      sc?.duration != null && Number.isFinite(Number(sc.duration)) && Number(sc.duration) > 0
        ? Math.max(MIN_ANY_SCENE_SEC, Math.round(Number(sc.duration) * fps) / fps)
        : null
    ));
    const hasAnyExplicit = explicitDurs.some((d) => d !== null);
    if (hasAnyExplicit) {
      const missingIndices = explicitDurs.map((d, i) => (d === null ? i : -1)).filter((i) => i >= 0);
      const sumExplicit = explicitDurs.reduce((a, d) => a + (d || 0), 0);
      const remVo = Math.max(0, totalVoDur - sumExplicit);
      const missCounts = missingIndices.map((i) => String(scenes[i]?.narration || '').split(/\s+/).filter(Boolean).length);
      const missWords = missCounts.reduce((a, b) => a + b, 0);
      const targetDurs = explicitDurs.slice();
      missingIndices.forEach((scIdx, k) => {
        targetDurs[scIdx] = missWords > 0
          ? Math.max(MIN_ANY_SCENE_SEC, remVo * (missCounts[k] / missWords))
          : Math.max(MIN_ANY_SCENE_SEC, remVo / Math.max(1, missingIndices.length));
      });
      let prev = 0;
      for (let i = 0; i < scenes.length; i += 1) {
        const isLast = i === scenes.length - 1;
        const cut = isLast && !hasAnyExplicit ? totalVoDur : Math.min(totalVoDur, prev + targetDurs[i]);
        const segDur = cut - prev;
        if (segDur < 0.08) {
          splitVoiceover[i] = null;
          continue;
        }
        const arcName = `vo_split_${pid}_s${String(i).padStart(2, '0')}.mp3`;
        const outMp3 = path.join(bundledAudioDir, arcName);
        execFileSync(path.join(FF_BIN, 'ffmpeg'), [
          '-v', 'error', '-y', '-i', voFile, '-ss', prev.toFixed(4), '-t', segDur.toFixed(4),
          '-ar', '48000', '-ac', '2', '-c:a', 'libmp3lame', '-q:a', '2', outMp3,
        ]);
        splitVoiceover[i] = { path: outMp3, arcName, dur: probeMediaDuration(outMp3), continuous: true };
        prev = cut;
      }
    } else {
      const counts = scenes.map((sc) => String(sc?.narration || '').split(/\s+/).filter(Boolean).length);
      const totalWords = counts.reduce((a, b) => a + b, 0);
      if (!totalWords) throw new Error('VOICEOVER_NEEDS_NARRATION_TEXT');
      let prev = 0;
      let acc = 0;
      for (let i = 0; i < scenes.length; i += 1) {
        acc += counts[i];
        const cut = i === scenes.length - 1 ? totalVoDur : totalVoDur * (acc / totalWords);
        if (cut - prev < 0.25) {
          splitVoiceover[i] = null;
          continue;
        }
        const arcName = `vo_split_${pid}_s${String(i).padStart(2, '0')}.mp3`;
        const outMp3 = path.join(bundledAudioDir, arcName);
        execFileSync(path.join(FF_BIN, 'ffmpeg'), [
          '-v', 'error', '-y', '-ss', prev.toFixed(3), '-to', cut.toFixed(3),
          '-i', voFile, '-ar', '48000', '-ac', '2', '-c:a', 'libmp3lame', '-q:a', '2', outMp3,
        ]);
        splitVoiceover[i] = { path: outMp3, arcName, dur: probeMediaDuration(outMp3), continuous: false };
        prev = cut;
      }
    }
  }

  for (let i = 0; i < scenes.length; i += 1) {
    const sc = scenes[i] || {};
    const narration = String(sc.narration || '').trim();
    const wpm = Number(sc.wpm || spec.wpm || DEFAULT_LEGACY_WPM[sc.motion || spec.motion || 'lively'] || NATURAL_WPM);

    // Background media asset bundling (deduplicated by resolved path so reused clips/images pack once)
    if (sc.background && sc.background.type !== 'color' && sc.background.src) {
      const localBg = await resolveExternalAsset(sc.background.src, downloadDir, libraryDir);
      const existingArc = Object.entries(bundledAssetFiles).find(([, p]) => p === localBg)?.[0];
      if (existingArc) {
        bundledBgRefs[`scene_${i}_bg`] = existingArc;
      } else {
        const ext = path.extname(localBg) || (sc.background.type === 'video' ? '.mp4' : '.png');
        const arcName = `bg_${pid}_s${String(i).padStart(2, '0')}${ext}`.replace(/[^A-Za-z0-9._-]/g, '_');
        bundledAssetFiles[arcName] = localBg;
        bundledBgRefs[`scene_${i}_bg`] = arcName;
      }
    }

    if (sc.audio?.src) {
      const recFile = await resolveExternalAsset(sc.audio.src, downloadDir, libraryDir);
      const dur = probeMediaDuration(recFile);
      const ext = path.extname(recFile) || '.mp3';
      const arcName = `vo_rec_${pid}_s${String(i).padStart(2, '0')}${ext}`.replace(/[^A-Za-z0-9._-]/g, '_');
      const dest = path.join(bundledAudioDir, arcName);
      fs.copyFileSync(recFile, dest);
      bundledAudioFiles[arcName] = dest;
      measuredAudio[i] = { asset_src: arcName, dur, words: [], voice_id: 'recorded', text: narration };
      audioMeta.push({ scene_index: i, source: 'recorded', asset_src: arcName, duration_s: dur });
    } else if (splitVoiceover[i]) {
      const sp = splitVoiceover[i];
      bundledAudioFiles[sp.arcName] = sp.path;
      measuredAudio[i] = { asset_src: sp.arcName, dur: sp.dur, words: [], voice_id: 'voiceover', text: narration, continuous: Boolean(sp.continuous) };
      audioMeta.push({ scene_index: i, source: 'voiceover_split', asset_src: sp.arcName, duration_s: sp.dur });
    } else if (narration && voice !== null && synthesizeAudio) {
      const rate = rateForWpm(wpm);
      const tts = synthesizeEdgeTts(narration, voice, rate);
      const arcName = `tts_${pid}_s${String(i).padStart(2, '0')}_${tts.key.slice(0, 8)}.mp3`;
      const dest = path.join(bundledAudioDir, arcName);
      fs.copyFileSync(tts.mp3, dest);
      bundledAudioFiles[arcName] = dest;
      measuredAudio[i] = { asset_src: arcName, dur: tts.dur, words: tts.words, voice_id: voice, text: narration };
      audioMeta.push({
        scene_index: i,
        source: 'edge_tts',
        voice_id: voice,
        rate,
        asset_src: arcName,
        duration_s: Number(tts.dur.toFixed(3)),
        word_count: tts.words.length,
        bytes: fs.statSync(dest).size,
      });
    } else {
      measuredAudio[i] = null;
    }
  }

  // Optional background music bundling
  let bundledMusicSrc = null;
  if (spec.music?.src) {
    const musFile = await resolveExternalAsset(spec.music.src, downloadDir, libraryDir);
    const ext = path.extname(musFile) || '.mp3';
    const arcName = `music_${pid}${ext}`.replace(/[^A-Za-z0-9._-]/g, '_');
    const dest = path.join(bundledAudioDir, arcName);
    fs.copyFileSync(musFile, dest);
    bundledAudioFiles[arcName] = dest;
    bundledMusicSrc = arcName;
  }

  const timeline = importLegacyProjectToV5(legacyProject, {
    measuredAudio,
    bundledAssets: bundledBgRefs,
    bundledMusicSrc,
    targetWidth,
    targetHeight,
    mode,
    fps,
  });

  const totalFrames = timeline.scenes.reduce((acc, s) => acc + s.duration_frames, 0);
  const expectedDurationSec = Number((totalFrames / fps).toFixed(3));
  const expectedHasAudio = timeline.audio_tracks.length > 0;

  return {
    timeline,
    bundledAudioFiles,
    bundledAssetFiles,
    audioMeta,
    expectedDurationSec,
    expectedHasAudio,
    targetWidth,
    targetHeight,
    fps,
    totalFrames,
  };
}
