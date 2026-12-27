import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {generatePartViews} from '../scripts/part-view-sheet.mjs';
import {sha256Hex} from '../scripts/master-schema.mjs';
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
  assert.match(prompt,/Reference 1 \(source artwork\) controls the base colors/);
  assert.doesNotMatch(prompt,/design as the anchor for .*palette/);
  assert.match(prompt,/locator 2/);
  assert.match(prompt,/never the mask palette/);
  assert.match(prompt,/keep the rear socket/);
  assert.match(prompt,/Top left: FRONT = camera at -Y/);
  assert.match(prompt,/Top right: LEFT = camera at \+X/);
  assert.match(prompt,/Bottom left: RIGHT = camera at -X/);
  assert.match(prompt,/Bottom right: BACK = camera at \+Y/);
  assert.match(prompt,/FRONT and BACK width\/height = 0\.8\. LEFT and RIGHT depth\/height = 0\.4\./);
  assert.match(prompt,/672 x 840 px silhouette for front\/back and 336 x 840 px/);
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
      assert.match(r.prompt,/Reference 1 \(source artwork\) controls the base colors/);
      assert.doesNotMatch(r.prompt,/locator|mask/i);
    }
    assert.equal(calls.length,2);
    assert.deepEqual(calls[1].slice(0,8).filter((_,i)=>i%2===0),roles.map(r=>'--'+r));
  }
});

test('individual fallback must confirm all four aligned views before registration',async t=>{
  for (const result of [invalid,{ok:true,aligned:{front:files.front}}]) {
    const {run,requests,calls}=await fixture(t,{align:args=>({
      stdout:JSON.stringify(args.includes('--check-part-sheet')?invalid:result),
    })});
    await assert.rejects(run(),{code:'WORKER_FAILED'});
    assert.equal(requests.length,5);
    assert.equal(calls.length,2);
  }
});

