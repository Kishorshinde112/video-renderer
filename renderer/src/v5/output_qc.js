// Mandatory Pre-Render & Post-Render Output QC Gate for Video Studio V5 & Legacy Routes.
// Rejects renders when requested narration/audio is missing or silent, when MP4 duration
// diverges from the measured timeline duration, when video decoding/dimensions fail,
// or when blocking layout collisions/clipping/missing glyphs are detected.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { validateTimelineSpec, runLayoutAndContrastAudit } from './validator.js';

const FF_BIN = '/data/video-studio/bin';

export const BLOCKING_LAYOUT_CODES = new Set([
  'TEXT_OVERLAP',
  'FRAME_COLLISION',
  'LAYOUT_CLIPPING',
  'VIEWPORT_OVERFLOW',
  'MISSING_GLYPH',
  'BLANK_TRANSITION_GAP',
  'DUPLICATE_HANDOFF_OVERLAP',
  'TEXT_OVERFLOW',
]);

export function runPreRenderQc(timeline, { expectAudio = false, strictLayout = true } = {}) {
  const validation = validateTimelineSpec(timeline, {});
  const layoutAudit = validation.layout_audit || runLayoutAndContrastAudit(timeline);
  const failures = [];

  if (!validation.valid) {
    for (const iss of validation.issues || []) {
      failures.push({ code: iss.code || 'SCHEMA_VALIDATION', path: iss.path || '', message: iss.message });
    }
  }
  if (expectAudio && !(timeline?.audio_tracks || []).length) {
    failures.push({
      code: 'AUDIO_TRACKS_MISSING',
      path: 'audio_tracks',
      message: 'Narration or audio was requested, but timeline contains zero audio_tracks',
    });
  }
  if (strictLayout) {
    for (const w of layoutAudit.warnings || []) {
      if (BLOCKING_LAYOUT_CODES.has(w.code)) {
        failures.push({ code: w.code, path: w.path || '', message: w.message });
      }
    }
  }
  return {
    passed: failures.length === 0,
    failures,
    validation,
    layout_audit: layoutAudit,
  };
}

function probeMp4(mp4Path) {
  const raw = execFileSync(
    path.join(FF_BIN, 'ffprobe'),
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4Path],
    { encoding: 'utf8', timeout: 30000 },
  );
  return JSON.parse(raw);
}

