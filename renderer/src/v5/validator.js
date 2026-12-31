// Complete V5 timeline validator: schema, IDs, DAG cycles, security/SSRF, budgets, assets, and renderer strictness.
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION, TimelineV5, Layer, ANIMATABLE_KEYFRAME_PROPERTIES } from './schema.js';
import { validateDependencies, evaluateTrack, evaluateMotionPath } from './animation.js';

const FORBIDDEN_PATH_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|^\/(?:etc|proc|sys|root|home|var|data|usr|tmp|dev)\b|^[A-Za-z]:\\/i;
const FORBIDDEN_SCHEME_RE = /^(?:file|javascript|vbscript|ftp):|^data:text\/html/i;
const PRIVATE_HOST_RE = /^(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|::1|\[::1\]|metadata\.google\.internal)/i;
const SHELL_META_RE = /[;&|`$<>]/;

function checkAssetRef(src, fieldPath, issues, { libraryDir, requireExistingAssets }) {
  if (!src || typeof src !== 'string') return;
  if (src.startsWith('synth:') || src.startsWith('bed:')) return;
  if (/^asset:\/\/[A-Za-z0-9._-]+$/i.test(src)) return; // Registered owner-private V5 asset URI (resolved at render time)
  if (FORBIDDEN_SCHEME_RE.test(src)) {
    issues.push({ code: 'FORBIDDEN_URL_SCHEME', path: fieldPath, message: `Disallowed URL scheme in asset reference` });
    return;
  }
  if (/^https?:\/\//i.test(src)) {
    try {
      const u = new URL(src);
      if (PRIVATE_HOST_RE.test(u.hostname)) {
        issues.push({ code: 'SSRF_BLOCKED', path: fieldPath, message: `Private/local host disallowed in asset URL` });
      }
    } catch {
      issues.push({ code: 'INVALID_URL', path: fieldPath, message: `Malformed asset URL` });
    }
    return;
  }
  if (FORBIDDEN_PATH_RE.test(src) || SHELL_META_RE.test(src)) {
    issues.push({ code: 'INVALID_ASSET_PATH', path: fieldPath, message: `Asset references must be safe library filenames, not paths` });
    return;
  }
  if (requireExistingAssets && libraryDir) {
    const f = path.join(libraryDir, path.basename(src));
    if (!fs.existsSync(f)) {
      issues.push({ code: 'ASSET_NOT_FOUND', path: fieldPath, message: `Asset '${path.basename(src)}' not found in library` });
    }
  }
}


function parseCssColorRgba(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  const h = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (h) {
    let hex = h[1];
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('') + 'ff';
    else if (hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
    else if (hex.length === 6) hex += 'ff';
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = parseInt(hex.slice(6, 8), 16) / 255;
    return [r, g, b, a];
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const parts = m[1].split(',').map((p) => Number(p.trim()));
    if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
      return [parts[0], parts[1], parts[2], parts.length >= 4 ? parts[3] : 1];
    }
  }
  return null;
}

function relLuminance([r, g, b]) {
  const ch = [r, g, b].map((c) => {
    const s = Math.max(0, Math.min(255, c)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function blendOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg[3]));
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function wcagContrast(fg, bg) {
  const l1 = relLuminance(fg);
  const l2 = relLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function estimateLayerBox(ly, W, H) {
  const x = Number(ly.transform?.x ?? 0);
  const y = Number(ly.transform?.y ?? 0);
  const sx = Math.abs(Number(ly.transform?.scale_x ?? 1));
  const sy = Math.abs(Number(ly.transform?.scale_y ?? 1));
  const isText = ly.type === 'text' || ly.type === 'rich_text' || ly.type === 'caption';
  const fsize = Number(ly.text_style?.font_size ?? 42);
  const lh = Number(ly.text_style?.line_height ?? 1.25);
  const rawText = ly.rich_spans?.length ? ly.rich_spans.map((sp) => sp.text).join('') : String(ly.text || '');
  let w = Number(ly.width ?? 0);
  let h = Number(ly.height ?? 0);
  if (isText) {
    if (!w) w = Math.min(W - 80, Math.max(80, Math.round(rawText.length * fsize * 0.56)));
    const maxW = Number(ly.text_style?.max_width ?? w);
    const lines = rawText
      ? rawText.split(/\n/).reduce((acc, ln) => acc + Math.max(1, Math.ceil((ln.length * fsize * 0.56) / Math.max(60, maxW))), 0)
      : 1;
    const estH = Math.ceil(lines * fsize * lh);
    if (!h) h = estH;
    return { x, y, w: w * sx, h: h * sy, estTextH: estH * sy, lines, fsize, rawText };
  }
  if (!w) w = 100;
  if (!h) h = 60;
  return { x, y, w: w * sx, h: h * sy, estTextH: 0, lines: 0, fsize, rawText };
}


const _FONT_CMAP_CACHE = new Map();
const _BUNDLED_FONT_DIR = process.env.STUDIO_FONT_DIR || '/data/video-studio/fonts';

function parseTtfCmap(filePath) {
  if (_FONT_CMAP_CACHE.has(filePath)) return _FONT_CMAP_CACHE.get(filePath);
  const cps = new Set();
  try {
    if (!fs.existsSync(filePath)) { _FONT_CMAP_CACHE.set(filePath, cps); return cps; }
    const buf = fs.readFileSync(filePath);
    if (buf.length < 12) { _FONT_CMAP_CACHE.set(filePath, cps); return cps; }
    const numTables = buf.readUInt16BE(4);
    let cmapOff = -1;
    for (let i = 0; i < numTables; i += 1) {
      const off = 12 + i * 16;
      if (off + 16 > buf.length) break;
      if (buf.toString('ascii', off, off + 4) === 'cmap') { cmapOff = buf.readUInt32BE(off + 8); break; }
    }
    if (cmapOff < 0 || cmapOff + 4 > buf.length) { _FONT_CMAP_CACHE.set(filePath, cps); return cps; }
    const nSub = buf.readUInt16BE(cmapOff + 2);
    for (let i = 0; i < nSub; i += 1) {
      const rec = cmapOff + 4 + i * 8;
      if (rec + 8 > buf.length) break;
      const pid = buf.readUInt16BE(rec);
      const eid = buf.readUInt16BE(rec + 2);
      const subRel = buf.readUInt32BE(rec + 4);
      if (!(pid === 0 || (pid === 3 && (eid === 1 || eid === 10)))) continue;
      const sub = cmapOff + subRel;
      if (sub + 4 > buf.length) continue;
      const fmt = buf.readUInt16BE(sub);
      if (fmt === 4 && sub + 14 <= buf.length) {
        const segCnt = buf.readUInt16BE(sub + 6) / 2;
        const endPos = sub + 14;
        const startPos = endPos + segCnt * 2 + 2;
        for (let s = 0; s < segCnt; s += 1) {
          if (startPos + s * 2 + 2 > buf.length) break;
          const endC = buf.readUInt16BE(endPos + s * 2);
          const startC = buf.readUInt16BE(startPos + s * 2);
          if (startC === 0xFFFF && endC === 0xFFFF) continue;
          const lim = Math.min(endC, startC + 8192);
          for (let cp = startC; cp <= lim; cp += 1) cps.add(cp);
        }
      } else if (fmt === 12 && sub + 16 <= buf.length) {
        const nGrp = buf.readUInt32BE(sub + 12);
        const gPos = sub + 16;
        for (let g = 0; g < nGrp; g += 1) {
          const og = gPos + g * 12;
          if (og + 12 > buf.length) break;
          const sc = buf.readUInt32BE(og);
          const ec = buf.readUInt32BE(og + 4);
          if (ec - sc < 16384) for (let cp = sc; cp <= ec; cp += 1) cps.add(cp);
        }
      }
    }
  } catch { /* non-fatal */ }
  _FONT_CMAP_CACHE.set(filePath, cps);
  return cps;
}

export function findMissingBundledGlyphs(text, weight = 400) {
  if (!text) return [];
  const wt = weight >= 600 ? '700' : '400';
  const deva = parseTtfCmap(path.join(_BUNDLED_FONT_DIR, `noto-sans-devanagari-devanagari-${wt}-normal.ttf`));
  const inter = parseTtfCmap(path.join(_BUNDLED_FONT_DIR, `inter-latin-${wt}-normal.ttf`));
  if (!deva.size && !inter.size) return [];
  const miss = [];
  const seen = new Set();
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x20 || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\u200d' || ch === '\u200c') continue;
    if (!deva.has(cp) && !inter.has(cp) && !seen.has(ch)) { seen.add(ch); miss.push(ch); }
  }
  return miss;
}

function transformedAabb(box, rotDeg = 0) {
  const rad = (Number(rotDeg || 0) * Math.PI) / 180;
  if (Math.abs(rad) < 0.005) return box;
  const cx = box.x + box.w * 0.5;
  const cy = box.y + box.h * 0.5;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const rw = box.w * c + box.h * s;
  const rh = box.w * s + box.h * c;
  return { ...box, x: cx - rw * 0.5, y: cy - rh * 0.5, w: rw, h: rh };
}
function aabbIoU(a, b) {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.w, b.x + b.w);
  const iy1 = Math.min(a.y + a.h, b.y + b.h);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const minArea = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
  return inter / minArea;
}

export function runLayoutAndContrastAudit(timeline) {
  const W = Number(timeline.width || 1920);
  const H = Number(timeline.height || 1080);
  const isPortrait = H > W;
  const safeLeft = Math.round(W * 0.045);
  const safeRight = Math.round(W * 0.955);
  const safeTop = Math.round(H * (isPortrait ? 0.095 : 0.045));
  const safeBottom = Math.round(H * (isPortrait ? 0.88 : 0.94));
  const warnings = [];
  const fgTypes = new Set(['text', 'rich_text', 'caption', 'ui_email_composer', 'ui_research_panel', 'ui_browser_window', 'ui_dashboard', 'ui_notification', 'ui_contact_card', 'ui_search_results', 'ui_data_table', 'ui_workflow_diagram', 'ui_chart', 'ui_input', 'ui_button', 'ui_progress', 'shape', 'svg_graphic']);

  for (const sc of timeline.scenes || []) {
    const sceneBg = parseCssColorRgba(sc.background_color || timeline.background_color || '#06121F') || [6, 18, 31, 1];
    const items = [];
    for (const ly of sc.layers || []) {
      if (ly.visible === false) continue;
      if (ly.type === 'map_geo') {
        const mg = ly.map_geo || {};
        const lbls = [...(mg.markers || []).map((m) => m.label || ''), ...(mg.region_labels || []).map((r) => r.text || '')].join(' ');
        const missM = findMissingBundledGlyphs(lbls, 700);
        if (missM.length) warnings.push({ code: 'MISSING_GLYPH', path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`, message: `Map label glyph(s) missing: ${missM.slice(0, 10).join('')}` });
        continue;
      }
      if (!fgTypes.has(ly.type)) continue;
      if (ly.anchor_3d) continue; // dynamic 3D socket positions resolved at render time
      const box = estimateLayerBox(ly, W, H);
      const kx = ly.keyframes?.['transform.x']?.keyframes;
      const ky = ly.keyframes?.['transform.y']?.keyframes;
      const kfBox = (f) => {
        let bx = box.x;
        let by = box.y;
        if (kx?.length) {
          const hit = kx.find((k) => k.frame >= f) || kx[kx.length - 1];
          if (typeof hit.value === 'number') bx = hit.value;
        }
        if (ky?.length) {
          const hit = ky.find((k) => k.frame >= f) || ky[ky.length - 1];
          if (typeof hit.value === 'number') by = hit.value;
        }
        return { ...box, x: bx, y: by };
      };
      items.push({ ly, box, kfBox });

      // 0. Transformed bounds (rotation_z + text_path arc + camera zoom crop + motion blur sweep)
      const isTextLike = ly.type === 'text' || ly.type === 'rich_text' || ly.type === 'caption';
      const isUiCard = ly.type.startsWith('ui_');
      const rotZ = Number(ly.transform?.rotation_z || 0);
      const tBox = transformedAabb(box, rotZ);
      if (isTextLike && ly.text_style?.text_path?.arc_radius) {
        const tp = ly.text_style.text_path;
        const rad = Number(tp.arc_radius);
        const cx = Number(ly.transform?.x ?? W * 0.5);
        const cy = Number(ly.transform?.y ?? H * 0.5);
        const a0 = Number(tp.start_angle_deg ?? -150);
        const sw = Number(tp.sweep_angle_deg ?? 120);
        const fsz = Number(ly.text_style?.font_size ?? 42);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let k = 0; k <= 16; k += 1) {
          const ang = ((a0 + sw * (k / 16)) * Math.PI) / 180;
          const px = cx + Math.cos(ang) * rad;
          const py = cy + Math.sin(ang) * rad;
          minX = Math.min(minX, px - fsz * 0.6); maxX = Math.max(maxX, px + fsz * 0.6);
          minY = Math.min(minY, py - fsz * 0.6); maxY = Math.max(maxY, py + fsz * 0.6);
        }
        if (minX < -8 || minY < -8 || maxX > W + 8 || maxY > H + 8) {
          warnings.push({
            code: 'VIEWPORT_OVERFLOW',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Curved text_path arc extends outside viewport ([${Math.round(minX)},${Math.round(minY)},${Math.round(maxX)},${Math.round(maxY)}] vs ${W}x${H})`,
          });
        }
      } else if (Math.abs(rotZ) > 0.5 && isTextLike && !ly.allow_overlap) {
        if (tBox.x < -8 || tBox.y < -8 || tBox.x + tBox.w > W + 8 || tBox.y + tBox.h > H + 8) {
          warnings.push({
            code: 'VIEWPORT_OVERFLOW',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Rotated layer bounds extend outside canvas (${Math.round(tBox.x)},${Math.round(tBox.y)},${Math.round(tBox.w)}x${Math.round(tBox.h)})`,
          });
        }
      }
      if (isTextLike && sc.camera?.zoom && Number(sc.camera.zoom) > 1.05 && !ly.allow_overlap) {
        const cz = Number(sc.camera.zoom);
        const visW = W / cz;
        const visH = H / cz;
        const cl = (W - visW) * 0.5;
        const ct = (H - visH) * 0.5;
        if (tBox.x < cl || tBox.y < ct || tBox.x + tBox.w > cl + visW || tBox.y + tBox.h > ct + visH) {
          warnings.push({
            code: 'CAMERA_CROP_RISK',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Camera zoom ${cz.toFixed(2)}x may crop text layer near viewport edge`,
          });
        }
      }
      if (isTextLike && ly.motion_blur?.enabled && Number(ly.motion_blur.shutter_angle || 0) >= 180) {
        const sweep = (Number(ly.motion_blur.shutter_angle) / 360) * 18;
        if (tBox.x - sweep < -8 || tBox.x + tBox.w + sweep > W + 8 || tBox.y - sweep < -8 || tBox.y + tBox.h + sweep > H + 8) {
          warnings.push({
            code: 'MOTION_BLUR_BOUNDS_OVERFLOW',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Motion blur shutter sweep may clip text outside viewport`,
          });
        }
      }
      // 0b. Missing glyph check against bundled TTF fonts
      if (isTextLike) {
        const missG = findMissingBundledGlyphs(box.rawText, Number(ly.text_style?.font_weight || 400));
        if (missG.length) {
          warnings.push({
            code: 'MISSING_GLYPH',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Glyph(s) missing from bundled fonts: ${missG.slice(0, 10).join('')}`,
          });
        }
      }

      // 1. Clipping (outside canvas)
      if ((isTextLike || isUiCard) && !ly.allow_overlap && (box.x < -8 || box.y < -8 || box.x + box.w > W + 8 || box.y + box.h > H + 8)) {
        warnings.push({
          code: 'LAYOUT_CLIPPING',
          path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
          message: `Layer extends outside canvas bounds (${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)}x${Math.round(box.h)} in ${W}x${H})`,
        });
      }

      // 2. Safe margins for text/caption
      if ((ly.type === 'text' || ly.type === 'rich_text' || ly.type === 'caption') && !ly.allow_overlap) {
        if (box.x < safeLeft || box.x + box.w > safeRight || box.y < safeTop || box.y + box.h > safeBottom) {
          warnings.push({
            code: 'SAFE_MARGIN',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
            message: `Text layer outside title-safe margins`,
          });
        }
      }

      // 3. Text overflow inside explicit height box
      if ((ly.type === 'text' || ly.type === 'rich_text') && ly.height && box.estTextH > box.h * 1.18) {
        warnings.push({
          code: 'TEXT_OVERFLOW',
          path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
          message: `Estimated text height ${Math.round(box.estTextH)}px exceeds box height ${Math.round(box.h)}px`,
        });
      }

      // 4. WCAG 2.1 contrast check
      if (ly.type === 'text' || ly.type === 'rich_text' || ly.type === 'caption') {
        const fg = parseCssColorRgba(ly.color || ly.text_style?.color || '#F4F8FC');
        const fill = parseCssColorRgba(ly.fill);
        const tbBg = ly.text_style?.text_backdrop?.enabled ? parseCssColorRgba(ly.text_style.text_backdrop.color || 'rgba(6,10,18,0.72)') : null;
        const effBg = fill ? blendOver(fill, sceneBg) : (tbBg ? blendOver(tbBg, sceneBg) : sceneBg);
        if (fg && effBg) {
          const ratio = wcagContrast(blendOver(fg, effBg), effBg);
          const minReq = box.fsize >= 36 ? 3.0 : 4.5;
          if (ratio < minReq) {
            warnings.push({
              code: 'LOW_CONTRAST',
              path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
              message: `Text contrast ${ratio.toFixed(2)}:1 is below WCAG ${minReq.toFixed(1)}:1 threshold`,
              fix_hint: ly.fill
                ? "On text layers, use top-level 'color' for TEXT color; 'fill' sets the BACKGROUND box color behind the text!"
                : "Add a semi-transparent dark gradient scrim below the text or choose a higher-contrast top-level 'color'.",
            });
          }
        if (ly.text_style?.mobile_safe && timeline.height > timeline.width) {
          const minScale = Math.min(1, Number(timeline.width || 1080) / 1080);
          const minPx = Math.max(12, Math.round(((ly.text_style.font_weight || 400) >= 650 ? 36 : 26) * minScale));
          if ((ly.text_style.font_size || 42) < minPx) {
            warnings.push({
              code: 'MOBILE_TEXT_TOO_SMALL',
              path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.text_style.font_size`,
              message: `font_size ${ly.text_style.font_size}px is below mobile_safe minimum (${minPx}px) for vertical ${timeline.width}x${timeline.height}`,
            });
          }
        }
        if (ly.text && /[\u0900-\u097F]/.test(ly.text)) {
          const fbs = ly.text_style?.font_fallback || ['Noto Sans Devanagari'];
          const hasDevaFb = fbs.some((f) => /devanagari|noto/i.test(String(f))) || /devanagari/i.test(String(ly.text_style?.font_family || ''));
          if (!hasDevaFb) {
            warnings.push({
              code: 'DEVANAGARI_FONT_FALLBACK_MISSING',
              path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.text_style.font_fallback`,
              message: 'Devanagari text detected without Noto Sans Devanagari fallback',
            });
          }
        }
        }
      }
    }

    // 5. Unintended overlap between sibling foreground layers active concurrently
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const A = items[i];
        const B = items[j];
        if (A.ly.allow_overlap || B.ly.allow_overlap) continue;
        if (A.ly.parent_id === B.ly.layer_id || B.ly.parent_id === A.ly.layer_id) continue;
        // Skip intentional text-on-card containment when one layer is a card/shape container behind text
        const aIsText = A.ly.type === 'text' || A.ly.type === 'rich_text' || A.ly.type === 'caption';
        const bIsText = B.ly.type === 'text' || B.ly.type === 'rich_text' || B.ly.type === 'caption';
        const aIsPath = A.ly.type === 'svg_graphic' || (A.ly.type === 'shape' && (A.ly.svg_path || A.ly.procedural_shape || A.ly.route_style));
        const bIsPath = B.ly.type === 'svg_graphic' || (B.ly.type === 'shape' && (B.ly.svg_path || B.ly.procedural_shape || B.ly.route_style));
        const aIsUi = A.ly.type.startsWith('ui_') && A.ly.type !== 'ui_cursor';
        const bIsUi = B.ly.type.startsWith('ui_') && B.ly.type !== 'ui_cursor';
        const aIsFlying = Boolean(A.ly.motion_path?.anchor_from || A.ly.motion_path?.anchor_to || A.ly.object_id);
        const bIsFlying = Boolean(B.ly.motion_path?.anchor_from || B.ly.motion_path?.anchor_to || B.ly.object_id);
        const ovFrames = Math.min(A.ly.end_frame, B.ly.end_frame) - Math.max(A.ly.start_frame, B.ly.start_frame);
        const pairKind = (aIsText && bIsText) ? 'TEXT_OVERLAP'
          : ((aIsText && bIsPath) || (bIsText && aIsPath)) ? 'PATH_LABEL_COLLISION'
          : (((aIsText && bIsUi) || (bIsText && aIsUi)) && ovFrames > 6 && !aIsFlying && !bIsFlying) ? 'UI_TEXT_COLLISION'
          : null;
        if (!pairKind) continue;
        // Skip if disjoint in time
        if (A.ly.end_frame <= B.ly.start_frame || B.ly.end_frame <= A.ly.start_frame) continue;
        // Skip if motion-animated layers with different z_index sharing object_id
        if (A.ly.object_id && A.ly.object_id === B.ly.object_id) continue;
        const tStart = Math.max(A.ly.start_frame, B.ly.start_frame);
        const tEnd = Math.min(A.ly.end_frame, B.ly.end_frame);
        const sampleFrames = [tStart, Math.round((tStart + tEnd) * 0.5), Math.max(tStart, tEnd - 1)];
        let maxIou = aabbIoU(A.box, B.box);
        for (const sf of sampleFrames) {
          maxIou = Math.max(maxIou, aabbIoU(A.kfBox(sf), B.kfBox(sf)));
        }
        if (maxIou > 0.12) {
          warnings.push({
            code: pairKind,
            path: `scenes.${sc.scene_id}.layers.${A.ly.layer_id},${B.ly.layer_id}`,
            message: pairKind === 'TEXT_OVERLAP' ? `Concurrent text layers overlap (${Math.round(maxIou * 100)}% of smaller box)` : `${pairKind}: ${A.ly.layer_id} overlaps ${B.ly.layer_id} (${Math.round(maxIou * 100)}%)`,
          });
        }
      }
    }
  }
  // 6. Cross-scene dissolve overlap check (prevents ghosted text collisions during dissolve cuts)
  const scs = timeline.scenes || [];
  for (let s = 1; s < scs.length; s += 1) {
    const prev = scs[s - 1];
    const cur = scs[s];
    const tr = cur.transition_in || {};
    if (tr.type !== 'dissolve' || !tr.duration_frames) continue;
    const prevText = (prev.layers || []).filter((l) => l.visible !== false && !l.allow_overlap && (l.type === 'text' || l.type === 'rich_text' || l.type === 'caption') && l.end_frame >= prev.duration_frames - 2);
    const curText = (cur.layers || []).filter((l) => l.visible !== false && !l.allow_overlap && (l.type === 'text' || l.type === 'rich_text' || l.type === 'caption') && l.start_frame <= 2);
    for (const a of prevText) {
      for (const b of curText) {
        if (a.object_id && a.object_id === b.object_id) continue;
        const iou = aabbIoU(estimateLayerBox(a, W, H), estimateLayerBox(b, W, H));
        if (iou > 0.25) {
          warnings.push({
            code: 'CROSS_SCENE_TEXT_OVERLAP',
            path: `scenes.${prev.scene_id}.${a.layer_id}->${cur.scene_id}.${b.layer_id}`,
            message: `Dissolving scenes overlap text layers (${Math.round(iou * 100)}%); exit prev earlier or use shared_object transition`,
          });
        }
      }
    }
  }


  // 7. Phase 10.1 — Frame-by-frame transition & collision sweep (BLANK_TRANSITION_GAP, FRAME_COLLISION, DUPLICATE_HANDOFF_OVERLAP)
  const isTextLike = (ly) => ly.type === 'text' || ly.type === 'rich_text' || ly.type === 'caption';
  const evalLayerOpacityAt = (ly, f) => {
    if (ly.visible === false || f < ly.start_frame || f >= ly.end_frame) return 0;
    const kfOp = ly.keyframes?.opacity;
    return Math.max(0, Math.min(1, Number(evaluateTrack(kfOp, f, ly.opacity ?? 1))));
  };
  const evalLayerBoxAt = (ly, f, baseBox, layerById) => {
    let x = baseBox.x;
    let y = baseBox.y;
    if (ly.motion_path?.points?.length >= 2) {
      const mp = evaluateMotionPath(ly.motion_path, f);
      if (Array.isArray(mp)) { x = mp[0]; y = mp[1]; }
      else if (mp && typeof mp.x === 'number') { x = mp.x; y = mp.y; }
    } else if (ly.motion_path?.source_anchor || ly.motion_path?.target_anchor) {
      // Approximate anchor-resolved flight position from referenced card boxes
      const sRef = ly.motion_path.source_anchor ? layerById.get(ly.motion_path.source_anchor.layer_id) : null;
      const tRef = ly.motion_path.target_anchor ? layerById.get(ly.motion_path.target_anchor.layer_id) : null;
      const p0 = sRef ? [Number(sRef.transform?.x || 0) + 40, Number(sRef.transform?.y || 0) + 220, 0] : [x, y, 0];
      const p1 = tRef ? [Number(tRef.transform?.x || 0) + 40, Number(tRef.transform?.y || 0) + 260, 0] : [x, y, 0];
      const raw = ly.motion_path.points || [];
      const synthMp = {
        ...ly.motion_path,
        mode: 'bezier',
        points: raw.length >= 4 ? [p0, raw[1], raw[2], p1] : [p0, [(p0[0]+p1[0])*0.5 + (ly.motion_path.arc_offset?.[0]||0), (p0[1]+p1[1])*0.5 + (ly.motion_path.arc_offset?.[1]||-120), 0], p1],
      };
      const mp = evaluateMotionPath(synthMp, f);
      if (Array.isArray(mp)) { x = mp[0]; y = mp[1]; }
      else if (mp && typeof mp.x === 'number') { x = mp.x; y = mp.y; }
    } else {
      const kx = ly.keyframes?.['transform.x'] || ly.keyframes?.x;
      const ky = ly.keyframes?.['transform.y'] || ly.keyframes?.y;
      if (kx) x = Number(evaluateTrack(kx, f, x));
      if (ky) y = Number(evaluateTrack(ky, f, y));
    }
    return { x, y, w: baseBox.w, h: baseBox.h };
  };

  for (const sc of timeline.scenes || []) {
    const dur = Math.max(1, Number(sc.duration_frames || 0));
    const fpsSc = Math.max(1, Number(timeline.fps || 30));
    const fgLayers = (sc.layers || []).filter((l) => l.visible !== false && fgTypes.has(l.type) && !l.anchor_3d);
    if (!fgLayers.length) continue;
    const layerById = new Map((sc.layers || []).map((l) => [l.layer_id, l]));
    const baseBoxes = new Map(fgLayers.map((l) => [l.layer_id, estimateLayerBox(l, W, H)]));

    // 7a. Blank transition gaps (check internal frames where all foreground layers drop below 0.10 opacity)
    const has3dBg = sc.renderer === '3d_moderngl' || sc.renderer === '3d_blender' || sc.renderer === 'hybrid' || (sc.layers || []).some((l) => l.visible !== false && (l.type === 'object_3d' || l.type === 'plate_3d' || l.type === 'video'));
    if (dur >= 12 && !has3dBg) {
      let gapStart = null;
      const flushGap = (endF) => {
        if (gapStart !== null) {
          warnings.push({
            code: 'BLANK_TRANSITION_GAP',
            path: `scenes.${sc.scene_id}.frames.${gapStart}-${endF}`,
            message: `All foreground layers nearly invisible (opacity < 0.10) for ${endF - gapStart + 1} frame(s) (${(gapStart / fpsSc).toFixed(2)}s-${(endF / fpsSc).toFixed(2)}s)`,
          });
          gapStart = null;
        }
      };
      for (let f = 2; f < dur - 2; f += 1) {
        let maxOp = 0;
        for (const ly of fgLayers) {
          const op = evalLayerOpacityAt(ly, f);
          if (op > maxOp) maxOp = op;
        }
        if (maxOp < 0.10) {
          if (gapStart === null) gapStart = f;
        } else {
          flushGap(f - 1);
        }
      }
      flushGap(dur - 3);
    }

    // 7b. Frame-by-frame collision sweep for animated/text pairs (reports contiguous frame ranges)
    const pairStats = new Map();
    for (let f = 0; f < dur; f += 1) {
      const active = [];
      for (const ly of fgLayers) {
        if (ly.allow_overlap) continue;
        const op = evalLayerOpacityAt(ly, f);
        if (op < 0.15) continue;
        active.push({ ly, op, box: evalLayerBoxAt(ly, f, baseBoxes.get(ly.layer_id), layerById) });
      }
      for (let i = 0; i < active.length; i += 1) {
        for (let j = i + 1; j < active.length; j += 1) {
          const A = active[i];
          const B = active[j];
          if (A.ly.parent_id === B.ly.layer_id || B.ly.parent_id === A.ly.layer_id) continue;
          if (A.ly.object_id && A.ly.object_id === B.ly.object_id) continue;
          if (!isTextLike(A.ly) || !isTextLike(B.ly)) continue;
          const iou = aabbIoU(A.box, B.box);
          if (iou > 0.12) {
            const pk = `${A.ly.layer_id},${B.ly.layer_id}`;
            const cur = pairStats.get(pk) || { first: f, last: f, peak: 0 };
            cur.last = f;
            if (iou > cur.peak) cur.peak = iou;
            pairStats.set(pk, cur);
          }
        }
      }

      // 7c. Duplicate phrase handoff check
      for (const ly of fgLayers) {
        const ta = ly.motion_path?.target_anchor;
        if (!ta?.layer_id || !ta?.phrase) continue;
        const tgt = layerById.get(ta.layer_id);
        if (!tgt) continue;
        const op = evalLayerOpacityAt(ly, f);
        const tgtOp = evalLayerOpacityAt(tgt, f);
        if (op > 0.05 && tgtOp > 0.05) {
          const hideUntil = tgt.ui_props?.hide_phrase_until_frame;
          const tgtShowsPhrase = hideUntil == null || f >= Number(hideUntil);
          if (tgtShowsPhrase) {
            const dk = `dup:${ly.layer_id}->${tgt.layer_id}`;
            const cur = pairStats.get(dk) || { dup: true, first: f, last: f, phrase: ta.phrase, a: ly.layer_id, b: tgt.layer_id };
            cur.last = f;
            pairStats.set(dk, cur);
          }
        }
      }
    }
    for (const [pk, st] of pairStats.entries()) {
      if (st.dup) {
        warnings.push({
          code: 'DUPLICATE_HANDOFF_OVERLAP',
          path: `scenes.${sc.scene_id}.layers.${st.a}->${st.b}`,
          message: `Moving phrase "${st.phrase}" overlaps visible target phrase on frames ${st.first}-${st.last} (${(st.first / fpsSc).toFixed(2)}s-${(st.last / fpsSc).toFixed(2)}s)`,
        });
      } else {
        // Avoid duplicating static warnings already caught by section 5
        const alreadyStatic = warnings.some((w) => w.code === 'TEXT_OVERLAP' && w.path === `scenes.${sc.scene_id}.layers.${pk}`);
        if (!alreadyStatic) {
          warnings.push({
            code: 'FRAME_COLLISION',
            path: `scenes.${sc.scene_id}.layers.${pk}`,
            message: `Animated text collision (${Math.round(st.peak * 100)}% peak IoU) on frames ${st.first}-${st.last} (${(st.first / fpsSc).toFixed(2)}s-${(st.last / fpsSc).toFixed(2)}s)`,
          });
        }
      }
    }
  }

  return { passed: warnings.length === 0, warning_count: warnings.length, warnings };
}

export function classifySceneMix(timeline) {
  const counts = {};
  let has3d = false;
  let hasBlender = false;
  for (const sc of timeline.scenes || []) {
    counts[sc.renderer] = (counts[sc.renderer] || 0) + 1;
    if (sc.renderer === '3d_moderngl' || sc.renderer === 'hybrid') has3d = true;
    if (sc.renderer === '3d_blender') { has3d = true; hasBlender = true; }
    if ((sc.layers || []).some((l) => l.type === 'object_3d')) has3d = true;
  }
  const requested_renderer = hasBlender
    ? '3d_blender'
    : has3d
      ? (counts['2d'] ? 'hybrid_colab_t4' : '3d_moderngl')
      : '2d_compositor';
  return { requested_renderer, scene_mix: counts, requires_3d: has3d, requires_blender: hasBlender };
}


function _instantiateNestedDefaults(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const srcTl = raw.timeline && typeof raw.timeline === 'object' ? raw.timeline : raw;
  if (!Array.isArray(srcTl.nested_compositions) || !srcTl.nested_compositions.length) return raw;
  const hasToken = srcTl.nested_compositions.some((nc) => JSON.stringify(nc).includes('{{'));
  if (!hasToken) return raw;
  const sub = (node, params) => {
    if (typeof node === 'string') {
      const m = node.trim().match(/^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/);
      if (m && Object.prototype.hasOwnProperty.call(params, m[1])) return params[m[1]];
      if (node.includes('{{')) {
        return node.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (all, k) =>
          Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : all);
      }
      return node;
    }
    if (Array.isArray(node)) return node.map((x) => sub(x, params));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = sub(v, params);
      return out;
    }
    return node;
  };
  const resolvedComps = srcTl.nested_compositions.map((nc) => {
    const defaults = {};
    if (nc && typeof nc.params_schema === 'object' && nc.params_schema) {
      for (const [k, meta] of Object.entries(nc.params_schema)) {
        defaults[k] = (meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'default')) ? meta.default : meta;
      }
    }
    return Object.keys(defaults).length ? sub(nc, defaults) : nc;
  });
  const clonedTl = { ...srcTl, nested_compositions: resolvedComps };
  return raw.timeline && typeof raw.timeline === 'object' ? { ...raw, timeline: clonedTl } : clonedTl;
}


function _levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = Array.from({ length: s.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s.length][t.length];
}

function _nearestKey(bad, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = _levenshtein(bad.toLowerCase(), c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  return bestD <= Math.max(3, Math.floor(bad.length * 0.55)) ? best : null;
}

function _defaultFixHint(code) {
  const map = {
    TEXT_OVERFLOW: 'Increase layer width/height, reduce text_style.font_size, or shorten text.',
    LAYOUT_CLIPPING: 'Move transform.x/y inward or shrink layer width/height to stay inside the canvas.',
    VIEWPORT_OVERFLOW: 'Keep the layer bounding box inside [0..width, 0..height].',
    TEXT_OVERLAP: 'Adjust transform.y or start_frame/end_frame so text layers do not collide.',
    LOW_CONTRAST: 'Add a semi-transparent gradient scrim below the text or pick a higher-contrast text color.',
    SAFE_MARGIN: 'Keep key text/CTA elements inside safe margins (at least 60-96px from edges).',
    MOBILE_TEXT_TOO_SMALL: 'Increase text_style.font_size to >= 28px for portrait readability.',
    MISSING_GLYPH: 'Use a supported Devanagari/Latin font fallback or replace unsupported symbols.',
    CAMERA_CROP_RISK: 'Reduce camera zoom or keep text further from frame edges.',
    MOTION_BLUR_BOUNDS_OVERFLOW: 'Reduce movement speed or pull the layer slightly inside frame bounds.',
    PATH_LABEL_COLLISION: 'Offset label transform.x/y away from the route path.',
    UI_TEXT_COLLISION: 'Adjust text position inside/outside the UI card bounds.',
    UNKNOWN_ASSET_ID: 'Check valid IDs via get_asset_catalog() or use a bare library filename in asset_src.',
    ASSET_NOT_FOUND: 'Upload the file via POST /api/assets?name=<file> or pick an existing file from get_asset_catalog({ include_library: true }).',
    UNKNOWN_KEYFRAME_PROPERTY: 'Check valid keys via get_timeline_schema({ section: "keyframes" }).',
    LAYER_OFF_CANVAS: 'Set transform.x/y inside [0..width, 0..height] (top-left coordinates) or add motion keyframes.',
    IMAGE_OCCLUDED_BY_OPAQUE_LAYER: 'Use rgba(..., alpha < 0.9) on the covering scrim/gradient, or lower its z_index below the image.',
    PARTICLES_OFF_SCREEN: 'Set particles.emitter_pos inside [0..width, 0..height] (or use emitter_shape: "full_canvas").',
    MUSIC_TOO_LOUD_UNDER_VO: 'Lower music volume to <= 0.12 (recommended 0.08-0.10) when voiceover is present; auto-ducking is on by default.',
  };
  return map[code] || 'Inspect get_timeline_schema({ section: "rules" }) or start_here() for valid authoring rules.';
}

function _colorEffectiveAlpha(raw) {
  if (!raw || typeof raw !== 'string') return 1.0;
  const s = raw.trim().toLowerCase();
  if (s === 'transparent') return 0.0;
  const parsed = parseCssColorRgba(raw);
  if (!parsed) return 1.0;
  return Array.isArray(parsed) ? (parsed[3] ?? 1.0) : (parsed.a ?? 1.0);
}

export function validateTimelineSpec(input, ctx = {}) {
  const issues = [];
  const schemaVer = input?.schema_version;
  const rawTimeline = input?.timeline ?? input;
  if (schemaVer && schemaVer !== SCHEMA_VERSION) {
    issues.push({ code: 'UNSUPPORTED_SCHEMA_VERSION', path: 'schema_version', message: `Expected schema_version '${SCHEMA_VERSION}', got '${String(schemaVer)}'` });
  }
  if (!rawTimeline || typeof rawTimeline !== 'object') {
    return {
      valid: false,
      issues: [{ code: 'INVALID_TIMELINE', path: 'timeline', message: 'timeline must be a JSON object' }],
      requested_renderer: 'unknown',
      scene_mix: {},
    };
  }

  const originalNestedComps = Array.isArray(rawTimeline?.nested_compositions) ? structuredClone(rawTimeline.nested_compositions) : null;
  const _normalizedRaw = _instantiateNestedDefaults(rawTimeline);
  const _unknownFieldWarnings = [];
  const _validLayerKeys = Object.keys(Layer.shape || {});
  const _validLayerKeySet = new Set(_validLayerKeys);
  for (const scRaw of (_normalizedRaw?.scenes || [])) {
    for (const lyRaw of (scRaw?.layers || [])) {
      if (!lyRaw || typeof lyRaw !== 'object') continue;
      if (!lyRaw.color && lyRaw.text_style && typeof lyRaw.text_style === 'object' && lyRaw.text_style.color) {
        lyRaw.color = lyRaw.text_style.color;
      }
      for (const k of Object.keys(lyRaw)) {
        if (!_validLayerKeySet.has(k)) {
          const suggest = _nearestKey(k, _validLayerKeys) || (k === 'shape' ? 'shape_kind' : null);
          _unknownFieldWarnings.push({
            code: 'UNKNOWN_FIELD',
            path: `scenes.${scRaw.scene_id || '?'}.layers.${lyRaw.layer_id || '?'}.${k}`,
            message: `Unknown layer field '${k}' will be ignored/stripped by schema validation.`,
            fix_hint: k === 'shape'
              ? "Use 'shape_kind' (e.g. 'rect', 'rounded_rect', 'ellipse') instead of 'shape'."
              : (suggest ? `Did you mean '${suggest}'? Check get_timeline_schema({ section: "layer:${lyRaw.type || 'shape'}" }).` : `Remove '${k}' or check get_timeline_schema({ section: "layer:${lyRaw.type || 'text'}" }).`),
          });
        }
      }
    }
  }
  const parsed = TimelineV5.safeParse(_normalizedRaw);
  if (!parsed.success) {
    for (const iss of parsed.error.issues) {
      issues.push({ code: 'SCHEMA_VALIDATION', path: iss.path.join('.'), message: iss.message });
    }
    return { valid: false, issues, requested_renderer: 'unknown', scene_mix: {} };
  }

  const tl = parsed.data;
  if (originalNestedComps) tl.nested_compositions = originalNestedComps;
  const maxFrames = tl.budgets?.max_frames ?? 18000;
  const maxPixels = tl.budgets?.max_pixels ?? 8294400;
  const maxLayers = tl.budgets?.max_layers_per_scene ?? 120;

  if (tl.width * tl.height > maxPixels) {
    issues.push({ code: 'BUDGET_EXCEEDED', path: 'width,height', message: `Resolution ${tl.width}x${tl.height} exceeds max_pixels ${maxPixels}` });
  }

  let totalFrames = 0;
  const seenScenes = new Set();
  for (const sc of tl.scenes) {
    if (seenScenes.has(sc.scene_id)) {
      issues.push({ code: 'DUPLICATE_SCENE_ID', path: `scenes.${sc.scene_id}`, message: `Duplicate scene_id '${sc.scene_id}'` });
    }
    seenScenes.add(sc.scene_id);
    totalFrames += sc.duration_frames;

    if (sc.layers.length > maxLayers) {
      issues.push({ code: 'BUDGET_EXCEEDED', path: `scenes.${sc.scene_id}.layers`, message: `Layer count ${sc.layers.length} exceeds ${maxLayers}` });
    }

    const seenLayers = new Set();
    for (const ly of sc.layers) {
      if (seenLayers.has(ly.layer_id)) {
        issues.push({ code: 'DUPLICATE_LAYER_ID', path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`, message: `Duplicate layer_id '${ly.layer_id}'` });
      }
      seenLayers.add(ly.layer_id);
      if (ly.end_frame < ly.start_frame) {
        issues.push({ code: 'INVALID_FRAME_RANGE', path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`, message: `end_frame (${ly.end_frame}) must be >= start_frame (${ly.start_frame})` });
      }
      if (ly.asset_src) checkAssetRef(ly.asset_src, `scenes.${sc.scene_id}.layers.${ly.layer_id}.asset_src`, issues, ctx);
      if (ly.object_3d?.mesh_asset) checkAssetRef(ly.object_3d.mesh_asset, `scenes.${sc.scene_id}.layers.${ly.layer_id}.object_3d.mesh_asset`, issues, ctx);
      if (ly.svg_path && /<script|onerror|onload|javascript:/i.test(ly.svg_path)) {
        issues.push({ code: 'UNSAFE_SVG', path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.svg_path`, message: 'Active content disallowed in svg_path' });
      }
    }

    // Check parenting & constraint cycles
    for (const depErr of validateDependencies(sc)) issues.push(depErr);
  }

  if (totalFrames > maxFrames) {
    issues.push({ code: 'BUDGET_EXCEEDED', path: 'scenes', message: `Total frames ${totalFrames} exceeds max_frames ${maxFrames}` });
  }

  for (const at of tl.audio_tracks || []) {
    if (at.end_frame < at.start_frame) {
      issues.push({ code: 'INVALID_AUDIO_RANGE', path: `audio_tracks.${at.track_id}`, message: 'end_frame must be >= start_frame' });
    }
    if (at.asset_src) checkAssetRef(at.asset_src, `audio_tracks.${at.track_id}.asset_src`, issues, ctx);
  }

  const mix = classifySceneMix(tl);
  if (ctx.strictCapabilities?.blender_rendering === false && mix.requires_blender) {
    issues.push({ code: 'RENDERER_UNAVAILABLE', path: 'scenes', message: 'Blender 3D renderer is not enabled on this deployment' });
  }

  const warnings = [];
  const validLayerKfKeys = new Set(ANIMATABLE_KEYFRAME_PROPERTIES.all_layer_keys);
  const validCamKfKeys = new Set(ANIMATABLE_KEYFRAME_PROPERTIES.camera);

  const warnAssetIfMissing = (src, fieldPath) => {
    if (!src || typeof src !== 'string') return;
    const raw = src.trim();
    if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('synth:') || raw.startsWith('bed:')) return;
    if (FORBIDDEN_PATH_RE.test(raw) || FORBIDDEN_SCHEME_RE.test(raw)) return;
    const cleaned = raw.replace(/^asset:\/\//i, '').trim();
    let found = false;
    if (ctx.assetService && ctx.ownerId && typeof ctx.assetService.resolveAssetFile === 'function') {
      found = Boolean(ctx.assetService.resolveAssetFile(ctx.ownerId, raw, { autoRegister: false }));
    } else if (ctx.libraryDir) {
      if (/^(?:ast|av)_[a-z0-9]+$/i.test(cleaned)) {
        // Cannot verify owner DB asset ID without assetService
        return;
      }
      found = fs.existsSync(path.join(ctx.libraryDir, path.basename(cleaned)));
    } else {
      return;
    }
    if (!found) {
      const isId = /^(?:ast|av)_[a-z0-9]+$/i.test(cleaned) || raw.toLowerCase().startsWith('asset://');
      const code = isId ? 'UNKNOWN_ASSET_ID' : 'ASSET_NOT_FOUND';
      warnings.push({
        code,
        path: fieldPath,
        message: isId
          ? `Asset ID '${raw}' was not found in the owner catalog`
          : `asset_src '${raw}' was not found in owner catalog or library`,
        fix_hint: _defaultFixHint(code),
      });
    }
  };

  const checkLayerKfs = (ly, prefix) => {
    const kfs = ly.keyframes || {};
    for (const k of Object.keys(kfs)) {
      if (k.startsWith('rich_span.')) continue;
      if (!validLayerKfKeys.has(k)) {
        const aliasTarget = ANIMATABLE_KEYFRAME_PROPERTIES.aliases[k];
        const near = aliasTarget || _nearestKey(k, ANIMATABLE_KEYFRAME_PROPERTIES.all_layer_keys);
        const hint = near ? `Use '${near}' instead of '${k}'.` : _defaultFixHint('UNKNOWN_KEYFRAME_PROPERTY');
        warnings.push({
          code: 'UNKNOWN_KEYFRAME_PROPERTY',
          path: `${prefix}.keyframes.${k}`,
          message: `Unknown or unrendered keyframe property '${k}' on layer type '${ly.type}'${near ? ` (did you mean '${near}'?)` : ''}.`,
          fix_hint: hint,
        });
      }
    }
  };

  for (const sc of tl.scenes) {
    if (sc.post_grade?.lut_cube_asset) warnAssetIfMissing(sc.post_grade.lut_cube_asset, `scenes.${sc.scene_id}.post_grade.lut_cube_asset`);
    const camKfs = sc.camera?.keyframes || {};
    for (const ck of Object.keys(camKfs)) {
      if (!validCamKfKeys.has(ck)) {
        const nearC = _nearestKey(ck, ANIMATABLE_KEYFRAME_PROPERTIES.camera);
        warnings.push({
          code: 'UNKNOWN_KEYFRAME_PROPERTY',
          path: `scenes.${sc.scene_id}.camera.keyframes.${ck}`,
          message: `Unknown camera keyframe property '${ck}'. Valid camera keys: ${ANIMATABLE_KEYFRAME_PROPERTIES.camera.join(', ')}.`,
          fix_hint: nearC ? `Use '${nearC}' instead of '${ck}'.` : `Use one of: ${ANIMATABLE_KEYFRAME_PROPERTIES.camera.join(', ')}.`,
        });
      }
    }
    for (const ly of sc.layers) {
      checkLayerKfs(ly, `scenes.${sc.scene_id}.layers.${ly.layer_id}`);
      if (ly.asset_src) warnAssetIfMissing(ly.asset_src, `scenes.${sc.scene_id}.layers.${ly.layer_id}.asset_src`);
      if (ly.object_3d?.mesh_asset) warnAssetIfMissing(ly.object_3d.mesh_asset, `scenes.${sc.scene_id}.layers.${ly.layer_id}.object_3d.mesh_asset`);
    }
  }
  for (const ly of tl.persistent_layers || []) {
    checkLayerKfs(ly, `persistent_layers.${ly.layer_id}`);
    if (ly.asset_src) warnAssetIfMissing(ly.asset_src, `persistent_layers.${ly.layer_id}.asset_src`);
  }
  for (const nc of tl.nested_compositions || []) {
    for (const ly of nc.layers || []) {
      checkLayerKfs(ly, `nested_compositions.${nc.composition_id}.layers.${ly.layer_id}`);
      if (ly.asset_src) warnAssetIfMissing(ly.asset_src, `nested_compositions.${nc.composition_id}.layers.${ly.layer_id}.asset_src`);
    }
  }
  for (const at of tl.audio_tracks || []) {
    if (at.asset_src) warnAssetIfMissing(at.asset_src, `audio_tracks.${at.track_id}.asset_src`);
  }

  warnings.push(..._unknownFieldWarnings);
  const layout_audit = runLayoutAndContrastAudit(tl);
  if (tl.scenes.some((sc) => sc.strict_layout_qc) && !layout_audit.passed) {
    for (const w of layout_audit.warnings) {
      issues.push({ code: w.code, path: w.path, message: w.message });
    }
  }
  const canvasW = Number(tl.width || 1920);
  const canvasH = Number(tl.height || 1080);
  for (const sc of tl.scenes) {
    const layers = sc.layers || [];
    for (const ly of layers) {
      if (!ly.visible) continue;
      // 1) LAYER_OFF_CANVAS check (skip layers with position keyframes or motion_path or 3D objects)
      if (!['object_3d', 'camera', 'light', 'background', 'gradient', 'particles', 'plate_3d'].includes(ly.type)) {
        const kfs = ly.keyframes || {};
        const moves = Boolean(ly.motion_path || kfs.x || kfs.y || kfs['transform.x'] || kfs['transform.y']);
        if (!moves) {
          const lx = Number(ly.transform?.x ?? 0);
          const lyPos = Number(ly.transform?.y ?? 0);
          const lw = Number(ly.width ?? 0);
          const lh = Number(ly.height ?? 0);
          if (lw > 0 && lh > 0 && (lx + lw <= 0 || lx >= canvasW || lyPos + lh <= 0 || lyPos >= canvasH)) {
            warnings.push({
              code: 'LAYER_OFF_CANVAS',
              path: `scenes.${sc.scene_id}.layers.${ly.layer_id}`,
              message: `Layer '${ly.layer_id}' bounding box [${lx}, ${lyPos}, ${lx + lw}, ${lyPos + lh}] is completely outside canvas ${canvasW}x${canvasH}.`,
              fix_hint: _defaultFixHint('LAYER_OFF_CANVAS'),
            });
          }
        }
      }
      // 2) PARTICLES_OFF_SCREEN check
      if (ly.type === 'particles' && ly.particles && ly.particles.emitter_shape !== 'full_canvas' && Array.isArray(ly.particles.emitter_pos)) {
        const [ex, ey] = ly.particles.emitter_pos;
        if (ex < 0 || ex > canvasW || ey < 0 || ey > canvasH) {
          warnings.push({
            code: 'PARTICLES_OFF_SCREEN',
            path: `scenes.${sc.scene_id}.layers.${ly.layer_id}.particles.emitter_pos`,
            message: `Particle emitter_pos [${ex}, ${ey}] is outside visible canvas ${canvasW}x${canvasH}.`,
            fix_hint: _defaultFixHint('PARTICLES_OFF_SCREEN'),
          });
        }
      }
    }
    // 3) IMAGE_OCCLUDED_BY_OPAQUE_LAYER check
    const mediaLayers = layers.filter((l) => l.visible && (l.type === 'image' || l.type === 'video'));
    const coverLayers = layers.filter((l) => l.visible && ['shape', 'background', 'gradient'].includes(l.type));
    for (const img of mediaLayers) {
      const ix = Number(img.transform?.x ?? 0);
      const iy = Number(img.transform?.y ?? 0);
      const iw = Number(img.width ?? canvasW);
      const ih = Number(img.height ?? canvasH);
      const imgArea = Math.max(1, iw * ih);
      const imgZ = Number(img.z_index ?? 0);
      for (const cov of coverLayers) {
        if (Number(cov.z_index ?? 0) <= imgZ) continue;
        // Time overlap check
        const ovStart = Math.max(Number(img.start_frame ?? 0), Number(cov.start_frame ?? 0));
        const ovEnd = Math.min(Number(img.end_frame ?? 1e9), Number(cov.end_frame ?? 1e9));
        if (ovEnd <= ovStart) continue;
        // Effective opacity check
        const cop = Number(cov.opacity ?? 1);
        let isOpaque = false;
        if (cov.type === 'gradient') {
          const stops = cov.gradient?.stops || [];
          isOpaque = stops.length >= 2 && stops.every((s) => _colorEffectiveAlpha(s.color) * cop >= 0.98);
        } else {
          isOpaque = _colorEffectiveAlpha(cov.fill || cov.color || '#000000') * cop >= 0.98;
        }
        if (!isOpaque) continue;
        const cx = Number(cov.transform?.x ?? 0);
        const cy = Number(cov.transform?.y ?? 0);
        const cw = Number(cov.width ?? canvasW);
        const ch = Number(cov.height ?? canvasH);
        const ox = Math.max(0, Math.min(ix + iw, cx + cw) - Math.max(ix, cx));
        const oy = Math.max(0, Math.min(iy + ih, cy + ch) - Math.max(iy, cy));
        if ((ox * oy) / imgArea >= 0.9) {
          warnings.push({
            code: 'IMAGE_OCCLUDED_BY_OPAQUE_LAYER',
            path: `scenes.${sc.scene_id}.layers.${cov.layer_id}`,
            message: `Opaque ${cov.type} layer '${cov.layer_id}' (z=${cov.z_index}) completely covers '${img.layer_id}' (z=${img.z_index}).`,
            fix_hint: _defaultFixHint('IMAGE_OCCLUDED_BY_OPAQUE_LAYER'),
          });
        }
      }
    }
  }
  // 4) MUSIC_TOO_LOUD_UNDER_VO check
  const hasVo = (tl.audio_tracks || []).some((t) => t.kind === 'voiceover');
  if (hasVo) {
    for (const at of tl.audio_tracks || []) {
      if (at.kind === 'music' && Number(at.volume ?? 1) > 0.12) {
        warnings.push({
          code: 'MUSIC_TOO_LOUD_UNDER_VO',
          path: `audio_tracks.${at.track_id}.volume`,
          message: `Music track '${at.track_id}' volume (${at.volume}) is above 0.12 while voiceover is present.`,
          fix_hint: _defaultFixHint('MUSIC_TOO_LOUD_UNDER_VO'),
        });
      }
    }
  }
  for (const w of layout_audit.warnings || []) {
    warnings.push({ ...w, fix_hint: w.fix_hint || _defaultFixHint(w.code) });
  }

  return {
    valid: issues.length === 0,
    issues,
    warnings,
    warning_count: warnings.length,
    requested_renderer: mix.requested_renderer,
    scene_mix: mix.scene_mix,
    total_frames: totalFrames,
    layout_audit,
    normalized: tl,
  };
}