test('design-only part views take colors from the available design even on individual fallback',async t=>{
  const {folder}=await fixture(t),requests=[];
  await generatePartViews({folder,part,visual:{refs:[]},refs:['design.png'],brief:'cap',check(){},
    async generate(_,file){requests.push(JSON.parse(await fs.readFile(file,'utf8')));},
    async align(args){return {stdout:JSON.stringify(args.includes('--check-part-sheet')?invalid:ok)};}});
  assert.equal(requests.length,5);
  for (const {prompt,references} of requests) {
    assert.equal(references[0],'design.png');
    assert.doesNotMatch(prompt,/source artwork/);
    assert.match(prompt,/palette, markings and materials of the approved part design/);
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

async function revision(t,{fallback=false,broken=false,padded=false}={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-sheet-edit-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder=path.join(root,'draft'),id='verified',dir=path.join(root,id);
  await fs.mkdir(dir);
  await fs.mkdir(folder);
  const previous={id,images:files,resources:{}},originals={},candidates={};
  for (const [i,role] of roles.entries()) {
    const size=padded?100:4;
    const rgba=Buffer.alloc(4*size*size,Buffer.from([11+i,100,200,255]));
    rgba[3]=0;
    if (padded) for(let y=0;y<size;y++) for(let x=0;x<size;x++)
      if(x<30 || x>=70 || y<20 || y>=80) rgba[4*(y*size+x)+3]=0;
    originals[role]=encodeRgbaPng(size,size,rgba);
    candidates[role]=encodeRgbaPng(size,size,Buffer.alloc(rgba.length,Buffer.from([80+i,1,2,55])));
    previous.resources[files[role]]=sha256Hex(originals[role]);
    await fs.writeFile(path.join(dir,files[role]),originals[role]);
  }
  const visual=prepareWorkerReferences({part,stage:'part_views',primary:[block],upstream:[block],reserveEditSheet:true,
    partMasks:n=>Array.from({length:n},(_,i)=>({block,legend:'mask '+i}))});
  const refs=['source.png','mask0.png','mask1.png','design.png'];
  const edit={redrawViews:['left','back'],redrawBoxes:{left:[[.25,0,.75,.5]]}};
  const requests=[],calls=[];
  const run=overrides=>generatePartViews({folder,part,refs,visual,brief:'cap',strategy:'repair rear socket',
    previous,edit,check(){},...overrides,
    async generate(channel,file) {
      assert.equal(channel,'configured');
      requests.push(JSON.parse(await fs.readFile(file,'utf8')));
    },
    async align(args) {
      calls.push(args);
      if (fallback && args.includes('--check-part-sheet')) return {stdout:JSON.stringify(invalid)};
      const prefix=args[args.indexOf('--prefix')+1];
      for (const role of roles)
        await fs.writeFile(path.join(folder,prefix+'-'+role+'.png'),broken?'bad png':candidates[role]);
      return {stdout:JSON.stringify(ok)};
    }});
  return {folder,run,requests,calls,refs,previous,originals,candidates,edit};
}

for (const mode of ['all','pair','manual','boxed','mixed','scale and local marking','marking only'])
test('a verified scale veto guides only full unlocked cells and never becomes the output: '+mode,async t=>{
  const {folder,run,requests,originals,candidates}=await revision(t,{padded:true});
  const all=mode==='all' || mode==='scale and local marking';
  const redrawViews=all?roles:['front','back'];
  const edit={redrawViews,...(mode==='boxed' && {redrawBoxes:{front:[[.2,.2,.5,.5]]}})};
  const scaleReview=mode==='marking only'?[]:redrawViews.map(role=>({role,area:'scale'}));
  if (mode==='mixed') scaleReview.push({role:'back',area:'alignment'});
  if (mode==='scale and local marking' || mode==='marking only')
    for (const role of redrawViews) scaleReview.push({role,area:'alignment',box:[.2,.26,.8,.36]});
  await run({edit,scaleReview:mode==='manual'?undefined:scaleReview});
  assert.equal(requests.length,1);
  const guide=!['manual','boxed','marking only'].includes(mode);
  const image=requests[0].references.at(-1);
  assert.equal(image,guide?'scale-sheet.png':'previous-sheet.png');
  assert.equal(requests[0].prompt.includes('Use the grey guide only for scale'),guide);
  assert.match(requests[0].prompt,/Reference 1 \(source artwork\) controls the base colors/);
  const {width,rgba}=decodePngToRgba(await fs.readFile(path.join(folder,image)));
  for (const [i,role] of roles.entries()) {
    const selected=redrawViews.includes(role),grey=guide && selected && (mode!=='mixed'||role!=='back');
    const left=(i%2)*100,top=Math.floor(i/2)*100;
    let w=0,h=0;
    for (let j=0;j<100;j++) {
      if (rgba[4*((top+50)*width+left+j)]===145) w++;
      if (rgba[4*((top+j)*width+left+50)]===145) h++;
    }
    assert.deepEqual([w,h],!grey?[0,0]:all?[i===0||i===3?67:34,84]:[48,60]);
    if (edit.redrawBoxes?.[role]) continue;
    assert.deepEqual(await fs.readFile(path.join(folder,files[role])),selected?candidates[role]:originals[role]);
  }
});

for (const fallback of [false,true]) test('part revisions lock the aligned result and only regenerate chosen views, fallback='+fallback,async t=>{
  const {folder,run,requests,calls,refs,originals,candidates,edit}=await revision(t,{fallback});
  assert.deepEqual(await run(),files);
  assert.deepEqual(requests.map(r=>r.output),fallback?['raw-sheet.png','raw-left.png','raw-back.png']:['raw-sheet.png']);
  for (const {references,prompt} of requests) {
    assert.deepEqual(references,[...refs,'previous-sheet.png']);
    assert.match(prompt,/Reference 4 is the approved isolated part design/);
    assert.match(prompt,/mask 1/);
    assert.doesNotMatch(prompt,/mask 2/);
    assert.ok(prompt.includes(JSON.stringify(edit)));
    assert.match(prompt,/repair rear socket/);
    assert.doesNotMatch(prompt,/per 1000 x 1000 cell|the approved dimensions define the silhouette bounds/);
  }
  const sheet=decodePngToRgba(await fs.readFile(path.join(folder,requests[0].references.at(-1))));
  assert.deepEqual([sheet.width,sheet.height],[8,8]);
  for (const i of [0,1,2,3]) {
    const p=4*((i%2)*4+8*4*Math.floor(i/2));
    assert.deepEqual([...sheet.rgba.slice(p,p+8)],[255,255,255,255,11+i,100,200,255]);
  }
  if (fallback) {
    assert.equal(calls.length,2);
    assert.deepEqual(calls[1].slice(0,8).filter((_,i)=>i%2===1).map(file=>path.basename(file)),
      ['base-front.png','raw-left.png','base-right.png','raw-back.png']);
  }
  const read=role=>fs.readFile(path.join(folder,files[role]));
  for (const role of ['front','right']) assert.deepEqual(await read(role),originals[role]);
  assert.deepEqual(await read('back'),candidates.back);
  const result=decodePngToRgba(await read('left')).rgba;
  const expected=decodePngToRgba(originals.left).rgba;
  const updated=decodePngToRgba(candidates.left).rgba;
  for (const start of [4,20]) expected.set(updated.subarray(start,start+8),start);
  assert.deepEqual(result,expected);
});

test('revisions require an intact base, reserved reference slot and valid edit before dispatch',async t=>{
  const {run,requests,previous}=await revision(t);
  await assert.rejects(run({previous:undefined}),{code:'LINEAGE_INVALID'});
  await assert.rejects(run({edit:undefined}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({edit:{redrawViews:['top']}}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({refs:['a','b','c','d','e'],visual:{refs:Array(4)}}),{code:'VISION_REQUIRED'});
  previous.resources[files.back]='0'.repeat(64);
  await assert.rejects(run(),{code:'ARTIFACT_CORRUPT'});
  assert.equal(requests.length,0);
  const broken=await revision(t,{broken:true});
  await assert.rejects(broken.run(),{code:'ARTIFACT_CORRUPT'});
  assert.equal(broken.requests.length,1);
});

test('production aligner maps a local 2x2 sheet and rejects a single image crossing its gutters',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    for(const complete of [true,false]) {
      const align=args=>runVisionScript('align_views',args);
      async function paint({output},dir,edit=false) {
        const sheet=output==='raw-sheet.png' && complete;
        const size=sheet?384:192,rgba=Buffer.alloc(size*size*4,255);
        for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
          const cell=Math.floor(y/192)*2+Math.floor(x/192);
          if(Math.abs(x%192-96)<42 && Math.abs(y%192-96)<65) {
            rgba.set([edit?205:45+cell*37,60,30,255],(x+y*size)*4);
          }
        }
        await fs.writeFile(path.join(dir,output),encodeRgbaPng(size,size,rgba));
      }
      const {run,requests,folder}=await fixture(t,{align,generate:paint});
      assert.deepEqual(await run(),files);
      assert.equal(requests.length,complete?1:5);
      const previous={id:'previous',images:files,resources:{}};
      await fs.mkdir(path.join(folder,previous.id));
      for(const [i,role] of roles.entries()) {
        const bytes=await fs.readFile(path.join(folder,files[role]));
        previous.resources[files[role]]=sha256Hex(bytes);
        await fs.writeFile(path.join(folder,previous.id,files[role]),bytes);
        const {width,height,rgba}=decodePngToRgba(bytes);
        assert.equal(rgba[(width*(height/2)+width/2)*4],complete?45+i*37:45);
      }
      const draft=path.join(folder,'revision'),edited=[];
      await fs.mkdir(draft);
      await generatePartViews({folder:draft,part,refs:['source.png','design.png'],visual:{refs:[block]},
        previous,edit:{redrawViews:['left'],redrawBoxes:{left:[[.4,.4,.6,.6]]}},check(){},align,
        async generate(_,file) {
          const req=JSON.parse(await fs.readFile(file,'utf8'));
          edited.push(req.output);
          await paint(req,draft,true);
        }});
      assert.deepEqual(edited,complete?['raw-sheet.png']:['raw-sheet.png','raw-left.png']);
      for (const role of roles) {
        const bytes=await fs.readFile(path.join(draft,files[role]));
        if (role!=='left') assert.equal(sha256Hex(bytes),previous.resources[files[role]]);
        else {
          const {width,height,rgba}=decodePngToRgba(bytes);
          assert.equal(rgba[(width*(height/2)+width/2)*4],205);
          assert.equal(rgba[(width*(height/4)+width/2)*4],complete?82:45);
        }
      }
    }
  });
