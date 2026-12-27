import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {wholeViewOrder as roles,productionBudget,estimateProduction} from '../public/production-budget.mjs';
import {digest,sha256Hex} from '../scripts/master-schema.mjs';
import {recordArtifact,artifactCheckpoint} from '../scripts/agent-artifacts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {prepareWorkerReferences,workerImageEffect,estimateWorkerJob,viewAuditPrompt} from '../scripts/agent-studio-workers.mjs';
import {generateWholeViews,wholeInspector,wholeGatePassed,measureWhole,reviewedDraft} from '../scripts/whole-view-sequence.mjs';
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
  await fs.writeFile(path.join(folder,'ref0.png'),png);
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

test('the front can defer only explicit minor questions to the full set',async t=>{
  for(const [area,severity,recommendation,ok] of [
    ['occlusion','minor','review',true],['alignment','minor','review',true],['color','minor','review',true],
    ['identity','minor','review',false],['occlusion','major','review',false],['alignment','major','accept',false],
    ['orientation','major','repair',false],['alignment','minor','repair',false],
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
    const barrier=Promise.withResolvers();
    const {images}=await run(folder,job,{
      inspect:async role=>{assert.equal(role,'front');approved=true;},
      async generate(_,file) {
        const r=JSON.parse(await fs.readFile(file));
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

for (const mode of ['limited','progress','stall'])
test('local geometry rejections remain resumable: '+mode,async t=>{
  const continuous=mode!=='limited';
  const rejected=mode==='progress'?['left','left','top','top','back','back']:Array(5).fill('left');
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
      job.viewRepairLimit=0;
    },
    executors:{async produce(job,{effect}){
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
  let s=await c.wake({},{maxTurns:0});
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
    assert.equal(data.budgetIssue,null);
    assert.ok(data.resumeGate);
    const {gateId,decisionId,evidenceDigest}=data.resumeGate;
    await c.deliverTrustedEvent({...ctx,trusted:true,source:'ui'},{type:'UserDecision',eventId:uuid(),expectedRevision:s.revision,
      option:'resume',scope:'resume',gateId,decisionId,evidenceDigest,authorizationId:uuid(),expiresAt:'2099-01-01T00:00:00Z'});
    s=await c.wake({},{maxTurns:0});
    assert.equal(s.meter.used.attempts['root:whole_views'],6);
    assert.equal((await call('status',{})).data.productionProgress.draftStall,undefined);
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
  const review={capabilities:{model:'fixture',vision:{tested:true}},async invoke({blocks}){
    assert.equal(blocks.length,2);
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
  const projectDir=await tmp(t),folder=path.join(projectDir,'draft');
  await fs.mkdir(folder);
  const ctx={taskId:uuid(),projectId:'local'},budget=productionBudget({jobs:12,minutes:30,tripo:0,usd:track==='cli'?0:10});
  const inspections=[];
  const controller=createMasterController({...ctx,projectDir,track,workerTrack:track,policy:{feeAuthorized:true},budget,
    accountApi:true,estimateJob:j=>estimateWorkerJob(j,{},track),executors:{produce:async(job,{effect,signal})=>{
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
  const s=await controller.ledger.state();
  if (fault) {
    assert.deepEqual(inspections,[2]);
    assert.equal(Object.values(s.externalEffects).find(e=>e.step==='review-1').status,'failed');
    assert.deepEqual(s.reservations,{});
    assert.equal(s.meter.used.tokens,track==='api'?200:fault==='overrun'?262145:100);
    assert.equal(s.meter.used.costMicros,track==='cli'?0:505000);
    assert.equal(s.operations[operation.operationId].jobs[0].errorCode,fault==='overrun'?'BUDGET_EXHAUSTED':'AUDIT_INVALID');
    return;
  }
  assert.deepEqual(inspections,[2,2]);
  assert.equal(s.pendingDecision?.kind,'WHOLE_VIEWS_READY');
  assert.deepEqual(s.pendingDecision.evidence.required,roles);
  assert.deepEqual(s.reservations,{});
  assert.equal(s.meter.used.modelRequests,9);
  assert.equal(s.meter.used.images,10);
  assert.equal(s.meter.used.tokens,300);
  assert.equal(s.meter.used.costMicros,track==='cli'?0:3007500);
});
