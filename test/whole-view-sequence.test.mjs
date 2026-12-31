import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {wholeViewOrder as roles,productionBudget,estimateProduction} from '../public/production-budget.mjs';
import {digest,sha256Hex} from '../scripts/master-schema.mjs';
import {recordArtifact,artifactCheckpoint} from '../scripts/agent-artifacts.mjs';
import {decodePngToRgba,encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {prepareWorkerReferences,workerImageEffect,estimateWorkerJob,viewAuditPrompt} from '../scripts/agent-studio-workers.mjs';
import {applyWholeViewLocks,generateWholeViews,wholeInspector,wholeGatePassed,wholeRepairTarget,measureWhole,reviewedDraft,reviewedRedraw,planDepthRepair} from '../scripts/whole-view-sequence.mjs';
import {repairAspect} from '../scripts/whole-view-prompts.mjs';
import {createWorkerExecutor,validateWorkerCall} from '../server/server-agent-runtime.mjs';
import {automaticInstructions,createMasterController,reserveApiEffect} from '../server/server-master-controller.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {agentCommand} from '../scripts/blender-agent.mjs';

const png=encodeRgbaPng(4,4,Buffer.alloc(64,255));
const artwork={type:'image',mimeType:'image/png',data:png.toString('base64'),sha256:sha256Hex(png)};
const source={stage:'bom',dimensions:[3,2,1],parts:Array.from({length:15},(_,i)=>({
  id:'mount_'+i,name:'Tube '+i,description:'Cyan steel fitting '+i+' with two end openings. '+('bolt '.repeat(25)),
  surfaceType:'hard_surface',dimensions:[0.1,0.1,0.5],placement:{position:[i/10,-0.5,0.2]}}))};
const jobFor=(overrides={})=>({kind:'produce',stage:'whole_views',roles,epoch:0,jobId:uuid(),sourceId:uuid(),
  baseDigest:digest(source),...overrides});
const inputFor=job=>({kind:job.stage,roles:job.roles,brief:'Cyan steel. Neutral mid-grey background.',
  ...Object.fromEntries(job.roles.map(role=>[role,'composition_'+role]))});
const visual=prepareWorkerReferences({stage:'whole_views',source,primary:[artwork],upstream:[]});
const gateFor=keys=>({whole_views:true,closure_verified:true,closure_error_pct:1,needs_view_repair:false,
  trusted_geometry_views:keys,views:Object.fromEntries(keys.map(k=>[k,{geometry:'trusted'}]))});
const measure=async(_,frames)=>({images:Object.fromEntries(frames.map(p=>[p.role,p.file])),
  gate:gateFor(frames.map(p=>p.role))});
const defect={area:'alignment',issue:'[front] mount_14 above hinge',fix:'Lower mount_14 to Z=0.2.',severity:'major'};
async function tmp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-sequence-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
async function run(folder,job,options={}) {
  const requests=[],checked=[];
  await fs.writeFile(path.join(folder,'ref0.png'),options.original??png);
  const images=await generateWholeViews({job,folder,artwork:'ref0.png',visual,input:inputFor(job),check(){},measure,
    async generate(_,file) {
      const req=JSON.parse(await fs.readFile(file,'utf8'));
      for (const ref of req.references) await fs.access(path.join(folder,ref));
      requests.push(req);
      await fs.writeFile(path.join(folder,req.output),png,{flag:'wx'});
    },
    async inspect(role,frame,prior) {
      checked.push([role,frame.file,prior.map(p=>p.file)]);
      return options.reject?.(role,checked.length);
    },...options});
  return {requests,checked,images};
}

test('an architectural ticket uses its level layout before the first review and shares measured source colors',async t=>{
  const folder=await tmp(t),job=jobFor({architecturalElevation:true});
  const pixels=Buffer.alloc(128*128*4,255);
  for (let y=10;y<116;y++) for (let x=10;x<116;x++) pixels.set(x<104?[32,60,140]:[234,201,50],4*(128*y+x));
  const original=encodeRgbaPng(128,128,pixels);
  const primary=[{...artwork,sha256:sha256Hex(original),data:original.toString('base64')}];
  const fort={stage:'bom',dimensions:[20,20,18],parts:[
    {id:'base',name:'Ice base'},{id:'outer',name:'Fortress',description:'Main tower with radar wings, gate and corner towers.'}]};
  const guided=prepareWorkerReferences({stage:'whole_views',source:fort,primary,upstream:[]});
  const input={...inputFor(job),frontLayout:[{shape:'box',bounds:[0,.5,1,1],tone:3}]};
  validateWorkerCall(job,'worker_generate_views',input);
  assert.ok(guided.initialLayout.length>6);
  const {requests}=await run(folder,job,{input,visual:guided,original});
  assert.deepEqual(requests[0].references,['front-elevation.png','ref0.png']);
  assert.match(requests[0].prompt,/composition_front/);
  assert.match(requests[0].prompt,/any attached wing panels/);
  assert.deepEqual(await fs.readFile(path.join(folder,'front-elevation.png')),guided.initialGuide(input.frontLayout));
  assert.equal(requests.length,5);
  // The verified BOM identifies radar wings even if the builder's brief omits them.
  assert.equal(guided.coupledArray,true);
  for (const req of requests) {
    if (process.env.MG_AGENT_REAL==='1') assert.match(req.prompt,/Source sRGB samples.*#203C8C #EAC932/);
    if (req.output==='raw-right.png') assert.deepEqual(req.references,['profile-right.png','ref0.png','raw-front.png']);
    else if (req.output!=='raw-front.png') assert.deepEqual(req.references,['ref0.png','raw-front.png']);
  }
});

test('a panel assembly shares a reflected pose guide between profile cameras without using it as an output',async t=>{
  const folder=await tmp(t),job=jobFor({settings:{concurrency:4}});
  const input={...inputFor(job),brief:'塔顶雷达向上仰，两翼固定在同一转台。',topLayout:[{shape:'box',tone:3,bounds:[0,0,1,1]}],
    sourceDetail:{bounds:[.2,0,.8,.5],description:'雷达面板和后方独立桅杆'}};
  const pixels=Buffer.alloc(64,255);
  pixels.set([0,0,0,255],0);
  const requests=new Map();
  const {images}=await run(folder,job,{input,async generate(_,file) {
    const req=JSON.parse(await fs.readFile(file,'utf8'));
    for (const ref of req.references) await fs.access(path.join(folder,ref));
    requests.set(req.output,req);
    await fs.writeFile(path.join(folder,req.output),req.output==='raw-left.png'?encodeRgbaPng(4,4,pixels):png,{flag:'wx'});
  }});
  const right=requests.get('raw-right.png'),top=requests.get('raw-top.png');
  assert.equal(requests.size,5);
  assert.deepEqual(right.references,['profile-right.png','ref0.png','source-detail.png','raw-front.png']);
  assert.match(right.prompt,/TOP edge projects farther LEFT/);
  assert.match(requests.get('raw-left.png').prompt,/TOP edge projects farther RIGHT/);
  assert.deepEqual(top.references,['plan-top.png','ref0.png','raw-front.png']);
  assert.match(top.prompt,/Upright masts project to their caps/);
  const guide=decodePngToRgba(await fs.readFile(path.join(folder,right.references[0])));
  assert.equal(guide.rgba[12],0);
  assert.equal(guide.rgba[0],255);
  assert.equal(images.right,'raw-right.png');
  assert.equal(images.left,'raw-left.png');
  assert.ok(Object.values(images).every(name=>name.startsWith('raw-')));
});

test('original detail survives a camera reset, and plan and crop stay outside the measured images',async t=>{
  const folder=await tmp(t),job=jobFor(),input={...inputFor(job),
    sourceDetail:{bounds:[.25,0,.75,.5],description:'Blue hexagonal array with paired ribbed wings.'},
    topLayout:[{shape:'ellipse',tone:3,bounds:[0,0,1,1]}]};
  const {requests,images}=await run(folder,job,{input,reject:(role,n)=>n===1?
    [{role,area:'orientation',issue:'[front] [camera] tilted',fix:'Level the camera.'}]:null});
  assert.equal(requests.length,roles.length+1);
  assert.deepEqual(requests[1].references,['ref0.png','source-detail.png']);
  assert.doesNotMatch(requests[1].prompt,/composition_front/);
  for (const req of requests) {
    assert.match(req.prompt,/Blue hexagonal array with paired ribbed wings/);
    assert.ok(req.references.length<=4);
    if (req.output==='raw-top.png') {
      assert.deepEqual(req.references,['plan-top.png','ref0.png','source-detail.png','raw-front-v2.png']);
      assert.match(req.prompt,/90-degree overhead plan/);
      assert.match(req.prompt,/width and X positions only/);
    } else assert.ok(!req.references.includes('plan-top.png'));
  }
  assert.deepEqual(Object.keys(images),roles);
  assert.ok(Object.values(images).every(name=>name.startsWith('raw-')));
  assert.equal((await fs.readdir(folder)).filter(name=>name.startsWith('detail-')).length,0);
  const crop=decodePngToRgba(await fs.readFile(path.join(folder,'source-detail.png')));
  assert.equal(crop.width,512);
  const altered={...visual,refs:[{...artwork,sha256:sha256Hex(Buffer.from('other'))}]};
  await assert.rejects(run(await tmp(t),job,{input,visual:altered,generate:assert.fail}),{code:'ARTIFACT_CORRUPT'});
});

for (const area of ['camera','orientation','wing'])
test('an automatic assembly repair uses unchanged projection references and redraws a complete view: '+area,async t=>{
  const dir=await tmp(t),folder=path.join(dir,'retry');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(role=>[role,'old.png']))});
  const side=area==='wing',target=side?'left':'top';
  const job=jobFor({viewEdit:{redrawViews:[target]},auditRedraw:true,viewRepairs:[
    {role:target,area:side?'missing_views':'orientation',
      ...(area!=='camera' && {box:[.4,.2,.6,.35]}),
      issue:side?'[left] Missing near-side panel':area==='camera'?'[top] [camera] Facade':'[top] Mast shown in elevation',
      fix:side?'Restore near wing.':'Aim straight down.'}]});
  const input={...inputFor(job),brief:'Radar with two tilted wings.'};
  const {requests,images}=await run(folder,job,{previous,input});
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].references,side?['ref0.png','reuse-front.png','reuse-top.png','draft-left.png']:
    ['plan-top.png','ref0.png','reuse-front.png','reuse-left.png','reuse-right.png']);
  assert.match(requests[0].prompt,side?/\+X .* wing is nearest this camera/:/Upright masts project to their caps/);
  assert.match(requests[0].prompt,/Redraw this complete view/);
  assert.doesNotMatch(requests[0].prompt,/pixels inside|correction areas/);
  for (const role of roles) assert.equal(images[role],role===target?'raw-'+target+'.png':'reuse-'+role+'.png');
});

