import {Spec} from './src/spec.js';
import {render3d} from './src/compile.js';
import {renderBatch,splitBatch} from './src/colab-scene.js';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {execFileSync as exec} from 'node:child_process';
const dir=fs.mkdtempSync('/tmp/scene-check-');
try{
const sc={block:'scene3d',duration:5,objects:[{id:'cube',shape:'box',params:{size:[1,1,1]},keys:[{at:1,rotation:[0,40,0]}]}],actors:[{id:'pilot',action:'run',keys:[{at:1,position:[1,0,0]}]}],camera:[{at:0,pos:[0,2,5],target:[0,1,0]},{at:4,pos:[2,3,6],target:[0,1,0]}]};
const s=Spec.parse({title:'Test',scenes:[sc,{...sc,look:'realistic'}]});
const scenes=await Promise.all(s.scenes.map((x,i)=>render3d(x,i,5,null,960,540,'preview',[])));
assert.equal(scenes[1].camera[1].t,4);
assert.equal(scenes[0].actors[0].keys[0].t,1);
const d=await renderBatch(scenes,dir,true);
console.log(d.live_api_calls,d.board_summary,d.archive_path||Object.keys(d));
assert.equal(d.live_api_calls,0);
const root='/data/video-studio/v4/render/';
const files=['0-','1-'].map(p=>root+fs.readdirSync(root).find(n=>n.startsWith(p)&&n.endsWith('.mp4')));
const frames=files.map(file=>Number(exec('/data/video-studio/bin/ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','csv=p=0',file]).toString().trim()));
fs.writeFileSync(dir+'/list.txt',files.map(f=>"file '"+f+"'").join('\n'));
exec('/data/video-studio/bin/ffmpeg',['-v','error','-f','concat','-safe','0','-i',dir+'/list.txt','-c:v','copy',dir+'/combined.mp4']);
console.log('split verified',(await splitBatch(dir+'/combined.mp4',dir,frames.map(frames=>({frames,fps:25,anchors:{}})),frames)).length);
}finally{fs.rmSync(dir,{recursive:true,force:true})}