function detectAudioVolume(mp4Path) {
  const p = spawnSync(
    path.join(FF_BIN, 'ffmpeg'),
    ['-hide_banner', '-i', mp4Path, '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
  );
  const log = `${p.stderr || ''}\n${p.stdout || ''}`;
  return parseVolumeLog(log);
}

function parseVolumeLog(log) {
  const meanM = /mean_volume:\s*([-0-9.]+|-[a-z]+)\s*dB/i.exec(log);
  const maxM = /max_volume:\s*([-0-9.]+|-[a-z]+)\s*dB/i.exec(log);
  const parseDb = (m) => {
    if (!m) return -91;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : -91;
  };
  return {
    mean_volume_db: Number(parseDb(meanM).toFixed(2)),
    max_volume_db: Number(parseDb(maxM).toFixed(2)),
    clipping_detected: parseDb(maxM) >= -0.05,
  };
}

export function runPostRenderOutputQc({
  mp4Path,
  timeline,
  expectedHasAudio = false,
  expectedDurationSec = null,
  v5Qc = null,
  layoutAudit = null,
  strictLayout = true,
} = {}) {
  const failures = [];
  if (!mp4Path || !fs.existsSync(mp4Path) || fs.statSync(mp4Path).size < 1024) {
    return {
      passed: false,
      failures: [{ code: 'MP4_MISSING_OR_EMPTY', path: String(mp4Path || ''), message: 'Output MP4 missing or smaller than 1024 bytes' }],
      metrics: {},
    };
  }

  let probe;
  try {
    probe = probeMp4(mp4Path);
  } catch (e) {
    return {
      passed: false,
      failures: [{ code: 'FFPROBE_FAILED', path: mp4Path, message: `ffprobe failed: ${e.message}` }],
      metrics: {},
    };
  }

  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const formatDur = Number(probe.format?.duration || 0);
  const totalFrames = (timeline?.scenes || []).reduce((acc, sc) => acc + Math.max(0, Number(sc.duration_frames || 0)), 0);
  const fps = Math.max(1, Number(timeline?.fps || 25));
  const expDur = expectedDurationSec != null ? Number(expectedDurationSec) : (totalFrames / fps);
  const needAudio = Boolean(expectedHasAudio || (timeline?.audio_tracks || []).length > 0);

  if (v5Qc && v5Qc.decode_check_passed === false) {
    failures.push({ code: 'DECODE_CHECK_FAILED', path: mp4Path, message: 'Renderer reported decode_check_passed=false' });
  }

  if (!videoStreams.length) {
    failures.push({ code: 'VIDEO_STREAM_MISSING', path: mp4Path, message: 'Output MP4 contains no video stream' });
  } else {
    const vs = videoStreams[0];
    const expW = Number(timeline?.width || 0);
    const expH = Number(timeline?.height || 0);
    if (expW > 0 && expH > 0 && (Number(vs.width) !== expW || Number(vs.height) !== expH)) {
      failures.push({
        code: 'RESOLUTION_MISMATCH',
        path: 'streams[video]',
        message: `Expected ${expW}x${expH}, got ${vs.width}x${vs.height}`,
      });
    }
  }

  let volStats = null;
  if (needAudio) {
    if (!audioStreams.length) {
      failures.push({
        code: 'AUDIO_STREAM_MISSING',
        path: 'streams[audio]',
        message: 'Narration/audio was requested, but output MP4 has zero audio streams',
      });
    } else {
      volStats = detectAudioVolume(mp4Path);
      if (volStats.mean_volume_db < -60 || volStats.max_volume_db < -50) {
        failures.push({
          code: 'AUDIO_SILENT',
          path: 'streams[audio]',
          message: `Output audio stream is silent (mean=${volStats.mean_volume_db} dB, max=${volStats.max_volume_db} dB)`,
        });
      }
      const aDur = Number(audioStreams[0].duration || formatDur || 0);
      if (expDur >= 3.0 && aDur > 0 && aDur < expDur * 0.5) {
        failures.push({
          code: 'AUDIO_DURATION_TRUNCATED',
          path: 'streams[audio]',
          message: `Audio stream duration ${aDur.toFixed(2)}s is less than 50% of expected ${expDur.toFixed(2)}s`,
        });
      }
    }
  }

  if (expDur > 0) {
    const tol = Math.max(0.6, expDur * 0.03);
    if (Math.abs(formatDur - expDur) > tol) {
      failures.push({
        code: 'DURATION_MISMATCH',
        path: 'format.duration',
        message: `Actual MP4 duration ${formatDur.toFixed(3)}s deviates from expected ${expDur.toFixed(3)}s (tolerance ±${tol.toFixed(3)}s)`,
      });
    }
  }

  if (strictLayout && layoutAudit && Array.isArray(layoutAudit.warnings)) {
    for (const w of layoutAudit.warnings) {
      if (BLOCKING_LAYOUT_CODES.has(w.code)) {
        failures.push({
          code: `LAYOUT_${w.code}`,
          path: w.path || '',
          message: w.message,
        });
      }
    }
  }

  const metrics = {
    bytes: fs.statSync(mp4Path).size,
    width: videoStreams[0]?.width ?? null,
    height: videoStreams[0]?.height ?? null,
    video_codec: videoStreams[0]?.codec_name ?? null,
    audio_codec: audioStreams[0]?.codec_name ?? null,
    audio_streams: audioStreams.length,
    duration_s: Number(formatDur.toFixed(3)),
    expected_duration_s: Number(expDur.toFixed(3)),
    audio_volume: volStats,
    layout_warning_count: layoutAudit?.warning_count ?? 0,
  };

  return { passed: failures.length === 0, failures, metrics };
}

export function assertPostRenderOutputQc(opts) {
  const res = runPostRenderOutputQc(opts);
  if (!res.passed) {
    const summary = res.failures.map((f) => `${f.code}: ${f.message}`).join('; ');
    const err = new Error(`OUTPUT_QC_FAILED: ${summary}`);
    err.qcResult = res;
    throw err;
  }
  return res;
}