test('a rear feature missing from the plan uses the two named locked elevations and the complete draft',async t=>{
  const dir=await tmp(t),folder=path.join(dir,'retry');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(role=>[role,'old.png']))});
  const job=jobFor({viewEdit:{redrawViews:['top']},auditRedraw:true,viewRepairs:[
    {role:'top',area:'silhouette',issue:'[top] Missing rear corner.',fix:'Restore the mount using the back and right elevations.'}]});
  const {requests}=await run(folder,job,{previous});
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].references,['ref0.png','reuse-front.png','reuse-back.png','reuse-right.png','draft-top.png']);
  assert.match(requests[0].prompt,/Restore the mount/);
  assert.doesNotMatch(requests[0].prompt,/composition_top|pixels inside/);
});

test('whole builder schema and full BOM agree on CLI/API, including optional underside',async()=>{
  for(const keys of [roles,[...roles,'bottom']]) for(const track of ['cli','api']) {
    const job=jobFor({roles:keys}),input=inputFor(job);
    const w=createWorkerExecutor(job,{context:{brief:visual.guide,blocks:[artwork]},route:{track},produce:async()=>{}});
    const tool=w.tools[1],ctx=await w.execute({name:'worker_get_context',callId:uuid(),args:{include:['references']}});
    assert.ok(ctx.result.context.brief.includes('mount_14'));
    assert.equal(ctx.result.context.brief,visual.guide);
    assert.deepEqual(tool.inputSchema.properties.roles.items.enum,keys);
    for (const k of keys) assert.ok(tool.inputSchema.required.includes(k));
    validateWorkerCall(job,tool.name,input);
    assert.throws(()=>validateWorkerCall(job,tool.name,{...input,roles:keys.filter(k=>k!=='top')}));
    assert.throws(()=>validateWorkerCall(job,tool.name,{...input,top:' '}));
    assert.throws(()=>validateWorkerCall({...job,stage:'part_views'},tool.name,input));
    assert.equal(estimateProduction([job.stage],true,0,keys).images,keys.length);
  }
});

test('only the approved front and artwork are shared with independently generated views',async t=>{
  const folder=await tmp(t),job=jobFor({roles:[...roles,'bottom']});
  const {requests,checked,images}=await run(folder,job,{reject:(_,n)=>n===1?defect.fix:null});
  assert.deepEqual(checked,[['front','raw-front.png',[]],['front','raw-front-v2.png',[]]]);
  assert.deepEqual(requests[0].references,['ref0.png']);
  assert.deepEqual(requests[1].references,['ref0.png','raw-front.png']);
  assert.match(requests[1].prompt,/Edit Reference 2 as the working front view/);
  assert.ok(requests[1].prompt.includes(defect.fix));
  assert.deepEqual(Object.keys(images),job.roles);
  assert.equal(requests.length,job.roles.length+1);
  for (const role of job.roles.slice(1)) {
    const {references,prompt}=requests.find(r=>r.output==='raw-'+role+'.png');
    assert.deepEqual(references,['ref0.png','raw-front-v2.png']);
    assert.ok(prompt.includes('composition_'+role));
    assert.equal(prompt.match(/composition_/g).length,1);
    assert.ok(prompt.includes('mount_14') && prompt.includes('#FFFFFF'));
    assert.doesNotMatch(prompt,/mid-grey|previous draft/);
    assert.ok(!prompt.includes(defect.fix));
  }
});

test('a rejected global camera is redrawn from the artwork, including after a verified resume',async t=>{
  const folder=await tmp(t),job=jobFor();
  const camera={role:'front',area:'alignment',issue:'[front] [camera] High view of the courtyard.',
    fix:'Project the front wall at eye level.'};
  const {requests,checked}=await run(folder,job,{reject:(_,n)=>n===1?[camera]:null});
  assert.equal(checked.length,2);
  assert.deepEqual(requests[1].references,['ref0.png']);
  assert.match(requests[1].prompt,/equal Z share one image row/);
  assert.ok(requests[1].prompt.includes(camera.fix));
  assert.doesNotMatch(requests[1].prompt,/composition_front|previous draft|Edit Reference|High view/);
  for (const req of requests.slice(2)) assert.deepEqual(req.references,['ref0.png','raw-front-v2.png']);

  const id='refine-'+job.jobId,prev=path.join(folder,id),next=path.join(folder,'refine-'+uuid());
  await fs.mkdir(prev);
  await fs.mkdir(next);
  await fs.writeFile(path.join(prev,'raw-front.png'),png);
  const old={...camera,issue:'[front] Camera is pitched downward with perspective and tilted decks.'};
  const retry=await run(next,jobFor({viewRepairs:[old]}),{previous:{id,images:{},resources:{},
    repairBase:{role:'front',file:'raw-front.png',sha256:sha256Hex(png)}}});
  assert.deepEqual(retry.requests[0].references,['ref0.png']);
  assert.equal(retry.checked.length,1);
  assert.ok(retry.requests[0].prompt.includes(old.fix));
  assert.doesNotMatch(retry.requests[0].prompt,/composition_front|draft|pitched downward/);
});

test('a saved camera stall pins both reviews, then guides only the redrawn front',async t=>{
  const root=await tmp(t),workspaceKey='test',dir=path.join(root,'work','blender-agent',workspaceKey);
  const prior=jobFor({status:'failed',errorCode:'QUALITY_FAILED'}),{jobId,sourceId}=prior;
  const prev=path.join(dir,'refine-'+jobId),next=path.join(dir,'next');
  await fs.mkdir(prev,{recursive:true});
  await fs.mkdir(next);
  const inputDigest=digest('original'),state={workspaceKey,inputDigest,activeBomId:sourceId,
    operations:{a:{jobs:[prior]}},branches:{'root:whole_views':{jobIds:[jobId]}},externalEffects:{}};
  const backend=createMasterBackend({projectPath:path.join(root,'test.mgem')});
  const camera={role:'front',area:'alignment',issue:'[front] [camera] Rear towers elevated by camera pitch.',
    fix:'Align both rows of towers.'};
  const save=async(n,d)=>{
    const step='review-'+n,file=n===1?'raw-front.png':'raw-front-v2.png';
    const result={sourceId,file,role:'front',sha256:sha256Hex(png),passed:false,defects:[d]};
    await fs.writeFile(path.join(prev,file),png);
    await fs.writeFile(path.join(prev,step+'.json'),JSON.stringify(result));
    state.externalEffects[step]={jobId,inputDigest,step,sourceId,status:'settled',resultDigest:digest(result)};
  };
  await save(1,{...defect,role:'front',fix:'Keep the camera angle fixed and lower the hinge.'});
  await save(2,camera);
  const job=jobFor({sourceId});
  assert.equal((await reviewedDraft(dir,state,job)).frontCameraFailures,1);
  assert.equal(await backend.frontCameraRetry(state),false);
  await save(1,camera);
  assert.equal(await backend.frontCameraRetry(state),true);
  const previous=await reviewedDraft(dir,state,job);
  assert.equal(previous.frontCameraFailures,2);
  job.viewRepairs=previous.defects;
  const {requests,checked,images}=await run(next,job,{previous});
  assert.deepEqual(requests[0].references,['front-elevation.png','ref0.png']);
  assert.match(requests[0].prompt,/Reference 1 .*orthographic FRONT blockout/);
  assert.match(requests[0].prompt,/Reference 2 .*original artwork/);
  assert.doesNotMatch(requests[0].prompt,/previous draft|composition_front|Rear towers elevated/);
  assert.deepEqual(checked,[['front','raw-front.png',[]]]);
  assert.deepEqual(Object.keys(images),job.roles);
  for (const r of requests.slice(1)) assert.deepEqual(r.references,['ref0.png','raw-front.png']);
  await fs.writeFile(path.join(prev,'review-1.json'),'{}');
  assert.equal(await backend.frontCameraRetry(state),false);
  await assert.rejects(reviewedDraft(dir,state,job),{code:'AUDIT_INVALID'});
});

