// Projects on disk + a single render worker (one render at a time keeps 4 vCPU / 8 GB safe).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { compile, ROOT, mediaDuration } from './compile.js';
import { Spec } from './spec.js';

const FF = '/data/video-studio/bin';
const PDIR = path.join(ROOT, 'projects');
fs.mkdirSync(PDIR, { recursive: true });
const ENV = { ...process.env, PATH: `${FF}:${process.env.PATH}`, DO_NOT_TRACK: '1', HYPERFRAMES_TELEMETRY: '0',
  HYPERFRAMES_CACHE_DIR: '/data/spikes/hyperframes/.hfcache' };

const file = (id) => path.join(PDIR, id, 'project.json');
export const validId = (id) => /^[a-z0-9]{12}$/.test(id);
export function load(id) { if (!validId(id) || !fs.existsSync(file(id))) return null; return JSON.parse(fs.readFileSync(file(id), 'utf8')); }
function save(p) { p.updatedAt = new Date().toISOString(); fs.writeFileSync(file(p.id) + '.tmp', JSON.stringify(p, null, 2)); fs.renameSync(file(p.id) + '.tmp', file(p.id)); return p; }

export function create(specIn) {
  const spec = Spec.parse(specIn);
  const id = crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 12);
  const dir = path.join(PDIR, id); fs.mkdirSync(dir, { recursive: true });
  return save({ id, dir, spec, status: 'draft', createdAt: new Date().toISOString(), renders: {}, history: [] });
}
export function replaceSpec(id, specIn) { const p = load(id); if (!p) return null; p.history.push(p.spec); p.spec = Spec.parse(specIn); p.status = 'draft'; return save(p); }
export function updateScene(id, index, patch) {
  const p = load(id); if (!p) return null;
  if (!p.spec.scenes[index]) throw new Error(`no scene ${index}`);
  const next = structuredClone(p.spec); next.scenes[index] = { ...next.scenes[index], ...patch };
  p.history.push(p.spec); p.spec = Spec.parse(next); p.status = 'draft'; return save(p);
}
export function list() {
  return fs.readdirSync(PDIR).filter(validId).map(load).filter(Boolean)
    .map((p) => ({ id: p.id, title: p.spec.title, status: p.status, updatedAt: p.updatedAt })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const queue = []; let busy = false;
export function enqueue(id, mode, callbackUrl) {
  const p = load(id); if (!p) return null;
  p.renders[mode] = { status: 'queued', queuedAt: new Date().toISOString(), callbackUrl: callbackUrl || null };
  p.status = `${mode}_queued`; save(p); queue.push({ id, mode }); setImmediate(work); return p;
}

function run(cmd, args, cwd, log) {
  return new Promise((res, rej) => {
    const c = spawn(cmd, args, { cwd, env: ENV });
    const out = []; c.stdout.on('data', (d) => out.push(d)); c.stderr.on('data', (d) => out.push(d));
    c.on('close', (code) => { const s = Buffer.concat(out).toString(); fs.appendFileSync(log, `$ ${cmd} ${args.join(' ')}\n${s}\n`);
      code === 0 ? res(s) : rej(new Error(`${path.basename(cmd)} exited ${code}: ${s.split('\n').filter(Boolean).slice(-4).join(' | ')}`)); });
  });
}
const hasAudio = (f) => execFileSync(`${FF}/ffprobe`, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', f]).toString().trim() !== '';

async function work() {
  if (busy || !queue.length) return; busy = true;
  const { id, mode } = queue.shift(); let p = load(id); const r = p.renders[mode];
  const outDir = path.join(p.dir, 'out'); fs.mkdirSync(outDir, { recursive: true });
  const log = path.join(p.dir, `${mode}.log`); fs.writeFileSync(log, '');
  const t0 = Date.now();
  try {
    Object.assign(r, { status: 'compiling', startedAt: new Date().toISOString() }); p.status = `${mode}_rendering`; save(p);
    let files;
    const final = path.join(outDir, mode+'.mp4');
    let extraMeta = {};
    if (p.spec.scenes.some(x=>x.block==='colab_v4')) {
      Object.assign(r,{status:'rendering',renderer:'colab_v4'}); save(p);
      files = await (await import('./colab-v4.js')).colabV4(p, mode);
    } else if ((process.env.STUDIO_RENDER_BACKEND || 'colab') === 'colab') {
      // Permanent GPU-only enforcement: legacy & Telegram routes MUST render on Colab GPU (zero CPU Hyperframes fallback!)
      const { checkColabAvailability, renderV5TimelineOnColab } = await import('/data/spikes/studio-v5-staging/src/v5/colab_bridge.js');
      const { compileLegacyProjectToV5 } = await import('/data/spikes/studio-v5-staging/src/v5/legacy_to_v5.js');
      const { runPreRenderQc, assertPostRenderOutputQc } = await import('/data/spikes/studio-v5-staging/src/v5/output_qc.js');
      const allowRealGpu = process.env.STUDIO_ALLOW_REAL_GPU === '1';
      const avail = checkColabAvailability({ allowRealGpu });
      if (!avail.available) {
        throw new Error('RENDERER_UNAVAILABLE: Colab GPU renderer unavailable or disabled; local CPU Hyperframes fallback is strictly prohibited');
      }
      if (p.spec.scenes.some(x => x.renderer === '3d_blender' || x.block === 'blender')) {
        throw new Error('RENDERER_UNAVAILABLE: Blender GPU rendering is not configured on Colab; CPU fallback is strictly prohibited');
      }
      const cWorkDir = path.join(p.dir, `colab_${mode}_${Date.now()}`);
      Object.assign(r, { status: 'compiling_audio', renderer: 'colab_t4_v5_unified', gpu_only: true }); save(p);
      const compiled = await compileLegacyProjectToV5(p, {
        mode,
        workDir: cWorkDir,
        libraryDir: path.join(ROOT, 'library'),
        synthesizeAudio: true,
      });
      const v5tl = compiled.timeline;
      const preQc = runPreRenderQc(v5tl, { expectAudio: compiled.expectedHasAudio, strictLayout: true });
      if (!preQc.passed) {
        const msg = preQc.failures.map((f) => `${f.code}: ${f.message}`).join('; ');
        throw new Error(`PRE_RENDER_QC_FAILED: ${msg}`);
      }
      Object.assign(r, {
        status: 'rendering',
        renderer: 'colab_t4_v5_unified',
        gpu_only: true,
        audio_tracks: v5tl.audio_tracks.length,
        expected_duration: compiled.expectedDurationSec,
      }); save(p);
      const res = await renderV5TimelineOnColab({
        timeline: v5tl,
        workDir: cWorkDir,
        gpu: 'T4',
        qualityMode: mode === 'final' ? 'final' : 'preview',
        allowRealGpu: true,
        dryRun: false,
        bundledAudioFiles: compiled.bundledAudioFiles,
        bundledAssetFiles: compiled.bundledAssetFiles,
        libraryDir: path.join(ROOT, 'library'),
      });
      const postQc = assertPostRenderOutputQc({
        mp4Path: res.master_mp4,
        timeline: v5tl,
        expectedHasAudio: compiled.expectedHasAudio,
        expectedDurationSec: compiled.expectedDurationSec,
        v5Qc: res.v5_qc,
        layoutAudit: preQc.layout_audit,
        strictLayout: true,
      });
      fs.copyFileSync(res.master_mp4, final);
      files = [`${mode}.mp4`];
      if (res.storyboard_jpg && fs.existsSync(res.storyboard_jpg)) {
        const sbOut = path.join(outDir, `${mode}-storyboard.jpg`);
        fs.copyFileSync(res.storyboard_jpg, sbOut);
        files.push(`${mode}-storyboard.jpg`);
      }
      if (mode === 'final') {
        const shareOut = path.join(outDir, 'share.mp4');
        if (fs.statSync(final).size <= 45 * 1024 * 1024) {
          fs.copyFileSync(final, shareOut);
        } else {
          const sc = v5tl.width >= v5tl.height ? 'scale=1280:-2' : 'scale=-2:1280';
          await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-i', final, '-vf', sc, '-c:v', 'libx264', '-crf', '27', '-preset', 'medium', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', shareOut], cWorkDir, log);
        }
        files.push('share.mp4');
      }
      extraMeta = {
        actual_renderer: res.actual_renderer,
        gpu_device: res.gpu_device,
        acceleration_backend: res.acceleration_backend,
        audio_tracks: v5tl.audio_tracks.length,
        expected_duration: compiled.expectedDurationSec,
        output_qc: postQc.metrics,
      };
    } else {
    if(p.spec.scenes.some(x=>x.block==='scene3d')){
      Object.assign(r,{status:'rendering',renderer:'colab_scene3d'}); save(p);
    }
    const c = await compile(p, mode);
    const hf = path.join(ROOT, 'node_modules/.bin/hyperframes');
    const lint = await run(hf, ['lint'], c.dir, log).catch((e) => { throw new Error('lint failed: ' + e.message); });
    r.lint = (lint.match(/(\d+) error\(s\), (\d+) warning\(s\)/) || []).slice(1).map(Number);
    p = load(id); Object.assign(p.renders[mode], { status: 'rendering', warnings: c.warnings, total: c.total, scenes: c.scenes, lint: r.lint }); save(p);
    const raw = path.join(c.dir, 'raw.mp4');
    await run(hf, ['render', '--fps', '25', '--workers', '4', '-q', mode === 'preview' ? 'draft' : 'delivery', '-o', raw, '--quiet'], c.dir, log);
    files = [`${mode}.mp4`];
    const LN = 'loudnorm=I=-16:TP=-1.5:LRA=11', AF = 'aformat=sample_rates=48000:channel_layouts=stereo', enc = ['-ar', '48000', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', final];
    if (c.music) {   // music: level-matched, looped to length, faded out, ducked under the voice
      const T = c.total, fo = Math.min(2.5, T / 4).toFixed(2), voice = hasAudio(raw);
      const m = `[1:a]${AF},loudnorm=I=-16:TP=-2,volume=${c.music.volume},atrim=0:${T.toFixed(3)},afade=t=in:d=0.6,afade=t=out:st=${(T - fo).toFixed(3)}:d=${fo}[m]`;
      const fc = !voice ? `${m};[m]${LN}[a]`
        : c.music.duck ? `${m};[0:a]${AF},asplit=2[v][k];[m][k]sidechaincompress=threshold=0.04:ratio=3:attack=40:release=1200:makeup=1[md];[v][md]amix=inputs=2:duration=first:normalize=0,${LN}[a]`
        : `${m};[0:a]${AF}[v];[v][m]amix=inputs=2:duration=first:normalize=0,${LN}[a]`;
      await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-i', raw, '-stream_loop', '-1', '-i', c.music.file, '-filter_complex', fc, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-t', T.toFixed(3), ...enc], c.dir, log);
    } else if (hasAudio(raw)) await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-i', raw, '-c:v', 'copy', '-af', LN, ...enc], c.dir, log);
    else fs.copyFileSync(raw, final);
    // storyboard: one frame from the middle of each scene, tiled
    const sb = path.join(c.dir, 'sb'); fs.mkdirSync(sb, { recursive: true });
    for (const [k, s] of c.scenes.entries())
      await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-ss', String(s.start + Math.min(s.dur * 0.6, s.dur - 0.4)), '-i', final, '-frames:v', '1', '-vf', 'scale=480:-2', path.join(sb, `f${String(k).padStart(2, '0')}.jpg`)], c.dir, log);
    const cols = Math.min(4, c.scenes.length), rows = Math.ceil(c.scenes.length / cols);
    await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-framerate', '1', '-i', path.join(sb, 'f%02d.jpg'), '-vf', `tile=${cols}x${rows}:padding=6:color=black`, '-frames:v', '1', path.join(outDir, `${mode}-storyboard.jpg`)], c.dir, log);
    files.push(`${mode}-storyboard.jpg`);
    if (mode === 'final') {   // small copy for Telegram / chat (bots: max 50 MB)
      const [w, h] = c.size, sc = w >= h ? 'scale=1280:-2' : 'scale=-2:1280';
      await run(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-i', final, '-vf', sc, '-c:v', 'libx264', '-crf', '27', '-preset', 'medium', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', path.join(outDir, 'share.mp4')], c.dir, log);
      files.push('share.mp4');
    }
    }
    p = load(id); Object.assign(p.renders[mode], extraMeta, { status: 'done', finishedAt: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 100) / 10,
      duration: mediaDuration(final), files }); p.status = `${mode}_ready`; save(p);
  } catch (e) {
    p = load(id); Object.assign(p.renders[mode], { status: 'failed', error: String(e.message).slice(0, 2000), finishedAt: new Date().toISOString() }); p.status = `${mode}_failed`; save(p);
  }
  const cb = load(id).renders[mode].callbackUrl;
  if (cb && /^https?:\/\//.test(cb)) {
    const q = load(id);
    fetch(cb, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ id, mode, status: q.renders[mode].status, error: q.renders[mode].error, files: q.renders[mode].files || [] }) }).catch(() => {});
  }
  busy = false; setImmediate(work);
}
