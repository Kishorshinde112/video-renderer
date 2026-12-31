// Non-destructive Phase 10 audio helpers: audio-only stream-copy remux fast-path,
// TTS-to-scene duration edit proposals, and word-timestamp caption layer proposals.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { V5Error } from './errors.js';

const AUDIO_MIX_PY = path.join(path.dirname(new URL(import.meta.url).pathname), '../../renderer_v5/audio_mix.py');
const DEFAULT_PY = '/data/video-studio/.venv/bin/python';
const DEFAULT_FFMPEG = '/data/video-studio/bin/ffmpeg';

export function videoStreamMd5(mp4Path, { ffmpegBin = DEFAULT_FFMPEG } = {}) {
  const proc = spawnSync(ffmpegBin, ['-v', 'error', '-i', mp4Path, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (proc.status !== 0) {
    throw new V5Error('RENDER_FAILED', `ffmd5 failed: ${(proc.stderr || '').trim().slice(-200)}`);
  }
  const m = String(proc.stdout || '').match(/MD5=([0-9a-fA-F]+)/);
  return m ? m[1].toLowerCase() : String(proc.stdout || '').trim();
}

/**
 * Mix updated audio_tracks (and master_audio) and stream-copy the cached video untouched (`-c:v copy`).
 * Zero video frames are rendered. Returns `{ audio_qc, remux }` with MD5 proof.
 */
export function remuxAudioOnlyFastPath({
  videoMp4,
  outputMp4,
  audioTracks,
  masterAudio = null,
  fps = 30,
  totalFrames,
  libraryDir = '/data/spikes/studio/library',
  outputQcPath = null,
  pythonBin = DEFAULT_PY,
} = {}) {
  if (!videoMp4 || !fs.existsSync(videoMp4)) {
    throw new V5Error('INVALID_INPUT', `Source video MP4 not found for audio-only remux: ${videoMp4}`);
  }
  const workDir = fs.mkdtempSync('/tmp/v5_audio_remux_');
  const bundlePath = path.join(workDir, 'bundle.json');
  try {
    fs.writeFileSync(bundlePath, JSON.stringify({
      audio_tracks: audioTracks || [],
      master_audio: masterAudio || null,
      fps,
      total_frames: totalFrames,
      library_dir: libraryDir,
      output_qc: outputQcPath || null,
    }, null, 2));
    const proc = spawnSync(pythonBin, [AUDIO_MIX_PY, '--remux-video', videoMp4, bundlePath, outputMp4], {
      encoding: 'utf8',
      timeout: 180000,
      env: { ...process.env },
    });
    if (proc.status !== 0) {
      throw new V5Error('RENDER_FAILED', `Audio-only remux failed: ${(proc.stderr || proc.stdout || '').trim().slice(-300)}`);
    }
    const line = String(proc.stdout || '').trim().split('\n').pop() || '{}';
    return JSON.parse(line);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Non-destructive helper: propose JSON Patch resizing a scene's `duration_frames`
 * to comfortably fit a voiceover track's synthesized `word_timestamps` + tail padding.
 */
export function buildFitSceneToTtsProposal(scene, audioTrack, { paddingFrames = 12 } = {}) {
  const words = audioTrack?.word_timestamps || [];
  if (!words.length) {
    return { needed: false, reason: 'no_word_timestamps', patch: [] };
  }
  const lastEnd = Math.max(...words.map((w) => Number(w.end_frame || 0)));
  const startF = Number(audioTrack.start_frame || 0);
  const required = Math.max(1, lastEnd - startF + Math.max(0, Number(paddingFrames || 0)));
  const current = Number(scene.duration_frames || 0);
  if (required <= current) {
    return { needed: false, reason: 'already_fits', current_frames: current, required_frames: required, patch: [] };
  }
  return {
    needed: true,
    scene_id: scene.scene_id,
    current_frames: current,
    required_frames: required,
    patch: [{ op: 'replace', path: '/duration_frames', value: required }],
  };
}

/**
 * Non-destructive helper: convert `word_timestamps` into editable caption layer JSON Patch ops.
 * Groups words into readable mobile chunks (`wordsPerChunk`). Preserves Devanagari Hindi/Marathi text.
 */
export function buildCaptionsFromWordTimestampsProposal(scene, audioTrack, {
  wordsPerChunk = 4,
  y = 1480,
  width = 912,
  x = 84,
  fontSize = 40,
  zIndex = 30,
  highlightColor = '#5EF0D2',
} = {}) {
  const words = [...(audioTrack?.word_timestamps || [])].sort((a, b) => a.start_frame - b.start_frame);
  if (!words.length) return { count: 0, patch: [] };
  const chunks = [];
  for (let i = 0; i < words.length; i += Math.max(1, wordsPerChunk)) {
    chunks.push(words.slice(i, i + Math.max(1, wordsPerChunk)));
  }
  const maxEnd = Number(scene.duration_frames || 999999);
  const patch = [];
  chunks.forEach((grp, idx) => {
    const sf = Math.max(0, Math.min(maxEnd - 1, Number(grp[0].start_frame)));
    const ef = Math.max(sf + 1, Math.min(maxEnd, Number(grp[grp.length - 1].end_frame)));
    const layer = {
      layer_id: `cap_${audioTrack.track_id}_${idx}`,
      type: 'caption',
      z_index: zIndex,
      start_frame: sf,
      end_frame: ef,
      transform: { x, y },
      width,
      text: grp.map((w) => w.word).join(' '),
      color: '#FFFFFF',
      fill: 'rgba(6,18,31,0.78)',
      corner_radius: 14,
      text_style: {
        font_family: 'Inter',
        font_weight: 700,
        font_size: fontSize,
        align: 'center',
        max_width: width - 32,
        animation_mode: 'word_pop',
        stagger_frames: 2,
      },
      allow_overlap: true,
      metadata: {
        source_track_id: audioTrack.track_id,
        highlight_color: highlightColor,
        word_timestamps: grp,
      },
    };
    patch.push({ op: 'add', path: '/layers/-', value: layer });
  });
  return { count: patch.length, patch };
}