test('a camera veto on a guided enclosure cannot be accepted or deferred as a minor issue',async t=>{
  const dir=await tmp(t),folder=path.join(dir,'next');
  await fs.mkdir(folder);
  const camera={role:'front',area:'alignment',issue:'[front] [camera] Tilted.',fix:'Align the rows.'};
  const job=jobFor({viewRepairs:[camera],frontCameraRetry:true});
  const castle={stage:'bom',dimensions:[18,18,16],parts:[{id:'keep',name:'要塞',surfaceType:'hard_surface',
    description:'四角炮塔、大门、中央指挥塔。'+'高处俯视原画。'.repeat(40)}]};
  const previous={images:{},resources:{},frontCameraFailures:2};
  const input={...inputFor(job),frontLayout:[{shape:'ellipse',tone:2,bounds:[0,0,1,1]}]};
  const view=prepareWorkerReferences({stage:'whole_views',source:castle,primary:[artwork],upstream:[]});
  let reviews=0;
  const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke({blocks}) {
    assert.deepEqual(blocks.map(b=>b.sha256),[artwork.sha256,sha256Hex(png)]);
    return {response:JSON.stringify({role:'audit',recommendation:++reviews===1?'accept':'review',
      summary:'check tilt',defects:[{...camera,severity:'minor'}]})};
  }};
  const effect=async(step,upper,send)=>(await send()).value;
  const inspect=wholeInspector({job,taskId:uuid(),review,artwork,effect,source:castle,folder});
  await assert.rejects(run(folder,job,{visual:view,previous,input,inspect}),{code:'QUALITY_FAILED'});
  assert.equal(reviews,2);
  assert.ok(!(await fs.readdir(folder)).includes('raw-left.png'));
  const guides=[];
  for (const suffix of ['','-v2']) {
    const request=JSON.parse(await fs.readFile(path.join(folder,'image-front'+suffix+'.json')));
    assert.deepEqual(request.references,['front-elevation'+suffix+'.png','ref0.png']);
    assert.doesNotMatch(request.prompt,/高处俯视原画|composition_front|previous draft/);
    guides.push(sha256Hex(await fs.readFile(path.join(folder,request.references[0]))));
  }
  assert.notEqual(guides[0],guides[1]);
});

test('the front can defer only explicit minor questions to the full set',async t=>{
  for(const [area,severity,recommendation,ok] of [
    ['occlusion','minor','review',true],['alignment','minor','review',true],['color','minor','review',true],
    ['identity','minor','review',false],['occlusion','major','review',false],['alignment','major','accept',false],
    ['orientation','major','repair',false],['alignment','minor','repair',true],
    ['silhouette','minor','review',true],['scale','minor','review',true],['missing_views','minor','repair',false],
  ]) {
    const folder=await tmp(t),job=jobFor({viewRepairLimit:0});
    let measured=false;
    const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke({prompt}) {
      assert.match(prompt,/Defer uncertain occlusion/);
      return {response:JSON.stringify({role:'audit',recommendation,summary:'check profile',
        defects:[{area,severity,issue:'[front] Rear mount hidden.',fix:'Check in profile.'}]})};
    }};
    const effect=async(step,upper,send)=>(await send()).value;
    const inspect=wholeInspector({job,taskId:uuid(),review,artwork,effect,source,folder});
    const attempt=run(folder,job,{inspect,measure:async(...args)=>{measured=true;return measure(...args);}});
    if (ok) assert.equal((await attempt).requests.length,5);
    else {
      await assert.rejects(attempt,{code:'QUALITY_FAILED'});
      assert.ok(!(await fs.readdir(folder)).includes('raw-left.png'));
    }
    const report=JSON.parse(await fs.readFile(path.join(folder,'review-1.json')));
    assert.equal(!!report.deferred,ok);
    assert.equal(report.passed,ok);
    assert.equal(measured,ok);
  }
});

test('front approval gates concurrent requests and completion order does not affect output order',{timeout:6000},async t=>{
  for (const limit of [1,2,4]) {
    const folder=await tmp(t),job=jobFor({viewConcurrency:limit});
    let approved=false,active=0,peak=0;
    const busy=new Set();
    const barrier=Promise.withResolvers();
    const {images}=await run(folder,job,{
      inspect:async role=>{assert.equal(role,'front');approved=true;},
      async generate(_,file,slot) {
        const r=JSON.parse(await fs.readFile(file));
        assert.ok(Number.isInteger(slot) && slot>=0 && slot<limit && !busy.has(slot));
        busy.add(slot);
        if (r.output!=='raw-front.png') {
          assert.ok(approved);
          assert.deepEqual(r.references,['ref0.png','raw-front.png']);
          peak=Math.max(peak,++active);
          if (active===limit) barrier.resolve();
          await barrier.promise;
          if (r.output==='raw-left.png') await new Promise(resolve=>setTimeout(resolve,20));
          active--;
        } else assert.ok(!approved);
        await fs.writeFile(path.join(folder,r.output),png);
        busy.delete(slot);
      }});
    assert.equal(peak,limit);
    assert.deepEqual(Object.keys(images),roles);
  }
});

for (const code of ['PROVIDER_UNAVAILABLE','BUDGET_EXHAUSTED']) test(
  'parallel failure drains late images and resumes only the missing direction: '+code,{timeout:6000},async t=>{
    const dir=await tmp(t),job=jobFor({viewConcurrency:4}),folder=path.join(dir,'refine-'+job.jobId);
    await fs.mkdir(folder);
    const state={inputDigest:digest('source'),branches:{'root:whole_views':{jobIds:[job.jobId]}},
      operations:{op:{jobs:[{...job,status:'failed',errorCode:code}]}},externalEffects:{}};
    const effect=async(step,upper,send)=>{
      const {value}=await send();
      state.externalEffects[step]={step,jobId:job.jobId,status:'settled',sourceId:job.sourceId,
        inputDigest:state.inputDigest,resultDigest:digest(value)};
      return value;
    };
    const ready=Promise.withResolvers();
    let started=0;
    await assert.rejects(run(folder,job,{effect,async generate(_,file) {
      const {output}=JSON.parse(await fs.readFile(file));
      if (output!=='raw-front.png') {
        if (++started===4) ready.resolve();
        await ready.promise;
        if (output==='raw-top.png') throw Object.assign(Error(code),{code});
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      await fs.writeFile(path.join(folder,output),png);
    }}),{code});
    const next=jobFor({sourceId:job.sourceId}),draft=await reviewedDraft(dir,state,next);
    assert.deepEqual(Object.keys(draft.images),['front','left','back','right']);
    const after=path.join(dir,'refine-'+next.jobId);
    await fs.mkdir(after);
    const {requests,checked,images}=await run(after,next,{previous:draft});
    assert.deepEqual(checked,[]);
    assert.deepEqual(requests.map(r=>r.output),['raw-top.png']);
    assert.deepEqual(requests[0].references,['ref0.png','reuse-front.png']);
    assert.deepEqual(Object.keys(images),roles);
  });

test('right and bottom edits use the two anchors and their own draft only',async t=>{
  for (const target of ['right','bottom']) {
    const folder=await tmp(t),job=jobFor({roles:[...roles,'bottom']});
    const {requests,images}=await run(folder,job,{measure:async(dir,frames,n)=>{
      const result=await measure(dir,frames);
      if (!n) Object.assign(result.gate,{needs_view_repair:true,repair_views:[target],
        repair_notes:{[target]:'Face the sensor forward.'}});
      return result;
    }});
    const base='raw-'+target+'.png',repaired='raw-'+target+'-v2.png';
    const edit=requests.find(r=>r.output===repaired);
    assert.deepEqual(edit.references,['ref0.png','raw-front.png',base]);
    assert.match(edit.prompt,/Edit Reference 3/);
    assert.match(edit.prompt,/Reference 3 .*previous draft/);
    assert.match(edit.prompt,/Face the sensor forward/);
    assert.equal(images[target],repaired);
    assert.equal(requests.filter(r=>r.references.includes(base)).length,1);
  }
});

test('measured pairs repair the outlier against the approved dimensions and never promote a rejected set',()=>{
  const note='front: change foreground width/height from 1.252 to 1.423 to match back. Keep the camera orthographic.';
  const gate={...gateFor(roles),needs_view_repair:true,repair_views:['front'],repair_notes:{front:note}};
  gate.views.front={aspect:1.252,geometry:'rejected',reason:'aspect_conflict'};
  gate.views.back.aspect=1.423;
  const before=structuredClone(gate);
  const fix=wholeRepairTarget(gate,roles,[.8,.4,.64]);
  assert.equal(fix.role,'back');
  assert.equal(fix.reason,'aspect_conflict');
  assert.match(fix.note,/from 1\.423 to 1\.252/);
  for (const tag of ['','[problem geometry-aspect-conflict] ','[problem geometry-orthographic-closure-conflict] ']) {
    assert.equal(repairAspect('back',[{role:'back',issue:'[back] '+tag+'Geometry check failed.',fix:fix.note}]),1.252);
  }
  assert.deepEqual(wholeRepairTarget(gate,roles),{role:'front',note,reason:'aspect_conflict'});
  assert.deepEqual(wholeRepairTarget(gate,roles,[1.423,1,1]),{role:'front',note,reason:'aspect_conflict'});
  assert.equal(wholeGatePassed(gate,roles),false);
  assert.deepEqual(gate,before);
});

test('measured closure errors use a new, dimensioned projection without stretching a rejected draft',async t=>{
  const folder=await tmp(t),job=jobFor();
  const note='top: change foreground width/depth from 2.190 to 1.927. Match front width X and left depth Y, front at bottom.';
  const {requests,images}=await run(folder,job,{async measure(dir,frames,n) {
    const result=await measure(dir,frames);
    if (!n) Object.assign(result.gate,{needs_view_repair:true,repair_views:['top'],repair_notes:{top:note}});
    return result;
  }});
  const req=requests.at(-1);
  assert.deepEqual(req.references,['aspect-top-v2.png','ref0.png','raw-front.png']);
  assert.match(req.prompt,/Foreground width \/ height 1\.927/);
  assert.doesNotMatch(req.prompt,/previous draft|Foreground width \/ height 1\.500/);
  assert.equal(images.top,req.output);
  assert.equal(requests.length,roles.length+1);
  const {width,rgba}=decodePngToRgba(await fs.readFile(path.join(folder,req.references[0])));
  let x0=width,x1=0,y0=width,y1=0;
  for (let i=0;i<rgba.length;i+=4) if (rgba[i]<240) {
    const x=i/4%width,y=Math.floor(i/4/width);
    x0=Math.min(x,x0);x1=Math.max(x,x1);y0=Math.min(y,y0);y1=Math.max(y,y1);
  }
  assert.ok(Math.abs((x1-x0+1)/(y1-y0+1)-1.927)<.01);
});

for (const reason of ['orthographic_closure_conflict','top_orientation_wrong','missing_target'])
test('legacy plan veto remeasures the pinned draft and never edits a rejected camera: '+reason,async t=>{
  const dir=await tmp(t),folder=path.join(dir,'retry');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(role=>[role,'old.png']))});
  const draft={id:previous.id,images:{...previous.images},resources:previous.resources,frontChecked:true,
    repairBase:{role:'top',file:previous.images.top,sha256:sha256Hex(png)}};
  delete draft.images.top;
  const job=jobFor({viewRepairs:[{role:'top',area:'alignment',
    issue:'[top] [problem geometry-top-orientation-wrong] Geometry check failed.',
    fix:'top: Look straight down from +Z. Put front (-Y) at bottom and +X at right.'}]});
  const input={...inputFor(job),topLayout:[{shape:'ellipse',bounds:[.1,0,.9,1],tone:3}]};
  const passes=[];
  const {requests,images,checked}=await run(folder,job,{previous:draft,input,async measure(dir,frames,pass) {
    passes.push(pass);
    const result=await measure(dir,frames);
    if (pass==='source') {
      assert.equal(result.images.top,'draft-top.png');
      if (reason==='missing_target') return result;
      const {gate}=result;
      gate.views.front.aspect=2.16;
      gate.views.left.aspect=1.939;
      gate.views.top={geometry:'rejected',reason,aspect:.897};
      gate.repair_views=['top'];
      gate.repair_notes={top:reason==='top_orientation_wrong'?job.viewRepairs[0].fix:
        'top: change foreground width/depth from 0.897 to 1.114. Match front width X and left depth Y, front at bottom.'};
    } else assert.equal(result.images.top,'raw-top.png');
    return result;
  }});
  assert.deepEqual(passes,['source',0]);
  assert.deepEqual(checked,[]);
  assert.equal(requests.length,1);
  const [req]=requests;
  assert.equal(req.references[0],'plan-top.png');
  assert.ok(!req.references.includes('draft-top.png'));
  assert.doesNotMatch(req.prompt,/previous draft/);
  if (reason!=='missing_target') {
    assert.match(req.prompt,/Foreground width \/ height 1\.114/);
    assert.ok(req.references.includes('reuse-left.png'));
  }
  for (const role of roles) assert.equal(images[role],role==='top'?'raw-top.png':'reuse-'+role+'.png');
});

