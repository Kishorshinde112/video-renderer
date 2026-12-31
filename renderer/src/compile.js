// Spec -> HyperFrames composition (index.html + assets). No scene is hard-coded: blocks + style + format decide everything.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { STYLES } from './styles.js';
import { FORMATS, DEFAULT_VOICE, DEFAULT_WPM } from './spec.js';

export const ROOT = '/data/spikes/studio';
const FF = '/data/video-studio/bin';
const PY = '/data/video-studio/.venv/bin/python';
const FONTS = '/data/video-studio/node_modules/@fontsource';
const LEAD = 0.35;   // narration starts this long after the cut
const TAIL = 0.9;    // breathing room after narration
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

export function mediaDuration(file) {
  try { return parseFloat(execFileSync(`${FF}/ffprobe`, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString()); }
  catch { return 0; }
}

async function fetchAsset(src, dir) {
  if (!src) return null;
  fs.mkdirSync(dir, { recursive: true });
  if (!/^https?:\/\//i.test(src)) {               // library file, name only (no paths)
    const name = path.basename(src), file = path.join(ROOT, 'library', name);
    if (!fs.existsSync(file)) throw new Error(`library file not found: ${name}`);
    return file;
  }
  const key = hash(src), hit = fs.readdirSync(dir).find((f) => f.startsWith(key));
  if (hit) return path.join(dir, hit);
  const r = await fetch(src, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`download failed ${r.status}: ${src}`);
  const type = r.headers.get('content-type') || '';
  if (!/^(image|video|audio)\//.test(type)) throw new Error(`not an image/video/audio file (${type}): ${src}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 300e6) throw new Error('asset larger than 300 MB');
  const ext = (type.split('/')[1] || 'bin').split(';')[0].replace('jpeg', 'jpg').replace('quicktime', 'mov').replace('mpeg', 'mp3');
  const file = path.join(dir, `${key}.${ext}`);
  fs.writeFileSync(file, buf);
  return file;
}

const NATURAL_WPM = 150;   // Edge neural voices speak roughly this fast at rate +0%
const rateFor = (wpm) => { const p = Math.max(-50, Math.min(100, Math.round((wpm / NATURAL_WPM - 1) * 100))); return (p >= 0 ? '+' : '') + p + '%'; };
// No voice: time the narration as if read at `wpm`, words evenly spaced (drives scene length and captions)
function silentNarration(textIn, wpm) {
  const ws = textIn.split(/\s+/).filter(Boolean), dur = Math.max(0.8, ws.length / wpm * 60);
  return { mp3: null, dur, words: ws.map((w, k) => ({ t: dur * k / ws.length, d: dur / ws.length, w })) };
}

export function narrate(textIn, voice, rate = '+0%') {
  const dir = path.join(ROOT, 'cache', 'voice'); fs.mkdirSync(dir, { recursive: true });
  const key = hash(voice + '|' + rate + '|' + textIn), mp3 = path.join(dir, key + '.mp3'), js = path.join(dir, key + '.json');
  for (let k = 0; !(fs.existsSync(mp3) && fs.existsSync(js)); k++) {   // Edge TTS is an unofficial endpoint: retry transient failures
    try { execFileSync(PY, [path.join(ROOT, 'tts.py'), voice, mp3, js, rate], { input: textIn, timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { if (k >= 2) throw new Error(`voice-over failed after 3 tries (${voice}): ${String(e.stderr || e.message).split('\n').filter(Boolean).slice(-1)[0]}`);
      execFileSync('sleep', [String(2 + 3 * k)]); }
  }
  return { mp3, words: JSON.parse(fs.readFileSync(js, 'utf8')), dur: mediaDuration(mp3) };
}

const ASRPY = path.join(ROOT, '.venv-asr/bin/python');
// Word timings of a recorded file (cached by content). Empty list if speech-to-text is unavailable.
function asrWords(file, lang, warnings) {
  const dir = path.join(ROOT, 'cache', 'asr'); fs.mkdirSync(dir, { recursive: true });
  const st = fs.statSync(file), js = path.join(dir, hash(lang + '|' + st.size + '|' + fs.readFileSync(file).subarray(0, 65536).toString('base64')) + '.json');
  if (!fs.existsSync(js)) {
    if (!fs.existsSync(ASRPY)) { warnings.push('speech-to-text not installed: captions timed evenly'); return []; }
    try { execFileSync(ASRPY, [path.join(ROOT, 'asr.py'), file, js, lang], { timeout: 900000, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { warnings.push('speech-to-text failed, captions timed evenly: ' + String(e.stderr || e.message).split('\n').filter(Boolean).slice(-1)[0]); return []; }
  }
  return JSON.parse(fs.readFileSync(js, 'utf8'));
}
// Caption words + times for a recorded clip: narration text if given (timed by the real speech), else what was said.
function captionWords(narration, spoken, dur) {
  const ws = (narration || '').split(/\s+/).filter(Boolean);
  if (!ws.length) return spoken.map((w) => ({ w: w.w, t: w.t }));
  if (spoken.length === ws.length) return ws.map((w, k) => ({ w, t: spoken[k].t }));
  const a = spoken.length ? spoken[0].t : 0, b = spoken.length ? spoken.at(-1).t + spoken.at(-1).d : dur;
  return ws.map((w, k) => ({ w, t: a + (b - a) * k / ws.length }));
}
function cutAudio(file, from, to, outFile) {
  execFileSync(`${FF}/ffmpeg`, ['-v', 'error', '-y', '-ss', from.toFixed(3), '-to', to.toFixed(3), '-i', file, '-ar', '48000', '-ac', '2', '-c:a', 'libmp3lame', '-q:a', '2', outFile]);
  return outFile;
}

// ---- procedural 3D: cue words -> seconds, scene -> engine3d clip + per-frame anchor tracks (cached by content)
const norm = (w) => String(w).toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
function cueTime(cue, vo, dur, warnings, where) {
  if (cue == null) return null;
  if (typeof cue === 'number') return Math.max(0, Math.min(dur, cue));
  const [w, nth] = String(cue).split('#'), want = norm(w), n = Math.max(1, parseInt(nth || '1', 10) || 1);
  const hit = (vo?.caps || []).filter((c) => norm(c.w).startsWith(want) || (want.length > 3 && norm(c.w).includes(want)))[n - 1];
  if (hit) return Math.min(dur, LEAD + hit.t);
  warnings.push(`${where}: cue word "${cue}" is not in the narration; used the scene start`);
  return 0;
}
export async function render3d(sc, i, dur, vo, W, H, mode, warnings) {
  const T = (c) => cueTime(c, vo, dur, warnings, `scene ${i}`);
  const span = (o, deflen) => o === null ? null : o ? { start: T(o.at), end: o.until != null ? T(o.until) : Math.min(dur, T(o.at) + deflen) } : 'default';
  const hl = {};
  for (const h of sc.highlight || []) (hl[h.object] ||= []).push([T(h.at), h.until != null ? T(h.until) : Math.min(dur, T(h.at) + 2.5)]);
  const objects = (sc.objects || []).map((o) => ({ ...o, keys: (o.keys || []).map(({ at, ...k }) => ({ ...k, t: T(at) })), highlight: hl[o.id] || [] }));
  for (const id of Object.keys(hl)) if (!objects.find((o) => o.id === id)) objects.push({ id, highlight: hl[id] });
  const anchors = {};
  (sc.labels || []).forEach((l, k) => { if (Array.isArray(l.anchor)) anchors[`L${k}`] = { point: l.anchor }; });
  const flow = sc.flow === null ? null : sc.flow ? { start: T(sc.flow.at), end: sc.flow.until != null ? T(sc.flow.until) : dur } : 'default';
  const scene = {
    width: W, height: H, fps: 25, duration: dur, seed: 11, style: sc.look || 'technical',
    quality: mode === 'preview' ? { msaa: 2, shadow: 1024, crf: 20, preset: 'veryfast', trail: 5 } : { msaa: 4, shadow: 2048, crf: 14, preset: 'medium', trail: 7 },
    environment: { background: sc.background || 'dark' },
    ...(sc.sky ? { sky: sc.sky } : {}),
    ...(sc.sky_keys ? { sky_keys: sc.sky_keys.map((k) => ({ t: T(k.at), preset: k.preset })) } : {}),
    ...(sc.kit ? { kit: { name: sc.kit, options: sc.kit_options || {} } } : {}),
    objects, hide: sc.hide || [], anchors,
    actors: (sc.actors || []).map((a) => ({
      ...a,
      keys: (a.keys || []).map(({ at, ...k }) => ({ ...k, t: T(at) })),
      actions: (a.actions || []).map(({ at, ...k }) => ({ ...k, t: T(at) })),
    })),
    flows: (sc.flows || []).map(({ at, until, ...f }) => ({ ...f, start: at != null ? T(at) : 0, end: until != null ? T(until) : dur })),
    ...(sc.camera ? { camera: sc.camera.map((k) => ({ t: T(k.at), pos: k.pos, target: k.target, fov: k.fov })) } : {}),
    cut: span(sc.cut, 1.6), flow,
  };
  return scene;
}

export async function compile(project, mode) {
  const spec = project.spec, st = STYLES[spec.style], [W0, H0] = FORMATS[spec.format];
  const s = mode === 'preview' ? 0.5 : 1, W = Math.round(W0 * s / 2) * 2, H = Math.round(H0 * s / 2) * 2;
  const U = Math.min(W0, H0) / 1080 * s, px = (n) => `${(n * U).toFixed(1)}px`;
  const portrait = spec.format === 'portrait', padX = portrait ? 80 : 110, latin = spec.language === 'en';
  const out = path.join(project.dir, 'build', mode), assets = path.join(out, 'assets');
  fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(assets, { recursive: true });
  const cacheDir = path.join(project.dir, 'downloads');
  const voice = spec.voice === null ? null : (spec.voice || DEFAULT_VOICE[spec.language]);
  const copy = (file, name) => { fs.copyFileSync(file, path.join(assets, name)); return `assets/${name}`; };

  // ---- timing + assets per scene
  const scenes = []; let t = 0; const warnings = [];
  const own = {};   // scene index -> { file, spoken words }
  if (spec.voiceover) {   // one recording for the whole video: split it at word boundaries by narration share
    const file = await fetchAsset(spec.voiceover.src, cacheDir), total = mediaDuration(file), spoken = asrWords(file, spec.language, warnings);
    const counts = spec.scenes.map((x) => (x.narration || '').split(/\s+/).filter(Boolean).length);
    const N = counts.reduce((a, b) => a + b, 0);
    if (!N) throw new Error('voiceover needs narration text on the scenes, to know where each scene starts');
    let acc = 0, prev = 0; const segDir = path.join(project.dir, 'vo-split'); fs.mkdirSync(segDir, { recursive: true });
    for (const [i, n] of counts.entries()) {
      acc += n; let cut = total;
      if (i < counts.length - 1) {
        if (spoken.length) { const k = Math.min(spoken.length - 1, Math.max(1, Math.round(acc / N * spoken.length)));
          cut = (spoken[k - 1].t + spoken[k - 1].d + spoken[k].t) / 2; }
        else cut = total * acc / N;
      }
      if (cut - prev < 0.3) { own[i] = null; continue; }
      const seg = cutAudio(file, prev, cut, path.join(segDir, `${mode}-${i}.mp3`));
      own[i] = { file: seg, spoken: spoken.filter((w) => w.t >= prev && w.t < cut).map((w) => ({ ...w, t: w.t - prev })) };
      prev = cut;
    }
  }
  for (const [i, sc] of spec.scenes.entries()) {
    let vo = null;
    if (sc.audio) { const file = await fetchAsset(sc.audio.src, cacheDir); own[i] = { file, spoken: asrWords(file, spec.language, warnings) }; }
    const wpm = sc.wpm || spec.wpm || DEFAULT_WPM[sc.motion || spec.motion || 'lively'];
    if (own[i]) { const dur = mediaDuration(own[i].file); vo = { mp3: own[i].file, dur, caps: captionWords(sc.narration, own[i].spoken, dur) }; }
    else if (own[i] === null) vo = null;
    else if (sc.narration) vo = voice ? narrate(sc.narration, voice, rateFor(wpm)) : silentNarration(sc.narration, wpm);
    if (vo && !vo.caps) { const ws = sc.narration.split(/\s+/).filter(Boolean);
      vo.caps = vo.words.length === ws.length ? ws.map((w, k) => ({ w, t: vo.words[k].t })) : ws.map((w, k) => ({ w, t: vo.dur * k / ws.length }));
      if (vo.words.length !== ws.length) warnings.push(`scene ${i}: caption timing approximated (word count mismatch)`); }
    const need = vo ? LEAD + vo.dur + TAIL : 3;
    let dur = sc.duration ?? need;
    if (dur < need) { warnings.push(`scene ${i}: duration ${dur}s extended to ${need.toFixed(2)}s to fit narration`); dur = need; }
    dur = Math.round(Math.max(dur, 1.5) * 25) / 25;
    let bg = null; const b = sc.background;
    if (b && b.type !== 'color' && b.src) {
      const f = await fetchAsset(b.src, cacheDir);
      bg = { type: b.type, src: copy(f, `bg${i}${path.extname(f)}`) };
    } else if (b?.color) bg = { type: 'color', color: b.color };
    let r3 = null;
    if (sc.block === 'scene3d') {
      r3 = await render3d(sc, i, dur, vo, W, H, mode, warnings);

    }
    scenes.push({ i, sc, r3, start: Math.round(t * 1000) / 1000, dur, vo: vo && { src: vo.mp3 ? copy(vo.mp3, `vo${i}${path.extname(vo.mp3)}`) : null, dur: vo.dur, caps: vo.caps }, bg });
    t += dur;
  }
  const dynamic = scenes.filter(x=>x.r3);
  if(dynamic.length){
    const batch = fs.mkdtempSync(path.join(project.dir,'scene-batch-'));
    try {
      const textureDir=path.join(batch,'textures');
      fs.mkdirSync(textureDir);
      let index=0;
      for(const x of dynamic)for(const o of x.r3.objects){
        if(!o.texture)continue;
        if(path.basename(o.texture)!==o.texture || !/\.(png|webp|jpe?g)$/i.test(o.texture))throw Error('Texture must be a library image filename');
        const img=path.join(ROOT,'library',o.texture);
        if(!fs.lstatSync(img).isFile())throw Error('Invalid texture');
        o.texture='textures/'+(index++)+path.extname(img);
        fs.copyFileSync(img,path.join(batch,o.texture));
      }
      const {renderBatch}=await import('./colab-scene.js');
      const clips=await renderBatch(dynamic.map(x=>x.r3),batch);
      dynamic.forEach((x,k)=>{
        x.r3=clips[k];
        x.bg={type:'video',src:copy(x.r3.mp4,`s3d${x.i}.mp4`)};
      });
      warnings.push('3D rendered on Colab T4 and checksum verified.');
    } finally {fs.rmSync(batch,{recursive:true,force:true});}
  }
  const TOTAL = Math.round(t * 1000) / 1000;
  for (const [file, name] of [['inter/files/inter-latin-400-normal.woff2', 'i400'], ['inter/files/inter-latin-600-normal.woff2', 'i600'],
    ['inter/files/inter-latin-700-normal.woff2', 'i700'], ['noto-sans-devanagari/files/noto-sans-devanagari-devanagari-400-normal.woff2', 'd400'],
    ['noto-sans-devanagari/files/noto-sans-devanagari-devanagari-700-normal.woff2', 'd700']]) fs.copyFileSync(path.join(FONTS, file), path.join(assets, name + '.woff2'));
  fs.copyFileSync(path.join(ROOT, 'node_modules/gsap/dist/gsap.min.js'), path.join(assets, 'gsap.min.js'));

  // ---- layout constants
  const capZone = spec.captions && scenes.some((x) => x.vo?.caps?.length) ? (portrait ? 330 : 210) : 0;
  const bottom = 90 + capZone;
  const ls = (n) => latin ? `letter-spacing:${px(n)};` : '';
  const words = (txt, cls) => esc(txt).split(/\s+/).map((w) => `<span class="w ${cls}"><span>${w}</span></span>`).join(' ');
  const heroSize = (txt, base) => Math.max(base * 0.5, Math.round(base * Math.min(1, Math.pow(22 / Math.max(8, txt.length), 0.6))));

  // ---- blocks: html + GSAP (tl, t0 = scene start, d = duration, S = scene selector)
  const B = {
    scene3d: (sc) => ({
      html: (sc.heading ? `<div class="s3h"><div class="s3t">${esc(sc.heading)}</div>${sc.kicker ? `<div class="s3k">${esc(sc.kicker)}</div>` : ''}</div>` : '') +
        `<div class="s3p"><div class="s3pf"></div></div>`,
      js: `tl.from(S+' .s3h',{opacity:0,y:${-U * 12},duration:.6,ease:E},t0+.3);`,
    }),
    title: (sc) => ({
      html: `<div class="center left">${sc.kicker ? `<div class="kicker">${esc(sc.kicker)}</div>` : ''}
        <div class="hero" style="font-size:${px(heroSize(sc.heading, portrait ? 120 : 132))}">${words(sc.heading, 'hw')}</div>
        ${sc.subheading ? `<div class="sub">${esc(sc.subheading)}</div>` : ''}<div class="rule"></div></div>`,
      js: `tl.from(S+' .kicker',{opacity:0,y:${U * 20},duration:.6,ease:E},t0+.2);
        tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.8,ease:E,stagger:.08},t0+.3);
        tl.from(S+' .sub',{opacity:0,y:${U * 16},duration:.7,ease:E},t0+.8);
        tl.fromTo(S+' .rule',{scaleX:0},{scaleX:1,duration:.9,ease:E},t0+.5);`,
    }),
    media: (sc) => ({
      html: sc.heading ? `<div class="lower"><div class="lbar"></div><div><div class="lh">${words(sc.heading, 'hw')}</div>
        ${sc.subheading ? `<div class="sub">${esc(sc.subheading)}</div>` : ''}</div></div>` : '',
      js: `tl.fromTo(S+' .lbar',{scaleY:0},{scaleY:1,duration:.6,ease:E},t0+.4);
        tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.7,ease:E,stagger:.07},t0+.5);
        tl.from(S+' .sub',{opacity:0,y:${U * 12},duration:.6,ease:E},t0+.9);`,
    }),
    bullets: (sc, x) => ({
      html: `<div class="top"><div class="h2">${words(sc.heading, 'hw')}</div></div>
        <div class="list">${sc.items.map((it) => `<div class="item"><i></i><span>${esc(it)}</span></div>`).join('')}</div>`,
      js: `tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.7,ease:E,stagger:.07},t0+.25);
        ${sc.items.map((_, k) => `tl.from(S+' .item:nth-child(${k + 1})',{opacity:0,x:${-U * 40},duration:.6,ease:E},t0+${(0.8 + k * Math.min(1.2, (x.dur - 2) / sc.items.length)).toFixed(2)});`).join('')}`,
    }),
    stat: (sc) => ({
      html: `<div class="center"><div class="num">${esc(sc.prefix || '')}<b>0</b>${esc(sc.suffix || '')}</div><div class="rule c"></div><div class="lab">${esc(sc.label)}</div></div>`,
      js: `{const n={v:0},el=document.querySelector(S+' .num b');tl.to(n,{v:${sc.value},duration:1.6,ease:'power2.out',onUpdate:()=>el.textContent=n.v.toLocaleString('en-IN',{minimumFractionDigits:${sc.decimals || 0},maximumFractionDigits:${sc.decimals || 0}})},t0+.3);}
        tl.from(S+' .num',{opacity:0,scale:.92,duration:.7,ease:E},t0+.2);tl.fromTo(S+' .rule',{scaleX:0},{scaleX:1,duration:.8,ease:E},t0+.6);
        tl.from(S+' .lab',{opacity:0,y:${U * 16},duration:.6,ease:E},t0+.9);`,
    }),
    chart: (sc) => {
      const max = Math.max(...sc.data.map((d) => d.value)) || 1;
      return {
        html: `<div class="top"><div class="h2">${words(sc.heading, 'hw')}</div></div><div class="chart">${sc.data.map((d, k) =>
          `<div class="col"><div class="val" data-v="${d.value}">0${esc(sc.unit || '')}</div><div class="bar${k === sc.highlight ? ' hi' : ''}" style="height:${(d.value / max * 100).toFixed(1)}%"></div><div class="cl">${esc(d.label)}</div></div>`).join('')}</div>`,
        js: `tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.7,ease:E,stagger:.07},t0+.25);
          document.querySelectorAll(S+' .col').forEach((c,k)=>{const b=c.querySelector('.bar'),v=c.querySelector('.val'),n={v:0},to=+v.dataset.v,dec=to%1?1:0;
          tl.fromTo(b,{scaleY:0},{scaleY:1,duration:1.1,ease:'power3.out'},t0+.7+k*.12);
          tl.to(n,{v:to,duration:1.1,ease:'power3.out',onUpdate:()=>v.textContent=n.v.toFixed(dec)+${JSON.stringify(sc.unit || '')}},t0+.7+k*.12);
          tl.from(v,{opacity:0,duration:.4},t0+.8+k*.12);});`,
      };
    },
    callout: (sc) => {
      const x = sc.x * W, y = sc.y * H, right = sc.x < 0.6, ex = x + (right ? 1 : -1) * 220 * U, ey = Math.max(160 * U, y - 150 * U);
      return {
        html: `${sc.heading ? `<div class="top"><div class="h2">${words(sc.heading, 'hw')}</div></div>` : ''}
          <svg class="full" width="${W}" height="${H}"><circle class="ring" cx="${x}" cy="${y}" r="${22 * U}" fill="${st.panel}" fill-opacity=".35" stroke="${st.accent}" stroke-width="${3 * U}"/>
          <circle class="dot" cx="${x}" cy="${y}" r="${5 * U}" fill="${st.text}"/><path class="lead" d="M${x} ${y - 22 * U} L${ex} ${ey}" stroke="${st.accent}" stroke-width="${2.5 * U}" fill="none" pathLength="1" stroke-dasharray="1" stroke-dashoffset="1"/></svg>
          <div class="cbox" style="${right ? `left:${ex}px` : `right:${W - ex}px`};top:${ey - 36 * U}px"><div class="ca">${esc(sc.label)}</div>${sc.sublabel ? `<div class="cb">${esc(sc.sublabel)}</div>` : ''}</div>`,
        js: `tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.7,ease:E,stagger:.07},t0+.25);
          tl.from(S+' .ring',{scale:0,transformOrigin:'50% 50%',duration:.7,ease:'back.out(2)'},t0+.6);tl.from(S+' .dot',{opacity:0,duration:.3},t0+.7);
          tl.to(S+' .lead',{strokeDashoffset:0,duration:.5,ease:E},t0+.9);tl.fromTo(S+' .cbox',{clipPath:'inset(0 100% 0 0)'},{clipPath:'inset(0 0% 0 0)',duration:.6,ease:E},t0+1.2);`,
      };
    },
    end: (sc) => ({
      html: `<div class="center"><div class="hero c" style="font-size:${px(heroSize(sc.heading, portrait ? 104 : 112))}">${words(sc.heading, 'hw')}</div>
        ${sc.subheading ? `<div class="sub c">${esc(sc.subheading)}</div>` : ''}${sc.cta ? `<div class="cta">${esc(sc.cta)}</div>` : ''}</div>`,
      js: `tl.fromTo(S+' .hw>span',{yPercent:110},{yPercent:0,duration:.8,ease:E,stagger:.08},t0+.3);
        tl.from(S+' .sub',{opacity:0,y:${U * 14},duration:.7,ease:E},t0+.8);tl.from(S+' .cta',{opacity:0,scale:.9,duration:.6,ease:'back.out(2)'},t0+1.1);`,
    }),
  };

  // ---- motion presets: scale every duration, stagger, delay, distance and overshoot in block animations
  const MOTIONS = {
    calm: { MD: 1.45, MS: 1.5, MT: 1.3, MX: 0.5, ME: 'sine.out', MB: 'sine.out', kb: [1.03, 1.07], punch: 0 },
    lively: { MD: 1, MS: 1, MT: 1, MX: 1, ME: st.ease, MB: 'back.out(2)', kb: [1.04, 1.12], punch: 0 },
    energetic: { MD: 0.7, MS: 0.6, MT: 0.7, MX: 1.8, ME: 'back.out(1.6)', MB: 'back.out(3.2)', kb: [1.0, 1.2], punch: 1.07 },
  };
  const motionJs = (code) => code
    .replace(/duration:(\d*\.?\d+)/g, 'duration:($1*MD)')
    .replace(/stagger:(\d*\.?\d+)/g, 'stagger:($1*MS)')
    .replace(/t0\+(\d*\.?\d+)/g, 't0+($1*MT)')
    .replace(/([{,])([xy]):(-?\d*\.?\d+)/g, '$1$2:($3*MX)')
    .replace(/scale:(0?\.\d+)/g, 'scale:(1-(1-$1)*MX)')
    .replace(/ease:E\b/g, 'ease:ME')
    .replace(/ease:'back\.out\(\d+(?:\.\d+)?\)'/g, 'ease:MB');

  // ---- assemble
  const els = [], js = [];
  for (const x of scenes) {
    const { i, sc, start, dur, vo, bg } = x, S = `#s${i}`;
    if (bg?.type === 'image') { els.push(`<img id="bg${i}" class="clip bgm" data-start="${start}" data-duration="${dur}" data-track-index="0" src="${bg.src}">`);
      const kb = MOTIONS[sc.motion || spec.motion || 'lively'].kb;
      if (sc.block !== 'callout' && sc.block !== 'scene3d') js.push(`tl.fromTo('#bg${i}',{scale:${kb[0]}},{scale:${kb[1]},duration:${dur},ease:'none'},${start});`); }  // callout marks a fixed point: no push-in
    else if (bg?.type === 'video') els.push(`<video id="bg${i}" class="clip bgm" data-start="${start}" data-duration="${dur}" data-track-index="0" src="${bg.src}" muted playsinline></video>`);
    else els.push(`<div id="bg${i}" class="clip bgc" data-start="${start}" data-duration="${dur}" data-track-index="0" style="background:${esc(bg?.color || st.bg)}"></div>`);
    if (vo?.src) els.push(`<audio id="vo${i}" data-start="${(start + LEAD).toFixed(3)}" data-duration="${vo.dur.toFixed(3)}" data-track-index="1" data-volume="1" src="${vo.src}"></audio>`);
    const blk = B[sc.block](sc, x);
    const onMedia = bg && bg.type !== 'color';
    let labelsHtml = '';
    if (sc.block === 'scene3d') {
      const Tc = (c) => cueTime(c, vo, dur, warnings, `scene ${i} chapter`);
      const ch = (sc.chapters || []).map((c) => ({ ...c, t: Math.max(0, Tc(c.at)) })).sort((a, b) => a.t - b.t);
      js.push(`tl.fromTo('${S} .s3pf',{scaleX:0},{scaleX:1,duration:${dur.toFixed(3)},ease:'none'},${start});`);
      ch.forEach((c, k) => {
        const id = `ch_${i}_${k}`, a = start + c.t, b = k + 1 < ch.length ? start + ch[k + 1].t : start + dur - 0.3;
        labelsHtml += `<div id="${id}" class="chap"><div class="cn">${String(k + 1).padStart(2, '0')} / ${String(ch.length).padStart(2, '0')}</div><div class="ct">${esc(c.title)}</div></div>` +
          `<i class="tick" style="left:${(padX * 0.6 * U + c.t / dur * (W - 2 * padX * 0.6 * U) - 5 * U).toFixed(1)}px"></i>`;
        js.push(`tl.fromTo('#${id}',{opacity:0,y:${(U * 14).toFixed(1)}},{opacity:1,y:0,duration:.5,ease:'power3.out'},${a.toFixed(3)});` +
          `tl.fromTo('#${id} .ct',{clipPath:'inset(0 100% 0 0)'},{clipPath:'inset(0 0% 0 0)',duration:.6,ease:'power3.out'},${(a + 0.1).toFixed(3)});` +
          `tl.to('#${id}',{opacity:0,duration:.3},${Math.max(a + 0.6, b - 0.3).toFixed(3)});`);
      });
    }
    if (sc.block === 'scene3d' && x.r3 && sc.labels?.length) {
      const tr = x.r3.track.anchors, fps = x.r3.track.fps || 25, T = (c) => cueTime(c, vo, dur, warnings, `scene ${i} label`);
      const yMax = H - (bottom + 40) * U, yMin = 150 * U;
      sc.labels.forEach((l, k) => {
        const name = Array.isArray(l.anchor) ? `L${k}` : l.anchor, a = tr[name];
        if (!a) { warnings.push(`scene ${i}: unknown anchor "${name}"`); return; }
        const from = Math.max(0.2, T(l.at)), to = l.until != null ? T(l.until) : dur - 0.35;
        if (to - from < 0.6) return;
        const f0 = Math.round(from * fps), f1 = Math.min(a.length - 1, Math.round(to * fps));
        const X = [], Y = [], V = []; let lx = null, ly = null;
        for (let f = f0; f <= f1; f++) { const [px_, py_, v] = a[f] || [null, null, 0]; if (px_ != null) { lx = px_; ly = py_; } X.push(Math.round(lx ?? W / 2)); Y.push(Math.round(ly ?? H / 2)); V.push(v && px_ != null ? 1 : 0); }
        const fv = V.indexOf(1) >= 0 ? V.indexOf(1) : 0, left = X[fv] > W * 0.6;
        const DX = (left ? -1 : 1) * 150 * U, DY = (Y[fv] - 120 * U < yMin ? 1 : -1) * 105 * U;
        const id = `l3_${i}_${k}`;
        labelsHtml += `<div id="${id}" class="l3"><div class="l3v"><svg class="full" width="${W}" height="${H}"><line class="ll" stroke="${st.accent}" stroke-width="${2.5 * U}"/>
          <circle class="lr" r="${13 * U}" fill="${st.panel}" fill-opacity=".35" stroke="${st.accent}" stroke-width="${2.5 * U}"/><circle class="ld" r="${4.5 * U}" fill="${st.text}"/></svg>
          <div class="cbox l3b${left ? ' flipx' : ''}"><div class="ca">${esc(l.text)}</div>${l.sub ? `<div class="cb">${esc(l.sub)}</div>` : ''}</div></div></div>`;
        let vis = `tl.set('#${id} .l3v',{opacity:${V[0]}},${from.toFixed(3)});`;
        for (let f = 1; f < V.length; f++) if (V[f] !== V[f - 1]) vis += `tl.to('#${id} .l3v',{opacity:${V[f]},duration:.18},${(from + f / fps).toFixed(3)});`;
        js.push(`{const X=[${X}],Y=[${Y}],el=document.getElementById('${id}'),ln=el.querySelector('.ll'),r=el.querySelector('.lr'),d=el.querySelector('.ld'),b=el.querySelector('.l3b'),p={f:0};
          const put=(k)=>{const x=X[k],y=Y[k],ex=x+${DX.toFixed(1)},ey=Math.min(${yMax.toFixed(0)},Math.max(${yMin.toFixed(0)},y+${DY.toFixed(1)}));
            ln.setAttribute('x1',x);ln.setAttribute('y1',y);ln.setAttribute('x2',ex);ln.setAttribute('y2',ey);r.setAttribute('cx',x);r.setAttribute('cy',y);d.setAttribute('cx',x);d.setAttribute('cy',y);
            b.style.left=ex+'px';b.style.top=(ey-${(30 * U).toFixed(1)})+'px';};
          put(0);tl.fromTo(p,{f:0},{f:${X.length - 1},duration:${((X.length - 1) / fps).toFixed(3)},ease:'none',onUpdate:()=>put(Math.round(p.f))},${from.toFixed(3)});
          tl.fromTo(el,{opacity:0},{opacity:1,duration:.3},${from.toFixed(3)});tl.from(r,{attr:{r:0},duration:.5,ease:'back.out(2)'},${from.toFixed(3)});
          tl.fromTo(b,{clipPath:'inset(0 100% 0 0)'},{clipPath:'inset(0 0% 0 0)',duration:.5,ease:'power3.out'},${(from + 0.2).toFixed(3)});
          tl.to(el,{opacity:0,duration:.25},${Math.max(from + 0.5, to - 0.25).toFixed(3)});${vis}}`);
      });
    }
    els.push(`<div id="s${i}" class="clip scene b-${sc.block}${onMedia ? ' onmedia' : ''}" data-start="${start}" data-duration="${dur}" data-track-index="2">${onMedia && sc.block !== 'scene3d' ? '<div class="topscrim"></div>' : ''}${blk.html}${labelsHtml}</div>`);
    const M = MOTIONS[sc.motion || spec.motion || 'lively'];
    js.push(`{const S='${S}',t0=${start},d=${dur},MD=${M.MD},MS=${M.MS},MT=${M.MT},MX=${M.MX},ME='${M.ME}',MB='${M.MB}';${motionJs(blk.js)}` +
      (M.punch ? `tl.fromTo(S,{scale:${M.punch}},{scale:1,duration:.55,ease:'power3.out'},t0);` : '') +
      `tl.to(S,{opacity:0,duration:.3,ease:'power2.in'},t0+d-.32);}`);
    if (vo && spec.captions && vo.caps.length) {
      // caption pages: short phrases (break at punctuation, max ~9 words landscape / 6 portrait), each shown while it is spoken
      const maxW = portrait ? 6 : 9, pages = []; let cur = [];
      vo.caps.forEach((c, k) => { cur.push(c);
        const end = /[.,!?;:\u0964]$/.test(c.w) && cur.length >= 3;
        if (end || cur.length >= maxW || k === vo.caps.length - 1) { pages.push(cur); cur = []; } });
      pages.forEach((pg, n) => {
        const a = start + LEAD + Math.max(0, pg[0].t - 0.12), b = n + 1 < pages.length ? start + LEAD + pages[n + 1][0].t - 0.12 : start + LEAD + vo.dur + 0.2;
        const id = `cap${i}_${n}`;
        els.push(`<div id="${id}" class="clip cap" data-start="${a.toFixed(3)}" data-duration="${Math.max(0.3, b - a).toFixed(3)}" data-track-index="3"><div class="capbox">${pg.map((c) => `<span class="cw">${esc(c.w)} </span>`).join('')}</div></div>`);
        js.push(`document.querySelectorAll('#${id} .cw').forEach((w,k)=>tl.to(w,{color:'${st.text}',duration:.1},${(start + LEAD).toFixed(3)}+[${pg.map((c) => c.t.toFixed(2)).join(',')}][k]));`);
      });
    }
    if (i > 0) js.push(st.transition === 'blade'
      ? `tl.fromTo('#bladeB',{x:0},{x:${W * 1.9},duration:.7,ease:'power3.inOut'},${start}-.38);tl.fromTo('#bladeA',{x:0},{x:${W * 1.9},duration:.7,ease:'power3.inOut'},${start}-.42);`
      : `tl.fromTo('#dip',{opacity:0},{opacity:1,duration:.25,ease:'power1.in'},${start}-.25);tl.to('#dip',{opacity:0,duration:.35,ease:'power1.out'},${start});`);
  }

  const css = `
  @font-face{font-family:Inter;font-weight:400;src:url(assets/i400.woff2)}@font-face{font-family:Inter;font-weight:600;src:url(assets/i600.woff2)}
  @font-face{font-family:Inter;font-weight:700;src:url(assets/i700.woff2)}
  @font-face{font-family:NotoDeva;font-weight:400;src:url(assets/d400.woff2)}@font-face{font-family:NotoDeva;font-weight:700;src:url(assets/d700.woff2)}
  html,body{margin:0;background:${st.bg}}
  #stage{position:relative;width:${W}px;height:${H}px;overflow:hidden;font-family:Inter,NotoDeva,sans-serif;color:${st.text};background:${st.bg}}
  .bgm{position:absolute;inset:0;width:${W}px;height:${H}px;object-fit:cover}.bgc{position:absolute;inset:0}
  .scene{position:absolute;inset:0}
  .topscrim{position:absolute;left:0;right:0;top:0;height:42%;background:linear-gradient(to bottom,${st.scrim},transparent)}
  .onmedia .h2,.onmedia .lh,.onmedia .hero,.onmedia .sub{text-shadow:0 ${px(2)} ${px(18)} ${st.scrim}}
  #grade{position:absolute;inset:0;background:radial-gradient(ellipse at 55% 45%,transparent 55%,${st.vignette} 100%),
    linear-gradient(to top,${st.scrim} 0%,transparent ${capZone ? 38 : 26}%),linear-gradient(to bottom,${st.scrim} 0%,transparent 16%)}
  .w{overflow:hidden;display:inline-block;padding-bottom:${px(6)}}.w>span{display:inline-block}
  .center{position:absolute;left:${px(padX)};right:${px(padX)};top:0;bottom:${px(capZone)};display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}
  .center.left{align-items:flex-start;text-align:left}
  .kicker{font-size:${px(24)};font-weight:600;${ls(5)}color:${st.accent};text-transform:uppercase;margin-bottom:${px(18)}}
  .hero{font-weight:700;line-height:1.04;${ls(-3)}max-width:${portrait ? '100%' : '82%'}}
  .sub{font-size:${px(portrait ? 36 : 32)};color:${st.mute};margin-top:${px(18)};max-width:${px(portrait ? 900 : 1300)};line-height:1.35}
  .rule{width:${px(120)};height:${px(5)};background:${st.accent};margin-top:${px(30)};transform-origin:left}.rule.c{transform-origin:center}
  .top{position:absolute;left:${px(padX)};right:${px(padX)};top:${px(portrait ? 220 : 150)}}
  .h2{font-size:${px(portrait ? 70 : 64)};font-weight:700;${ls(-1.4)}line-height:1.08}
  .lower{position:absolute;left:${px(padX)};right:${px(padX)};bottom:${px(bottom)};display:flex;gap:${px(24)}}
  .lbar{width:${px(6)};background:${st.accent};transform-origin:bottom}.lh{font-size:${px(portrait ? 64 : 60)};font-weight:700;${ls(-1.2)}line-height:1.08}
  .list{position:absolute;left:${px(padX)};right:${px(padX)};top:${px(portrait ? 520 : 340)};display:flex;flex-direction:column;gap:${px(portrait ? 40 : 30)}}
  .item{display:flex;align-items:center;gap:${px(26)};font-size:${px(portrait ? 46 : 42)};font-weight:600;line-height:1.25}
  .item i{flex:none;width:${px(16)};height:${px(16)};border-radius:50%;background:${st.accent}}
  .num{font-size:${px(portrait ? 230 : 250)};font-weight:700;${ls(-8)}line-height:1;font-variant-numeric:tabular-nums}
  .lab{font-size:${px(40)};color:${st.mute};margin-top:${px(24)};max-width:${px(1200)}}
  .chart{position:absolute;left:${px(padX)};right:${px(padX)};top:${px(portrait ? 480 : 330)};bottom:${px(bottom + 20)};display:flex;align-items:stretch;gap:${px(portrait ? 22 : 34)}}
  .col{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:${px(12)}}
  .bar{width:100%;background:${st.bar};border-radius:${px(8)};transform-origin:bottom}.bar.hi{background:${st.accent}}
  .val{font-size:${px(34)};font-weight:700;font-variant-numeric:tabular-nums}.cl{font-size:${px(24)};color:${st.mute};text-align:center}
  .full{position:absolute;inset:0}.l3,.l3v{position:absolute;inset:0}.flipx{transform:translateX(-100%)}
  .s3h{position:absolute;right:${px(padX * 0.6)};top:${px(46)};text-align:right}
  .s3t{font-size:${px(22)};font-weight:700;letter-spacing:${latin ? px(2.5) : 0};text-transform:uppercase}
  .s3k{font-size:${px(16)};color:${st.mute};margin-top:${px(4)};letter-spacing:${latin ? px(2) : 0};text-transform:uppercase}
  .chap{position:absolute;left:${px(padX * 0.6)};top:${px(40)}}
  .cn{font-size:${px(18)};font-weight:700;color:${st.accent};letter-spacing:${latin ? px(2) : 0}}
  .ct{font-size:${px(portrait ? 58 : 50)};font-weight:700;margin-top:${px(4)};text-shadow:0 ${px(2)} ${px(14)} rgba(0,0,0,.45)}
  .s3p{position:absolute;left:${px(padX * 0.6)};right:${px(padX * 0.6)};bottom:${px(30)};height:${px(3)};background:rgba(255,255,255,.14)}
  .s3pf{position:absolute;inset:0;background:${st.accent};transform-origin:0 50%}
  .tick{position:absolute;bottom:${px(26.5)};width:${px(10)};height:${px(10)};border-radius:50%;background:${st.accent}}
  .cbox{position:absolute;background:${st.panel};border-left:${px(4)} solid ${st.accent};padding:${px(12)} ${px(22)};white-space:nowrap}
  .ca{font-size:${px(30)};font-weight:700}.cb{font-size:${px(21)};color:${st.mute};margin-top:${px(2)}}
  .cta{margin-top:${px(40)};padding:${px(16)} ${px(40)};border-radius:${px(60)};background:${st.accent};color:${st.bg};font-size:${px(30)};font-weight:700}
  .cap{position:absolute;left:0;right:0;bottom:${px(70)};display:flex;justify-content:center}
  .capbox{max-width:${px(portrait ? 920 : 1360)};text-align:center;font-size:${px(portrait ? 46 : 38)};line-height:1.35;font-weight:600;
    background:${st.panel};padding:${px(14)} ${px(28)};border-radius:${px(14)}}
  .cw{color:${st.faint}}
  #brand{position:absolute;left:${px(padX)};top:${px(portrait ? 110 : 70)};display:flex;align-items:center;gap:${px(16)};font-size:${px(19)};${ls(4)}font-weight:600;text-transform:uppercase}
  #brand i{width:${px(46)};height:${px(3)};background:${st.accent}}
  #prog{position:absolute;left:0;bottom:0;height:${px(5)};width:100%;background:${st.accent};transform-origin:left}
  .blade{position:absolute;top:-10%;height:120%;width:${W * 0.5}px;left:${-W * 0.62}px;transform:skewX(-14deg)}
  #bladeA{background:${st.accent}}#bladeB{background:${st.bg}}#dip{position:absolute;inset:0;background:${st.bg};opacity:0}`;

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
<div id="stage" data-composition-id="film" data-start="0" data-duration="${TOTAL}" data-width="${W}" data-height="${H}">
${els.join('\n')}
<div id="grade" class="clip" data-start="0" data-duration="${TOTAL}" data-track-index="4"></div>
${spec.brand ? `<div id="brand" class="clip" data-start="0" data-duration="${TOTAL}" data-track-index="5"><i></i>${esc(spec.brand)}</div>` : ''}
<div id="prog" class="clip" data-start="0" data-duration="${TOTAL}" data-track-index="6"></div>
${st.transition === 'blade' ? `<div id="bladeB" class="clip blade" data-start="0" data-duration="${TOTAL}" data-track-index="7"></div>
<div id="bladeA" class="clip blade" data-start="0" data-duration="${TOTAL}" data-track-index="8"></div>`
    : `<div id="dip" class="clip" data-start="0" data-duration="${TOTAL}" data-track-index="7"></div>`}
<script src="assets/gsap.min.js"></script>
<script>(function(){const tl=gsap.timeline({paused:true}),E='${st.ease}';tl.to({},{duration:${TOTAL}},0);
tl.fromTo('#prog',{scaleX:0},{scaleX:1,duration:${TOTAL},ease:'none'},0);
${js.join('\n')}
window.__timelines=window.__timelines||{};window.__timelines.film=tl;})();</script>
</div></body></html>`;
  fs.writeFileSync(path.join(out, 'index.html'), html);
  const music = spec.music ? { file: await fetchAsset(spec.music.src, cacheDir), volume: spec.music.volume, duck: spec.music.duck } : null;
  return { music, dir: out, total: TOTAL, scenes: scenes.map(({ i, start, dur }) => ({ i, start, dur })), warnings, size: [W, H] };
}
