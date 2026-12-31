import {Spec} from './src/spec.js';
import {colabV4,verifyOutput} from './src/colab-v4.js';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const base='/data/video-studio/colab_render/';
const out=base+'outputs/v4-20261218-125752-861435/';
const report=JSON.parse(fs.readFileSync(out+'performance_report.json'));
await verifyOutput(report,out+'master.mp4',125);
await assert.rejects(verifyOutput(report,out+'master.mp4',126));
const p={dir:fs.mkdtempSync('/tmp/board-'),spec:Spec.parse({title:'Smoke',scenes:[{block:'colab_v4',heading:'Ship',scene:'ship',narration:'Ship test.'}]})};
try{
const d=await colabV4(p,'preview',true,()=>({mp3:base+'boards/audio/smoke_4s.mp3',dur:4.2}));
console.log(d.dry_run,d.live_api_calls,d.board_summary,d.adc_status?.configured);
}finally{fs.rmdirSync(p.dir)}