test('geometry veto repairs the named baseline and rechecks every descendant without repainting them',async t=>{
  const folder=await tmp(t),job=jobFor();
  const sets=[];
  const {requests,checked}=await run(folder,job,{measure:async (dir,frames,n)=>{
    sets.push(frames.map(frame=>frame.file));
    const r=await measure(dir,frames);
    if (!n) Object.assign(r.gate,{needs_view_repair:true,repair_views:['left'],repair_notes:{left:'Shorten depth from 2.8 to 2.'}});
    return r;
  }});
  assert.deepEqual(checked.map(row=>row[0]),['front']);
  assert.equal(requests.length,6);
  assert.match(requests.at(-1).prompt,/Shorten depth/);
  assert.deepEqual(requests.at(-1).references,['ref0.png','raw-front.png','raw-left.png']);
  assert.deepEqual(sets[1],['raw-front.png','raw-left-v2.png','raw-top.png','raw-back.png','raw-right.png']);
  const gate=gateFor(roles);
  assert.equal(wholeGatePassed({...gate,closure_error_pct:12.99},roles),false);
  const ambiguous={...gate,plan_orientation_review:true,closure_error_pct:12.99};
  assert.equal(wholeGatePassed(ambiguous,roles),true);
  for(const overrides of [{closure_error_pct:16.01},{blocked:true},{closure_verified:false},{needs_view_repair:true}])
    assert.equal(wholeGatePassed({...ambiguous,...overrides},roles),false);
  for(const overrides of [{closure_error_pct:null},{closure_verified:false},{trusted_geometry_views:roles.slice(1)},
    {needs_view_repair:true},{views:{}},{closure_error_pct:25}])
    assert.equal(wholeGatePassed({...gate,geometry_ceiling:100,...overrides},roles),false);
  assert.match(viewAuditPrompt({stage:'whole_views',images:gate.views},1,true,source,gate),/internal drift.+outlines/);
});

test('only the vetoed view is generated from a verified prior checkpoint, with targeted evidence',async t=>{
  const dir=await tmp(t),job=jobFor({viewRepairs:[{...defect,role:'back',issue:'[back] mount_14 above hinge'}]});
  const folder=path.join(dir,'refine-'+job.jobId);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const manifest={stage:'whole_views',wholeViewProtocol:1,images:Object.fromEntries(roles.map(k=>[k,'old.png']))};
  const {top,...four}=manifest.images;
  await assert.rejects(recordArtifact(dir,uuid(),{...manifest,images:four}),/whole view set/);
  const receipt=await recordArtifact(dir,uuid(),manifest),previous=await artifactCheckpoint(dir,receipt.id);
  assert.equal(previous.wholeViewProtocol,1);
  const {requests,checked}=await run(folder,job,{previous});
  assert.equal(requests.length,1);
  assert.equal(requests[0].output,'raw-back.png');
  assert.deepEqual(requests[0].references,['ref0.png','reuse-front.png','draft-back.png']);
  assert.ok(requests[0].prompt.includes(defect.fix));
  assert.deepEqual(checked.map(r=>r[0]),['front']);
});

test('whole-view boxes survive re-alignment and only the locked front guides other views',async t=>{
  const dir=await tmp(t),folder=path.join(dir,'next');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(k=>[k,'old.png']))});
  const viewEdit={redrawViews:['front','back'],redrawBoxes:{front:[[0,0,.5,.5]],back:[[.5,.5,1,1]]}};
  const job=jobFor({viewEdit,strategy:'Correct the hinge.'}),requests=[];
  const proposal=encodeRgbaPng(4,4,Buffer.alloc(64,73));
  const align=async(folder,frames,prefix)=>{
    const images={};
    for (const {role} of frames) {
      images[role]=prefix+'-'+role+'.png';
      await fs.writeFile(path.join(folder,images[role]),proposal);
    }
    return images;
  };
  const pixels=async file=>decodePngToRgba(await fs.readFile(path.join(folder,file))).rgba;
  const {images}=await run(folder,job,{previous,align,
    async generate(_,file) {
      const request=JSON.parse(await fs.readFile(file,'utf8'));
      requests.push(request);
      await fs.writeFile(path.join(folder,request.output),proposal);
    },
    async inspect(role,frame) {
      assert.equal(role,'front');
      const rgba=await pixels(frame.file);
      assert.equal(rgba[0],73);
      assert.equal(rgba[63],255);
    },
    async measure(folder,frames) {
      const aligned=await align(folder,frames,'final');
      return {images:await applyWholeViewLocks(folder,frames,aligned),gate:gateFor(roles)};
    }});
  assert.equal(requests.length,2);
  assert.ok(requests[0].prompt.includes('[[0,0,0.5,0.5]]'));
  assert.deepEqual(requests[1].references,['ref0.png','visible-'+images.front,'draft-back.png']);
  assert.deepEqual([...(await pixels(requests[1].references[1])).slice(0,4)],[203,203,203,255]);
  assert.deepEqual([...(await pixels(images.front)).slice(0,4)],[73,73,73,73]);
  for (const role of ['left','top','right']) assert.deepEqual(await fs.readFile(path.join(folder,images[role])),png);
  const back=await pixels(images.back);
  assert.equal(back[0],255);
  assert.equal(back[63],73);
  const prior={...job,status:'failed',errorCode:'QUALITY_FAILED'};
  const state={branches:{'root:whole_views':{jobIds:[job.jobId]}},operations:{attempt:{jobs:[prior]}}};
  assert.equal(await reviewedDraft(dir,state,job),undefined);
});

