import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {generatePartViews} from '../scripts/part-view-sheet.mjs';
import {prepareWorkerReferences,workerImageEffect} from '../scripts/agent-studio-workers.mjs';
import {encodeRgbaPng,decodePngToRgba} from '../scripts/mask-and-ratio-guides.mjs';
import {runVisionScript} from '../server/server-blender.mjs';

const roles=['front','left','right','back'];
const files=Object.fromEntries(roles.map(role=>[role,'aligned-'+role+'.png']));
const block={data:'AQ=='},part={id:'arm',name:'signal arm',dimensions:[4,2,5]};
const invalid={ok:false,reason:'invalid_part_sheet'};
const ok={ok:true,aligned:files};

async function fixture(t,{track='api',modelRequests=13,generate,align,check=()=>{}}={}) {
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'mg-part-sheet-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  const visual=prepareWorkerReferences({part,stage:'part_views',primary:[block],upstream:[block],
    partMasks:n=>Array.from({length:n},(_,i)=>({block,legend:'locator '+i}))});
  const refs=['source.png','red.png','blue.png','green.png','design.png'];
  const requests=[],steps=[],calls=[];
  const image=workerImageEffect({stage:'part_views',kind:'produce',upperBound:{modelRequests}},track,(step,upper,send)=>{
    assert.deepEqual(upper,{images:1,modelRequests:1});
    steps.push(step);
    return send();
  });
  const run=()=>generatePartViews({folder,part,visual,refs,brief:'small rounded cap',strategy:'keep the rear socket',check,
    async generate(channel,file) {
      assert.equal(channel,'configured');
      const req=JSON.parse(await fs.readFile(file,'utf8'));
      await image(track,async()=>{
        requests.push(req);
        await generate?.(req,folder);
      });
    },
    async align(args) {
      calls.push(args);
      return align?align(args):{stdout:JSON.stringify(ok)};
    }});
  return {folder,run,requests,steps,calls,refs};
}

test('one metered part sheet anchors the design, keeps numbered masks and maps four cameras',async t=>{
  const {run,requests,steps,calls,refs,folder}=await fixture(t);
  assert.deepEqual(await run(),files);
  assert.deepEqual(steps,['image-1']);
  assert.equal(requests.length,1);
  const [{prompt,references}]=requests;
  assert.deepEqual(references,refs);
  assert.match(prompt,/Reference 5 is the approved isolated part design/);
  assert.match(prompt,/locator 2/);
  assert.match(prompt,/never the mask palette/);
  assert.match(prompt,/keep the rear socket/);
  assert.match(prompt,/Top left: FRONT = camera at -Y/);
  assert.match(prompt,/Top right: LEFT = camera at \+X/);
  assert.match(prompt,/Bottom left: RIGHT = camera at -X/);
  assert.match(prompt,/Bottom right: BACK = camera at \+Y/);
  assert.match(prompt,/#FFFFFF/);
  assert.deepEqual(calls,[['--sheet-2x2',path.join(folder,'raw-sheet.png'),'--layout','front,left,right,back',
    '--check-part-sheet','--prefix','aligned','--out-dir',folder]]);
});

test('only an explicit invalid sheet falls back within the same metered job and shares its front',async t=>{
  for(const track of ['cli','api']) {
    const {run,requests,steps,calls,refs}=await fixture(t,{track,
      align:args=>({stdout:JSON.stringify(args.includes('--check-part-sheet')?invalid:ok)})});
    assert.deepEqual(await run(),files);
    assert.deepEqual(steps,[1,2,3,4,5].map(i=>(track==='cli'?'image_cli-':'image-')+i));
    assert.deepEqual(requests.map(r=>r.output),['sheet',...roles].map(role=>'raw-'+role+'.png'));
    assert.deepEqual(requests[1].references,refs);
    for(const r of requests.slice(2)) {
      assert.deepEqual(r.references,['source.png','design.png','raw-front.png']);
      assert.match(r.prompt,/generated FRONT/);
      assert.doesNotMatch(r.prompt,/locator|mask/i);
    }
    assert.equal(calls.length,2);
    assert.deepEqual(calls[1].slice(0,8).filter((_,i)=>i%2===0),roles.map(r=>'--'+r));
  }
});

test('budget limits, unconfirmed outcomes, cancellation and alignment failures never authorize another image',async t=>{
  const limited=await fixture(t,{track:'cli',modelRequests:3,align:()=>({stdout:JSON.stringify(invalid)})});
  await assert.rejects(limited.run(),{code:'BUDGET_EXHAUSTED',field:'image_attempts'});
  assert.deepEqual(limited.steps,['image_cli-1','image_cli-2']);
  for(const code of ['OUTCOME_UNKNOWN','TIMEOUT','BUDGET_EXHAUSTED','PROVIDER_UNAVAILABLE','CANCELLED']) {
    const failed=await fixture(t,{generate(){throw Object.assign(Error(code),{code});}});
    await assert.rejects(failed.run(),{code});
    assert.equal(failed.requests.length,1);
    assert.equal(failed.calls.length,0);
  }
  for (const align of [()=>{throw Error('vision unavailable');},()=>({stdout:'{}'}),()=>({stdout:'bad JSON'})]) {
    const failed=await fixture(t,{align});
    await assert.rejects(failed.run());
    assert.equal(failed.requests.length,1);
  }
});

test('production aligner maps a local 2x2 sheet and rejects a single image crossing its gutters',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    for(const complete of [true,false]) {
      const {run,requests,folder}=await fixture(t,{align:args=>runVisionScript('align_views',args),
        async generate({output},dir) {
          const sheet=output==='raw-sheet.png' && complete;
          const size=sheet?384:192,rgba=Buffer.alloc(size*size*4,255);
          for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
            const cell=Math.floor(y/192)*2+Math.floor(x/192);
            if(Math.abs(x%192-96)<42 && Math.abs(y%192-96)<65) {
              rgba.set([45+cell*37,60,30,255],(x+y*size)*4);
            }
          }
          await fs.writeFile(path.join(dir,output),encodeRgbaPng(size,size,rgba));
        }});
      assert.deepEqual(await run(),files);
      assert.equal(requests.length,complete?1:5);
      for(const [i,role] of roles.entries()) {
        const {width,height,rgba}=decodePngToRgba(await fs.readFile(path.join(folder,files[role])));
        assert.equal(rgba[(width*(height/2)+width/2)*4],complete?45+i*37:45);
      }
    }
  });
