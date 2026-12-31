// Asset library: files agents upload or import once, then use by name in a spec (background.src, audio.src, music.src).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, mediaDuration } from './compile.js';

export const LIB = path.join(ROOT, 'library');
fs.mkdirSync(LIB, { recursive: true });
const FF = '/data/video-studio/bin';
export const MAX_BYTES = 300e6;
const KINDS = { image: ['png', 'jpg', 'jpeg', 'webp', 'gif'], video: ['mp4', 'mov', 'webm', 'mkv'], audio: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac'], json: ['json'] };
const kindOf = (ext) => Object.keys(KINDS).find((k) => KINDS[k].includes(ext));

export function safeName(name) {
  const base = path.basename(String(name || '')).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(-80);
  const ext = (base.split('.').pop() || '').toLowerCase();
  if (!base.includes('.') || !kindOf(ext)) throw new Error(`name must end in one of: ${Object.values(KINDS).flat().join(', ')}`);
  return base;
}

function streams(file) {
  try { return execFileSync(`${FF}/ffprobe`, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).toString().split('\n').filter(Boolean); }
  catch { return []; }
}

// Move a finished temp file into the library after checking it really is the media type its name says.
export function adopt(tmp, nameIn) {
  const name = safeName(nameIn), kind = kindOf(name.split('.').pop().toLowerCase());
  if (kind === 'json') {
    const sz = fs.statSync(tmp).size;
    if (sz > 5 * 1024 * 1024) { fs.rmSync(tmp, { force: true }); throw new Error(`${name} exceeds 5 MB JSON limit`); }
    try { JSON.parse(fs.readFileSync(tmp, 'utf8')); } catch (e) { fs.rmSync(tmp, { force: true }); throw new Error(`${name} is not valid JSON: ${e.message}`); }
    const dest = path.join(LIB, name); fs.renameSync(tmp, dest);
    return info(name);
  }
  const s = streams(tmp);
  const ok = kind === 'audio' ? s.includes('audio') : s.includes('video');   // images show up as a video stream
  if (!ok) { fs.rmSync(tmp, { force: true }); throw new Error(`${name} is not a readable ${kind} file`); }
  const dest = path.join(LIB, name); fs.renameSync(tmp, dest);
  return info(name);
}

export function info(name) {
  const f = path.join(LIB, name); if (!fs.existsSync(f)) return null;
  const kind = kindOf(name.split('.').pop().toLowerCase());
  return { name, kind, bytes: fs.statSync(f).size, duration: (kind === 'image' || kind === 'json') ? undefined : Math.round(mediaDuration(f) * 100) / 100, use_as: kind === 'json' ? `"timeline_asset": "${name}"` : `"src": "${name}"` };
}

export function list() {
  return fs.readdirSync(LIB).filter((n) => !n.startsWith('.')).map(info).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}

// keep the real extension: ffprobe needs it to recognise still images
const tmpFile = (name) => path.join(LIB, `.up-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.${safeName(name).split('.').pop()}`);

export function fromBase64(name, b64) {
  const buf = Buffer.from(String(b64).replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length) throw new Error('empty file');
  if (buf.length > 30e6) throw new Error('base64 upload limit is 30 MB; use import_asset with a URL or the REST upload for bigger files');
  const t = tmpFile(name); fs.writeFileSync(t, buf); return adopt(t, name);
}

export async function fromUrl(url, name) {
  if (!/^https?:\/\//i.test(url)) throw new Error('url must be http(s)');
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`download failed ${r.status}`);
  const len = +(r.headers.get('content-length') || 0); if (len > MAX_BYTES) throw new Error('file larger than 300 MB');
  const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > MAX_BYTES) throw new Error('file larger than 300 MB');
  const guess = name || path.basename(new URL(url).pathname) || 'asset';
  const t = tmpFile(guess); fs.writeFileSync(t, buf); return adopt(t, guess);
}

// Raw HTTP body straight to disk (REST upload), with the size limit enforced while streaming.
export function fromRequest(req, name) {
  safeName(name);
  return new Promise((ok, bad) => {
    const t = tmpFile(name), w = fs.createWriteStream(t); let n = 0;
    req.on('data', (d) => { n += d.length; if (n > MAX_BYTES) { req.destroy(); w.destroy(); fs.rmSync(t, { force: true }); bad(new Error('file larger than 300 MB')); } });
    req.pipe(w);
    w.on('finish', () => { try { if (!n) throw new Error('empty body'); ok(adopt(t, name)); } catch (e) { bad(e); } });
    w.on('error', (e) => { fs.rmSync(t, { force: true }); bad(e); });
  });
}

export function remove(name) { const f = path.join(LIB, safeName(name)); if (!fs.existsSync(f)) return false; fs.rmSync(f); return true; }