test('automatic repairs with older boxed tickets take complete aligned views on every pass',async t=>{
  const dir=await tmp(t),folder=path.join(dir,'next');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(role=>[role,'old.png']))});
  const viewEdit={redrawViews:['left','top'],redrawBoxes:{left:[[0,0,.5,.5]]}};
  const passes=[];
  const {requests,images}=await run(folder,jobFor({viewEdit,auditRedraw:true}),{previous,
    async measure(folder,frames,pass) {
      const aligned=Object.fromEntries(frames.map(f=>[f.role,f.file]));
      aligned.left=(pass?'aligned-repair':'aligned')+'-left.png';
      await fs.writeFile(path.join(folder,aligned.left),encodeRgbaPng(4,4,Buffer.alloc(64,41+pass)));
      const images=await applyWholeViewLocks(folder,frames,aligned);
      passes.push(images.left);
      return {images,gate:pass?gateFor(roles):{repair_views:['top'],repair_notes:{top:'Correct the top tilt.'}}};
    }});
  assert.deepEqual(requests.map(r=>r.output).sort(),['raw-left.png','raw-top-v2.png','raw-top.png']);
  for (const request of requests) {
    assert.match(request.prompt,/Redraw this complete view/);
    assert.doesNotMatch(request.prompt,/pixels inside|correction areas|\[0,0,0\.5,0\.5\]/);
  }
  assert.deepEqual(viewEdit.redrawBoxes.left,[[0,0,.5,.5]]);
  for (const role of ['front','back','right']) {
    assert.equal(images[role],'reuse-'+role+'.png');
    assert.deepEqual(await fs.readFile(path.join(folder,images[role])),png);
  }
  assert.equal(passes.length,2);
  assert.notEqual(passes[0],passes[1]);
  assert.equal(images.left,passes[1]);
  for (const [i,file] of passes.entries()) {
    assert.deepEqual(await fs.readFile(path.join(folder,file)),encodeRgbaPng(4,4,Buffer.alloc(64,41+i)));
  }
});

test('a scale veto reuses a clean front preview and guides only approved full-frame redraws',async t=>{
  const dir=await tmp(t),pixels=Buffer.alloc(64,255);
  pixels.set([232,141,32,0]);
  const old=encodeRgbaPng(4,4,pixels);
  await fs.writeFile(path.join(dir,'old.png'),old);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(k=>[k,'old.png']))});
  for (const mode of ['audit','last','manual','local','other']) {
    const folder=path.join(dir,mode);
    await fs.mkdir(folder);
    const box=[0,0,.5,.5];
    const viewEdit={redrawViews:['top'],...(mode==='local' && {redrawBoxes:{top:[box]}})};
    const job=jobFor({viewEdit,auditRedraw:mode!=='manual',viewRepairLimit:mode==='last'?0:1,
      viewRepairs:[{role:'top',area:'scale',issue:'[top] footprint mismatch',fix:'Match the approved plan.',
        ...(mode==='local' && {box})}]});
    let checked=0,measured=0;
    const sent=[];
    const trial=run(folder,job,{previous,
      async inspect(role,frame) {
        assert.equal(role,'front');
        assert.equal(frame.sha256,sha256Hex(old));
        assert.deepEqual(await fs.readFile(path.join(folder,frame.file)),old);
        assert.deepEqual([...decodePngToRgba(Buffer.from(frame.block.data,'base64')).rgba.slice(0,4)],[255,255,255,255]);
        checked++;
      },
      async generate(_,file) {
        const request=JSON.parse(await fs.readFile(file,'utf8'));
        sent.push(request);
        for (const name of request.references) await fs.access(path.join(folder,name));
        await fs.writeFile(path.join(folder,request.output),png);
      },
      async measure(_,frames) {
        const role=mode==='other'?'left':'top';
        if (!measured++) return {gate:{repair_views:[role],repair_notes:{
          [role]:role+': change foreground width/depth from 2.400 to 1.500.'}}};
        return measure(folder,frames);
      }});
    const full=mode==='audit'||mode==='local';
    if (full) await trial;
    else await assert.rejects(trial,{code:'QUALITY_FAILED'});
    assert.equal(checked,1);
    assert.equal(sent.length,full?2:1,mode);
    if (mode==='local')
      assert.deepEqual(sent[0].references,['ref0.png','visible-reuse-front.png','visible-reuse-left.png','visible-reuse-right.png','visible-draft-top.png']);
    else if (mode==='manual')
      assert.deepEqual(sent[0].references,['ref0.png','visible-reuse-front.png','visible-draft-top.png']);
    else {
      assert.deepEqual(sent[0].references,['aspect-top.png','ref0.png','visible-reuse-front.png']);
      assert.match(sent[0].prompt,/Foreground width \/ height 1\.500/);
    }
    assert.deepEqual(await fs.readFile(path.join(folder,'reuse-front.png')),old);
  }
});

test('a scoped edit cannot expand to an unselected face after local geometry rejection',async t=>{
  const dir=await tmp(t),folder=path.join(dir,'next');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(k=>[k,'old.png']))});
  let generated=0;
  await assert.rejects(run(folder,jobFor({viewEdit:{redrawViews:['back']}}),{previous,
    async generate(_,file) {
      const {output}=JSON.parse(await fs.readFile(file,'utf8'));
      generated++;
      assert.equal(output,'raw-back.png');
      await fs.writeFile(path.join(folder,output),png);
    },
    async measure(){return {gate:{repair_views:['left'],repair_notes:{left:'fix tilt'}}};}
  }),{code:'QUALITY_FAILED'});
  assert.equal(generated,1);
});

test('a geometry conflict outside automatic redraw scope reuses the measured set and sends only the new direction',async t=>{
  const dir=await tmp(t);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(k=>[k,'old.png']))});
  const job=jobFor({reuseViews:{id:previous.id,digest:digest(previous)},viewEdit:{redrawViews:['front','left','back']},
    auditRedraw:true,viewRepairLimit:0});
  const folder=path.join(dir,'refine-'+job.jobId);
  await fs.mkdir(folder);
  let row;
  await assert.rejects(run(folder,job,{previous,measure:async(dir,frames)=>{
    const result=await measure(dir,frames);
    Object.assign(result.gate,{needs_view_repair:true,repair_views:['top'],repair_notes:{top:'check closure'}});
    return result;
  },async effect(step,upper,send){
    assert.equal(step,'view-geometry');
    row=(await send()).value;
  }}),{code:'QUALITY_FAILED'});
  assert.equal(row.role,'top');
  const key='root:whole_views',inputDigest=digest('workspace');
  const s={inputDigest,bindings:{[key]:previous.id},branches:{[key]:{jobIds:[job.jobId]}},
    operations:{one:{jobs:[{...job,status:'failed',errorCode:'QUALITY_FAILED'}]}},
    externalEffects:{e:{jobId:job.jobId,inputDigest,step:'view-geometry',sourceId:job.sourceId,
      status:'settled',repairSet:true,resultDigest:digest(row),rejection:{view:'top'}}}};
  const next={...job,jobId:uuid(),viewEdit:{redrawViews:['top']}};
  const set=await reviewedRedraw(dir,s,next);
  const retry=path.join(dir,'refine-'+next.jobId);
  await fs.mkdir(retry);
  const result=await run(retry,{...next,measuredSet:set,viewRepairs:set.defects},{previous:set});
  assert.deepEqual(result.requests.map(r=>r.output),['raw-top.png']);
  assert.equal(await reviewedRedraw(dir,{...s,stageEdits:{[key]:{}}},next),undefined);
  await fs.writeFile(path.join(folder,'measured-set.json'),'{}');
  await assert.rejects(reviewedRedraw(dir,s,next),{code:'AUDIT_INVALID'});
});

test('front inspection veto keeps the measured siblings and rejects mismatched review evidence',async t=>{
  const dir=await tmp(t),key='root:whole_views',inputDigest=digest('live');
  const previous={id:uuid(),stage:'whole_views',images:{},resources:{}};
  const base={id:uuid(),digest:digest('base')};
  const measured=jobFor({auditRedraw:true,reuseViews:base,viewEdit:{redrawViews:['back']},
    status:'failed',errorCode:'QUALITY_FAILED'});
  const sourceId=measured.sourceId;
  const folder=path.join(dir,'refine-'+measured.jobId);
  await fs.mkdir(folder);
  for (const k of roles) {
    const file=previous.images[k]='measured-'+k+'.png';
    previous.resources[file]=sha256Hex(png);
    await fs.writeFile(path.join(folder,file),png);
  }
  const row={sourceId,role:'front',passed:false,base,images:previous.images,resources:previous.resources,
    defects:[{role:'front',area:'alignment',issue:'geometry'}]};
  await fs.writeFile(path.join(folder,'measured-set.json'),JSON.stringify(row));
  const settled={inputDigest,status:'settled',sourceId,rejection:{view:'front'}};
  const s={inputDigest,bindings:{[key]:base.id},branches:{[key]:{jobIds:[measured.jobId]}},
    operations:{a:{jobs:[measured]}},externalEffects:{a:{...settled,jobId:measured.jobId,step:'view-geometry',
      repairSet:true,resultDigest:digest(row)}}};
  const next=jobFor({auditRedraw:true,reuseViews:base,sourceId,viewEdit:{redrawViews:['front']}});
  const first=await reviewedRedraw(dir,s,next);
  const veto={sourceId,role:'front',passed:false,defects:[{...defect,role:'front'}]};
  const failed={...measured,jobId:uuid(),viewEdit:next.viewEdit,measuredSet:first};
  s.branches[key].jobIds.push(failed.jobId);
  s.operations.b={jobs:[failed]};
  s.externalEffects.b={...settled,jobId:failed.jobId,step:'review-1',resultDigest:digest(veto)};
  const front=path.join(dir,'refine-'+failed.jobId);
  await fs.mkdir(front);
  await fs.writeFile(path.join(front,'review-1.json'),JSON.stringify(veto));
  const set=await reviewedRedraw(dir,s,next);
  assert.equal(set.id,first.id);
  assert.deepEqual(set.defects,veto.defects);
  const retry=path.join(dir,'refine-'+next.jobId);
  await fs.mkdir(retry);
  const result=await run(retry,{...next,measuredSet:set,viewRepairs:set.defects},{previous:set});
  assert.deepEqual(result.requests.map(r=>r.output),['raw-front.png']);
  s.externalEffects.b.resultDigest=digest('changed');
  await assert.rejects(reviewedRedraw(dir,s,next),{code:'AUDIT_INVALID'});
});

