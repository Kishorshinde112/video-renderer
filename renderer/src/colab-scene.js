import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {verifyOutput} from './colab-v4.js';
const exec=promisify(execFile);
const cli='/data/video-studio/colab_render/render-colab.sh';
const adc='/data/state/secrets/colab_adc.json';
const bin='/data/video-studio/bin/';
export async function splitBatch(src, dir, tracks, counts){
  if(!Array.isArray(tracks)||tracks.length!==counts.length)throw Error('Missing scene tracking data');
  const points=[];
  let total=0;
  for(const count of counts){total+=count;points.push(total);}
  points.pop();
  if(points.length)await exec(bin+'ffmpeg',['-v','error','-i',src,'-map','0:v','-c','copy','-f','segment','-segment_frames',points.join(','),'-reset_timestamps','1',path.join(dir,'part%d.mp4')]);
  const results=[];
  for(const [i,track] of tracks.entries()){
    const mp4=points.length?path.join(dir,'part'+i+'.mp4'):src;
    const {stdout}=await exec(bin+'ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','csv=p=0',mp4]);
    if(Number(stdout.trim())!==counts[i]||track.frames!==counts[i]||track.fps!==25||!track.anchors)throw Error('Invalid GPU clip or tracking length');
    results.push({mp4,track});
  }
  return results;
}
export async function renderBatch(scenes,dir,dry=false){
  if(!dry && (!fs.existsSync(adc)||!fs.lstatSync(adc).isFile()||(fs.lstatSync(adc).mode & 0o077)))throw Error('Colab auth unavailable');
  const {width,height}=scenes[0];
  const shots=scenes.map(dynamic=>({seconds:dynamic.duration,dynamic}));
  const counts=shots.map(s=>Math.round(25*s.seconds));
  const board=path.join(dir,'board.json'),out=path.join(dir,'result');
  fs.writeFileSync(board,JSON.stringify({size:[width,height],fps:25,engine:'scene3d',shots}));
  const args=['--board',board,'--gpu','T4','--transfer','jupyter','--timeout','600','--no-retry','--no-gpu-upgrade','--output-dir',out];
  if(dry)args.push('--dry-run');
  const env={HOME:process.env.HOME,PATH:process.env.PATH,COLAB_ADC_PATH:adc};
  const {stdout}=await exec(cli,args,{cwd:dir,env,maxBuffer:4194304}).catch(()=>{throw Error('Colab scene3d job failed. No local fallback. Check the private job record.');});
  if(dry)return JSON.parse(stdout);
  const read=name=>JSON.parse(fs.readFileSync(path.join(out,name)));
  const master=path.join(out,'master.mp4');
  await verifyOutput(read('performance_report.json'),master,counts.reduce((a,b)=>a+b,0));
  return splitBatch(master,dir,read('probe.json').scene_tracks,counts);
}
