import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {narrate} from './compile.js';
import {DEFAULT_VOICE} from './spec.js';
const cli='/data/video-studio/colab_render/render-colab.sh';
const adc='/data/state/secrets/colab_adc.json';
export async function colabV4(p, mode, dry=false, speech=narrate) {
  const s=p.spec;
  if(!s.scenes.every(x=>x.block==='colab_v4') || s.format!=='landscape' || s.music || s.voiceover || s.voice===null || !s.captions)
    throw Error('V4 requires only colab_v4 scenes, landscape, TTS, built-in score and captions.');
  if(!dry && (!fs.existsSync(adc) || (fs.lstatSync(adc).mode & 0o077) || !fs.lstatSync(adc).isFile()))
    throw Error('Colab unattended authentication unavailable. No GPU requested.');
  const dir=fs.mkdtempSync(path.join(p.dir,'v4-'));
  try {
    const board={size:mode==='preview'?[1280,720]:[1920,1080],fps:25,shots:[]};
    fs.mkdirSync(path.join(dir,'audio'));
    for(const [i,x] of s.scenes.entries()){
      const audio=speech(x.narration,s.voice||DEFAULT_VOICE[s.language]);
      const voice='audio/'+i+'.mp3';
      fs.copyFileSync(audio.mp3,path.join(dir,voice));
      board.shots.push({scene:x.scene,title:x.heading,text:x.narration,voice,seconds:Math.ceil(25*(audio.dur+0.8))/25});
    }
    const frames=board.shots.reduce((a,b)=>a+Math.round(b.seconds*25),0);
    const file=path.join(dir,'board.json'), out=path.join(dir,'result');
    fs.writeFileSync(file,JSON.stringify(board));
    const args=['--board',file,'--gpu','T4','--transfer','jupyter','--timeout','600','--no-retry','--no-gpu-upgrade','--output-dir',out];
    if(dry) args.push('--dry-run');
    const env={HOME:process.env.HOME,PATH:process.env.PATH,COLAB_ADC_PATH:adc};
    const {stdout}=await promisify(execFile)(cli,args,{env,cwd:dir,maxBuffer:4194304}).catch(()=>{throw Error('Colab job failed. Check private job records before retrying.');});
    if(dry) return JSON.parse(stdout);
    const report=JSON.parse(fs.readFileSync(path.join(out,'performance_report.json')));
    const src=path.join(out,'master.mp4');
    await verifyOutput(report,src,frames);
    const name=mode+'.mp4';
    fs.renameSync(src,path.join(p.dir,'out',name));
    return [name];
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
export async function verifyOutput(report,src,frames){
  const v=report.output_verification;
  const hash=crypto.createHash('sha256');
  for await(const chunk of fs.createReadStream(src)) hash.update(chunk);
  if(!report.hardware_accelerated || !v.runtime_deleted_verified || !v.local_sha256_verified ||
    !v.decode_check_passed || v.frame_count!==frames || hash.digest('hex')!==v.local_output_sha256)
    throw Error('Colab verification or cleanup incomplete');
}