test('automatic geometry failures report only stable reason codes to the scheduler',async t=>{
  const dir=await tmp(t);
  await fs.writeFile(path.join(dir,'old.png'),png);
  const previous=await recordArtifact(dir,uuid(),{stage:'whole_views',wholeViewProtocol:1,
    images:Object.fromEntries(roles.map(k=>[k,'old.png']))});
  for (const [reason,tag] of [['top_oblique_perspective','top-oblique-perspective'],['private text','unknown']]) {
    const folder=path.join(dir,tag);
    await fs.mkdir(folder);
    const job=jobFor({viewEdit:{redrawViews:['top']},auditRedraw:true,viewRepairLimit:0});
    const gate={...gateFor(roles),needs_view_repair:true,repair_views:['top'],repair_notes:{top:'private repair note'}};
    gate.views.top={geometry:'rejected',reason};
    let report;
    await assert.rejects(run(folder,job,{previous,measure:async()=>({gate}),async effect(step,upper,send){
      assert.equal(step,'view-geometry');
      report=(await send()).value;
      return report;
    }}),{code:'QUALITY_FAILED'});
    assert.deepEqual(report.defects,[{role:'top',area:'alignment',issue:'[top] [problem geometry-'+tag+'] Geometry check failed.'}]);
    assert.doesNotMatch(JSON.stringify(report),/private/);
  }
});

for (const mode of ['limited','progress','stall','alternating','cause'])
test('local geometry retries distinguish repeated defects from new directions: '+mode,async t=>{
  const continuous=mode!=='limited';
  const rejected=mode==='progress'?['left','top']:mode==='alternating'?['left','top','back']:Array(mode==='cause'?3:5).fill('left');
  const projectDir=await tmp(t),ctx={taskId:uuid(),projectId:'local',role:'scheduler',epoch:0};
  const budget=productionBudget({jobs:20,minutes:30,usd:0,tripo:0});
  const attempts=[],prompts=[],seq=[];
  const c=createMasterController({...ctx,projectDir,track:'cli',continuous,budget,settings:{maxIterations:2},
    policy:{autoAdvance:true},checkDispatch(){},estimateJob:j=>estimateWorkerJob(j,{},'cli'),
    async beforeClaim(s,job){
      if (job.kind!=='produce') return;
      const previous=await reviewedDraft(projectDir,s,job);
      if (previous) {
        job.reviewedDraft=previous;
        job.viewRepairs=previous.defects;
      }
    },
    executors:{async produce(job,{effect}){
      assert.equal(job.viewRepairLimit,0);
      attempts.push(job.jobId);
      const folder=path.join(projectDir,'refine-'+job.jobId);
      await fs.mkdir(folder);
      const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke(req){
        assert.equal(req.blocks.length,2);
        seq.push(req.blocks.length);
        return {response:JSON.stringify({role:'audit',summary:'checked',recommendation:'accept',defects:[]})};
      }};
      const inspect=wholeInspector({job,taskId:ctx.taskId,review,artwork,effect,source,folder});
      const {requests}=await run(folder,job,{inspect,effect,previous:job.reviewedDraft,measure:async(dir,frames)=>{
        const result=await measure(dir,frames),role=rejected[attempts.length-1];
        if (role) Object.assign(result.gate,{needs_view_repair:true,repair_views:[role],
          repair_notes:{[role]:'Level the '+role+' camera.'}});
        if (role && mode==='cause')
          result.gate.views[role].reason=['aspect_conflict','visual_hull_conflict','side_orientation_suspect'][attempts.length-1];
        return result;
      }});
      prompts.push(...requests);
      return {ok:true,head:{id:uuid(),stage:job.stage,digest:digest(job.jobId),passed:false},missingAudit:true};
    },audit_only:job=>({ok:true,head:{id:job.sourceId,stage:job.stage,passed:true,digest:digest(attempts.at(-1))},
      views:roles.map(role=>({role}))})}});
  const call=(action,args,extra={})=>c.handle({...ctx,turnId:uuid(),trusted:true,source:'ui'},
    {v:1,projectId:ctx.projectId,taskId:ctx.taskId,action,args,...extra});
  const plan=await call('plan',{goal:'Assembly',wholeViews:'required',target:'whole_views',intent:'production',
    proposedBom:{parts:source.parts},budget,bomConfirmation:'auto'},{expectedRevision:0,idempotencyKey:uuid()});
  assert.ok(plan.ok,JSON.stringify(plan.error));
  const s=await c.wake({},{maxTurns:0});
  if (mode==='stall') {
    assert.equal(s.state,'PAUSED');
    assert.deepEqual(s.pendingReasons,['QUALITY_FAILED','NO_PROGRESS']);
    assert.equal(s.meter.used.jobs,3);
    assert.deepEqual(s.reservations,{});
    assert.equal(s.meter.continuous,true);
    assert.equal((await c.recover()).state,'PAUSED');
    assert.equal((await c.wake({},{maxTurns:0})).state,'PAUSED');
    assert.equal(attempts.length,3);
    const {data}=await call('status',{});
    assert.deepEqual(data.productionProgress.draftStall,{view:'left',issues:['alignment'],attempts:3});
    assert.ok(data.resumeGate);
    assert.equal(s.meter.used.decisionTurns,0);
    assert.equal(s.meter.used.attempts['root:whole_views'],3);
    assert.equal(prompts.length,0);
    return;
  }
  assert.equal(s.meter.used.decisionTurns,0);
  assert.equal(attempts.length,continuous?rejected.length+1:2,JSON.stringify(s.pendingReasons));
  assert.deepEqual(s.reservations,{});
  if (!continuous) {
    const {data}=await call('status',{});
    assert.equal(data.state,'PAUSED');
    assert.equal(data.resumeGate,null);
    assert.equal(data.budgetIssue,'stage');
    assert.deepEqual(data.stageBudget,{stage:'whole_views',kind:'produce',partId:null,used:2,limit:2,
      lastError:'QUALITY_FAILED',view:'left',area:'alignment'});
    assert.deepEqual(automaticInstructions({...s,pauseMode:null}).reviewIssues,
      [{jobId:attempts.at(-1),stage:'whole_views',partId:null,view:'left',issues:['alignment']}]);
    assert.equal(s.meter.used.jobs,2);
    assert.equal(prompts.length,0);
    return;
  }
  assert.equal(s.pendingDecision?.kind,'WHOLE_VIEWS_READY');
  assert.equal(s.meter.used.attempts['root:whole_views:audit'],1);
  assert.deepEqual(seq,[2]);
  assert.equal(prompts[0].output,'raw-'+rejected.at(-1)+'.png');
  assert.ok(prompts[0].prompt.includes('Level the '+rejected.at(-1)+' camera'));
  assert.doesNotMatch(prompts[0].prompt,/private error text/);
});

test('a repeated defect stops before any downstream generation',async t=>{
  for (const limit of [0,1]) {
    const folder=await tmp(t);
    await assert.rejects(run(folder,jobFor({viewRepairLimit:limit}),{reject:()=>defect.fix}),{code:'QUALITY_FAILED'});
    const files=await fs.readdir(folder);
    assert.equal(files.filter(f=>f.startsWith('image-')).length,1+limit);
    assert.ok(!files.includes('raw-left.png'));
  }
});

test('a resumed partial job rechecks only ledger-pinned pixels and carries the failed view correction',async t=>{
  const dir=await tmp(t),job=jobFor({viewRepairLimit:0}),folder=path.join(dir,'refine-'+job.jobId);
  await fs.mkdir(folder);
  const state={inputDigest:digest('source'),branches:{'root:whole_views':{jobIds:[job.jobId]}},
    operations:{op:{jobs:[{...job,status:'failed',errorCode:'QUALITY_FAILED'}]}},externalEffects:{}};
  const effect=async(step,upper,send)=>{
    const {value}=await send();
    state.externalEffects[step]={step,jobId:job.jobId,status:'settled',sourceId:job.sourceId,inputDigest:state.inputDigest,resultDigest:digest(value)};
    return value;
  };
  const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke() {
    return {response:JSON.stringify({role:'audit',recommendation:'accept',defects:[]})};
  }};
  const inspect=wholeInspector({job,taskId:uuid(),review,artwork,effect,source,folder});
  await assert.rejects(run(folder,job,{inspect,effect,measure:async()=>({gate:{
    needs_view_repair:true,repair_views:['top'],repair_notes:{top:'Centre mount_14 at X=0.'}}})}),{code:'QUALITY_FAILED'});
  // Export operations have no jobs. An approval stopped before dispatch
  // must not hide the last pinned report either.
  const skipped=uuid();
  state.operations.export={exportId:uuid(),state:'succeeded'};
  state.operations.approval={jobs:[{jobId:skipped,attemptReleased:true}]};
  state.branches['root:whole_views'].jobIds.push(skipped);
  assert.equal(await reviewedDraft(dir,state,jobFor()),undefined);
  const next=jobFor({sourceId:job.sourceId}),draft=await reviewedDraft(dir,state,next);
  assert.deepEqual(Object.keys(draft.images),['front','left','back','right']);
  assert.deepEqual(draft.repairBase,{role:'top',file:'raw-top.png',sha256:sha256Hex(png)});
  const after=path.join(dir,'refine-'+next.jobId);
  await fs.mkdir(after);
  const {requests,checked}=await run(after,{...next,viewRepairs:draft.defects},{previous:draft});
  assert.deepEqual(checked,[]);
  assert.deepEqual(requests.map(x=>x.output),['raw-top.png']);
  assert.match(requests[0].prompt,/Centre mount_14/);
  assert.deepEqual(requests[0].references,['ref0.png','reuse-front.png','draft-top.png']);
  const changed=path.join(dir,'refine-'+uuid());
  await fs.mkdir(changed);
  await fs.writeFile(path.join(folder,draft.repairBase.file),encodeRgbaPng(4,4,Buffer.alloc(64,100)));
  await assert.rejects(run(changed,{...next,viewRepairs:draft.defects},{previous:draft}),{code:'ARTIFACT_CORRUPT'});
  assert.ok(!(await fs.readdir(changed)).some(f=>f.startsWith('image-')));
  await fs.writeFile(path.join(folder,'draft-views.json'),'{}');
  await assert.rejects(reviewedDraft(dir,state,next),{code:'AUDIT_INVALID'});
});

test('an interrupted CLI correction reuses only the exact review request and still needs inspection',async t=>{
  const dir=await tmp(t),job=jobFor(),folder=path.join(dir,'refine-'+job.jobId);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(dir,'0-source_image-image.png'),png);
  const state={track:'cli',bom:{...source,id:job.sourceId},inputDigest:digest('ref'),
    inputs:[{primary:true,role:'source_image',sha256:artwork.sha256}],branches:{'root:whole_views':{jobIds:[job.jobId]}},
    operations:{op:{jobs:[{...job,status:'failed',errorCode:'PROVIDER_UNAVAILABLE'}]}},externalEffects:{}};
  const effect=async(step,upper,send,{requestDigest})=>{
    const row=state.externalEffects[step]={step,jobId:job.jobId,sourceId:job.sourceId,requestDigest,inputDigest:state.inputDigest};
    if (step==='review-2') {row.status='failed';throw Error('timeout');}
    const {value}=await send();
    Object.assign(row,{status:'settled',resultDigest:digest(value)});
    return value;
  };
  let oldRequest;
  const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke({blocks,prompt}){
    assert.equal(blocks.length,2);
    assert.match(prompt,/\[front\] \[camera\] \[problem camera-tilt\]/);
    oldRequest=digest([job.sourceId,prompt.split('\nAfter [front]')[0],blocks.map(b=>b.sha256)]);
    return {response:JSON.stringify({role:'audit',recommendation:'repair',defects:[defect]})};
  }};
  const inspect=wholeInspector({job,taskId:uuid(),review,artwork,effect,source,folder});
  await assert.rejects(run(folder,job,{inspect}),/timeout/);
  const next=jobFor({sourceId:job.sourceId}),draft=()=>reviewedDraft(dir,state,next);
  const previous=await draft(),after=path.join(dir,'refine-'+next.jobId);
  assert.deepEqual(previous.images,{front:'raw-front-v2.png'});
  assert.equal(previous.repairBase,undefined);
  await fs.mkdir(after);
  const {requests,checked}=await run(after,{...next,viewRepairs:previous.defects},{previous});
  assert.deepEqual(checked,[['front','reuse-front.png',[]]]);
  assert.equal(requests.length,4);
  assert.ok(requests.every(r=>r.references[1]==='reuse-front.png'));
  state.externalEffects['review-2'].requestDigest=oldRequest;
  assert.deepEqual((await draft()).images,previous.images);
  state.externalEffects['review-2'].requestDigest=digest('different input');
  assert.deepEqual((await draft()).images,{});
});

test('real vision pipeline pins aligned gate, isolated whole review and a targeted retry to the same BOM',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const projectDir=await tmp(t),projectPath=path.join(projectDir,'whole.mgem');
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const {dir,projectId,workspaceKey,settings,inputDigest,inputVersion}=await agentWorkspace(projectPath,{initialize:true});
  const taskId=uuid(),budget=productionBudget({jobs:20,minutes:30,tripo:0,usd:0});
  const attempts=[];
  const review={capabilities:{protocol:1,track:'cli',model:'fixture',vision:{tested:true,input:'blocks'}},
    async invoke(req) {
      assert.equal(req.blocks.length,6);
      assert.deepEqual(req.tools,[]);
      assert.match(req.prompt,/front_top/);
      assert.match(req.prompt,/mount_14/);
      const bad=attempts.length===1;
      return {response:JSON.stringify({role:'audit',summary:'checked',defects:bad?[defect]:[],recommendation:bad?'repair':'accept'})};
    }};
  const backend=createMasterBackend({projectPath,review,referenceBlocks:[artwork],executors:{async produce(job,{signal}){
    const folder=path.join(dir,'refine-'+job.jobId);
    await fs.mkdir(folder);
    const write=(file,value)=>fs.writeFile(path.join(folder,file),JSON.stringify(value));
    await write('branch.json',{checkpointId:job.sourceId,partId:'',sequence:[job.stage]});
    await write('selected.json',{id:job.sourceId,stage:'bom',partId:''});
    const outputs=[];
    attempts.push(outputs);
    const previous=job.reuseViews && await artifactCheckpoint(dir,job.reuseViews.id);
    await fs.writeFile(path.join(folder,'ref0.png'),png);
    const images=await generateWholeViews({job,folder,visual,input:inputFor(job),artwork:'ref0.png',signal,previous,
      measure:measureWhole,inspect:async()=>null,check(){},async generate(_,file) {
        const {prompt,output}=JSON.parse(await fs.readFile(file,'utf8'));
        if (previous) assert.ok(prompt.includes(defect.fix));
        outputs.push(output);
        const size=128,rgba=Buffer.alloc(size*size*4,255);
        for(let y=16;y<112;y++) for(let x=16;x<112;x++) rgba.set([35,100,120],4*(y*size+x));
        await fs.writeFile(path.join(folder,output),encodeRgbaPng(size,size,rgba));
      }});
    await write('views.json',{stage:job.stage,wholeViewProtocol:1,images});
    const asset=await agentCommand(dir,job.jobId,'record','views.json');
    return {ok:true,head:{id:asset.id}};
  }}});
  const c=createMasterController({...backend,projectDir,projectId,taskId,workspaceKey,settings,inputVersion,inputDigest,budget});
  const call=async(action,args)=>{
    const {epoch,revision}=await c.ledger.state();
    const result=await c.handle({projectId,taskId,epoch,role:'scheduler',turnId:uuid()},
      {v:1,action,args,projectId,taskId,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(result.ok,result.error?.code);
    return result.data;
  };
  const advance=async()=>{
    const {pendingDecision,planId}=await c.ledger.state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:1,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
    return c.ledger.state();
  };
  await call('plan',{goal:'Assembly',wholeViews:'required',target:'whole_views',intent:'production',
    proposedBom:{parts:source.parts},budget,bomConfirmation:'auto'});
  const first=await advance(),id=first.bindings['root:whole_views'];
  assert.equal(first.audits[id],'missing',JSON.stringify(first.pendingReasons));
  const veto=await advance();
  assert.equal(veto.audits[id],'failed');
  assert.ok(veto.auditRefs[id]);
  assert.deepEqual(veto.details[id].quality.repairViews,['front']);
  await call('revise',{kind:'strategy',stage:'whole_views',reason:'Height mismatch',brief:'Align the mount with the hinge.'});
  const repaired=await advance();
  assert.deepEqual(attempts[1],['raw-front.png']);
  assert.equal(repaired.audits[repaired.bindings['root:whole_views']],'missing');
  const second=await advance();
  assert.equal(second.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.equal(second.audits[id],'failed');
  assert.notEqual(second.bindings['root:whole_views'],id);
  assert.deepEqual(second.reservations,{});
});

for (const [track,fault] of [['cli'],['api'],['cli','overrun'],['api','invalid'],['cli','invalid']])
test(track+(fault?' closes a failed review and stops at the first frame: '+fault:
  ' pays once per image, isolated inspection and builder through the ledger'),async t=>{
  const projectDir=await tmp(t);
  const ctx={taskId:uuid(),projectId:'local'},budget=productionBudget({jobs:12,minutes:30,tripo:0,usd:track==='cli'?0:10});
  const inspections=[];
  const controller=createMasterController({...ctx,projectDir,track,workerTrack:track,policy:{feeAuthorized:true},budget,
    accountApi:true,estimateJob:j=>estimateWorkerJob(j,{},track),executors:{produce:async(job,{effect,signal})=>{
      const folder=path.join(projectDir,'refine-'+job.jobId);
      await fs.mkdir(folder);
      const pay=async images=>{
        if (track==='cli') return;
        const permit=await reserveApiEffect({images,tokens:80000,costMicros:5000});
        await permit.settle({usage:{inputTokens:90,outputTokens:10,costMicros:2500}});
      };
      if (track==='api') await effect('builder-1',{modelRequests:1,tokens:262144,images:1},async()=>{
        await pay(0);return {value:'builder'};
      });
      const image=workerImageEffect(job,track,effect);
      const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke(req) {
        assert.deepEqual(req.tools,[]);
        assert.equal(req.role,'audit');
        assert.ok(req.prompt.includes('mount_14'));
        inspections.push(req.blocks.length);
        await pay(req.blocks.length);
        if (track==='cli' && fault==='invalid')
          throw Object.assign(Error('AUDIT_INVALID'),{code:'AUDIT_INVALID',reviewUsage:{tokens:100,images:2,modelRequests:1}});
        if (fault==='invalid') return {response:'invalid'};
        const bad=inspections.length===1;
        return {response:JSON.stringify({role:'audit',summary:'observed',recommendation:bad?'repair':'accept',
          defects:bad?[defect]:[]}),...(track==='cli' && {usage:{modelRequests:1,images:req.blocks.length,tokens:fault?262145:100}})};
      }};
      const inspect=wholeInspector({job,source,folder,signal,artwork,effect,review,taskId:ctx.taskId});
      const {images}=await run(folder,job,{inspect,generate:async(_,request)=>{
        const data=JSON.parse(await fs.readFile(request,'utf8'));
        await image(track,async()=>({value:{generated:true}}));
        await fs.writeFile(path.join(folder,data.output),png);
      }});
      return {ok:true,head:{id:uuid(),digest:digest(job.jobId),stage:job.stage,passed:true},
        views:Object.keys(images).map(role=>({role})),usage:track==='cli'?{modelRequests:1,tokens:100}:{}};
    }}});
  const call=async(action,args)=>{
    const {epoch,revision}=await controller.ledger.state();
    const result=await controller.handle({...ctx,epoch,role:'scheduler',turnId:uuid()},
      {v:1,action,args,...ctx,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(result.ok,result.error?.code);
    return result.data;
  };
  const plan=await call('plan',{goal:'Whole assembly',wholeViews:'required',target:'whole_views',intent:'production',
    proposedBom:{parts:source.parts},budget,bomConfirmation:'auto'});
  const {operation}=await call('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,until:'one_stage',maxJobs:1});
  await controller.runOperation(operation.operationId);
  let s=await controller.ledger.state();
  if (fault) {
    assert.deepEqual(inspections,[2]);
    assert.equal(Object.values(s.externalEffects).find(e=>e.step==='review-1').status,'failed');
    assert.deepEqual(s.reservations,{});
    assert.equal(s.meter.used.tokens,track==='api'?200:fault==='overrun'?262145:100);
    assert.equal(s.meter.used.costMicros,track==='cli'?0:505000);
    assert.equal(s.operations[operation.operationId].jobs[0].errorCode,fault==='overrun'?'BUDGET_EXHAUSTED':'AUDIT_INVALID');
    return;
  }
  // A failed front ends this production round. Its correction is a newly
  // metered job with a separate review, never a hidden extra request.
  assert.deepEqual(inspections,[2]);
  assert.equal(s.operations[operation.operationId].jobs[0].errorCode,'QUALITY_FAILED');
  assert.equal(s.meter.used.attempts['root:whole_views'],1);
  const retry=await call('advance',{planId:plan.planId,decisionId:s.pendingDecision.decisionId,until:'one_stage',maxJobs:1});
  await controller.runOperation(retry.operation.operationId);
  s=await controller.ledger.state();
  assert.equal(s.meter.used.attempts['root:whole_views'],2);
  assert.deepEqual(inspections,[2,2]);
  assert.equal(s.pendingDecision?.kind,'WHOLE_VIEWS_READY');
  assert.deepEqual(s.pendingDecision.evidence.required,roles);
  assert.deepEqual(s.reservations,{});
  assert.equal(s.meter.used.modelRequests,track==='cli'?9:10);
  assert.equal(s.meter.used.images,10);
  assert.equal(s.meter.used.tokens,track==='cli'?300:400);
  assert.equal(s.meter.used.costMicros,track==='cli'?0:3010000);
});

// Foreground spans from the thirteenth attempt. All four elevations have
// the same pixel height, while the overhead image has its own zoom.
function depthConflict({front=841/389,back=865/389,left=754/389,right=740/389,top=841/901}={}) {
  const trusted=aspect=>({geometry:'trusted',projection:'trusted',aspect});
  return {whole_views:true,repair_views:['top'],closure_verified:false,
    trusted_geometry_views:['front','back','left','right'],
    views:{front:trusted(front),back:trusted(back),left:trusted(left),right:trusted(right),
      top:{geometry:'rejected',projection:'rejected',reason:'orthographic_closure_conflict',aspect:top}}};
}

test('a measured plan conflict can target two consistently shallow profiles without approving any view',()=>{
  const gate=depthConflict(),before=structuredClone(gate);
  const fix=planDepthRepair(gate,[10,10,4.6]);
  assert.equal(fix.role,'left');
  assert.equal(fix.reason,'orthographic_closure_conflict');
  assert.match(fix.note,/^left: change foreground depth\/height from 1\.938 to 2\.174\./);
  assert.equal(repairAspect('left',fix.note),2.174);
  assert.deepEqual(gate,before);
  assert.equal(wholeGatePassed(gate,roles),false);
  const deep=planDepthRepair(depthConflict({left:2.47,right:2.49,top:1.05}),[10,10,4.6]);
  assert.equal(deep.role,'left');
  assert.equal(repairAspect('left',deep.note),2.174);
});

test('a confirmed plan retry rechecks a regenerated profile alongside the untouched provisional plan',async t=>{
  const dir=await tmp(t),job=jobFor(),folder=path.join(dir,'retry'),id='refine-'+job.jobId;
  await fs.mkdir(folder);
  await fs.mkdir(path.join(dir,id));
  const pixels=Buffer.alloc(64*48*4,255);
  for(let y=7;y<39;y++) for(let x=1;x<62;x++) pixels.set([45,60,80],4*(y*64+x));
  const bytes=encodeRgbaPng(64,48,pixels),images={},resources={};
  for (const role of roles) {
    const file=images[role]='raw-'+role+'.png';
    await fs.writeFile(path.join(dir,id,file),bytes);
    resources[file]=sha256Hex(bytes);
  }
  const fix={role:'top',area:'alignment',issue:'[top] [problem geometry-orthographic-closure-conflict] Geometry check failed.',
    fix:'top: change foreground width/depth from 0.933 to 1.115. Match front width X and left depth Y, front at bottom.'};
  const row={sourceId:job.sourceId,images,resources,role:'top',rejectedRoles:['top'],passed:false,defects:[fix]};
  await fs.writeFile(path.join(dir,id,'draft-views.json'),JSON.stringify(row));
  const state={inputDigest:'source',branches:{'root:whole_views':{jobIds:[job.jobId]}},
    operations:{op:{jobs:[{...job,viewRepairs:[fix],status:'failed',errorCode:'QUALITY_FAILED'}]}},
    externalEffects:{x:{jobId:job.jobId,step:'draft-views',status:'settled',sourceId:job.sourceId,inputDigest:'source',resultDigest:digest(row)}}};
  const next=jobFor({sourceId:job.sourceId}),previous=await reviewedDraft(dir,state,next);
  const scene={...source,dimensions:[10,10,4.6]};
  const guided=prepareWorkerReferences({stage:'whole_views',source:scene,primary:[artwork],upstream:[]});
  const {requests,images:output}=await run(folder,{...next,viewRepairs:previous.defects},{previous,visual:guided,
    async measure(dir,frames,pass) {
      if (pass==='source') return {gate:depthConflict()};
      assert.equal(frames.length,5);
      return measure(dir,frames);
    }});
  assert.deepEqual(requests.map(q=>q.output),['raw-left.png']);
  assert.deepEqual(requests[0].references,['profile-left.png','ref0.png','reuse-front.png']);
  assert.match(requests[0].prompt,/Foreground width \/ height 2\.174/);
  assert.deepEqual(await fs.readFile(path.join(folder,output.top)),bytes);
  assert.equal(output.top,'reuse-top.png');
  assert.equal(output.right,'reuse-right.png');
});

test('profile retargeting requires independent dimensions and a single measured plan conflict',()=>{
  const dimensions=[10,10,4.6];
  assert.equal(planDepthRepair(depthConflict(),undefined),undefined);
  for (const change of [
    g=>{g.whole_views=false;},
    g=>{g.repair_views.push('back');},
    g=>{g.views.top.reason='top_orientation_wrong';},
    g=>{g.views.left.geometry='advisory';},
    g=>{g.views.back.geometry='rejected';},
  ]) {
    const gate=depthConflict();
    change(gate);
    assert.equal(planDepthRepair(gate,dimensions),undefined);
  }
  for (const overrides of [
    {front:2.38},{back:2.38}, // unreliable width
    {right:2.47}, // the sides disagree about the direction of the error
    {right:2.17},{left:2.17,right:2.17}, // one or both already match the design
    {top:.88}, // width is within 12% after correction, but depth is still outside
    {top:1.08}, // replacing the side would make the measured axes worse
  ]) assert.equal(planDepthRepair(depthConflict(overrides),dimensions),undefined,JSON.stringify(overrides));
});
