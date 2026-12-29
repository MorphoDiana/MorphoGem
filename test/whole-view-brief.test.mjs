import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import {registerHooks} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fixtureRuntimeOptions,writeFixtureCli} from './agent-export.test.mjs?fixture';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {productionBudget} from '../public/production-budget.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {sha256Hex} from '../scripts/master-schema.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';

const rgba=Buffer.alloc(128*128*4,255);
for (let y=16;y<112;y++) for (let x=16;x<112;x++) rgba.set([35,100,120],4*(128*y+x));
const png=encodeRgbaPng(128,128,rgba);
const artwork={type:'image',mimeType:'image/png',data:png.toString('base64'),sha256:sha256Hex(png)};

// Replace only the image transport. Use the normal CLI relay, tool validation,
// host job execution and review ledger against disposable project files.
export async function generateImage(_,file,{effect}) {
  const {output}=JSON.parse(await fs.readFile(file,'utf8'));
  await effect('cli',async()=>({value:{channel:'fixture',generated:true,reason:null}}));
  await fs.writeFile(path.join(path.dirname(file),output),png,{flag:'wx'});
  return {output,channel:'fixture'};
}

async function setup(t,camera=false,acceptAfter=Infinity,sideReview=false) {
  const module=new URL('../scripts/agent-studio-workers.mjs?brief-test='+uuid(),import.meta.url);
  let mocked=false;
  const hooks=registerHooks({resolve(id,ctx,next){
    if (ctx.parentURL!==module.href || id!=='./agent-image.mjs') return next(id,ctx);
    mocked=true;
    return {url:import.meta.url,shortCircuit:true};
  }});
  const {apiProduction,estimateWorkerJob}=await import(module.href).finally(()=>hooks.deregister());
  assert.ok(mocked);
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-brief-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:5}));
  const projectPath=path.join(projectDir,'brief.mgem'),bin=path.join(projectDir,'worker.mjs');
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const {dir,projectId,workspaceKey,settings,inputDigest,inputVersion}=await agentWorkspace(projectPath,{initialize:true});
  const taskId=uuid(),budget=productionBudget({jobs:20,minutes:30,tripo:0,usd:0});
  const route={id:'codex',track:'cli',model:'worker-test'};
  await writeFixtureCli(bin,async({prompt,call})=>{
    const {roles}=prompt;
    await call('worker_generate_views',{kind:'whole_views',roles,brief:'Cobalt paint '+process.pid,
      ...(prompt.brief.includes('Supply frontLayout') && {frontLayout:[{shape:'ellipse',bounds:[0,0,1,1],tone:3}]}),
      ...Object.fromEntries(roles.map(role=>[role,'Axial '+role+' details.']))});
  },{builder:true,model:route.model,cli:route.id});
  let reviews=0;
  const review={capabilities:{protocol:1,track:'cli',model:'fixture',vision:{tested:true,input:'blocks'}},async invoke({blocks}){
    if (camera) {
      assert.equal(blocks.length,2);
      reviews++;
      return {response:JSON.stringify({role:'audit',recommendation:'repair',summary:'check camera',
        defects:[{severity:'major',area:'alignment',issue:'[front] [camera] Downward tilt.',fix:'Level the camera.'}]})};
    }
    if (sideReview && blocks.length>2 && reviews===0) {
      reviews++;
      return {response:JSON.stringify({role:'audit',recommendation:'repair',summary:'Match profiles.',
        defects:['left','right'].map(role=>({severity:'major',area:'alignment',
          issue:'['+role+'] [problem rail-height] Rail out of level.',fix:'Level the '+role+' rail.'}))})};
    }
    if (sideReview || reviews===acceptAfter) return {response:JSON.stringify({role:'audit',recommendation:'accept',summary:'Matches.',defects:[]})};
    return {response:JSON.stringify({role:'audit',recommendation:'repair',summary:'check mounts',
      defects:[{severity:'major',area:'alignment',issue:'[front] Misplaced hinge',fix:'Align hinge '+(++reviews)+'.'}]})};
  }};
  const executors=apiProduction({projectDir,taskId,route,assertCurrent(){},references:()=>[artwork],review,
    runtimeOptions:{...fixtureRuntimeOptions(projectDir),client:{...route,bin}}});
  const backend=createMasterBackend({projectPath,review,referenceBlocks:[artwork],executors});
  const c=createMasterController({...backend,projectDir,projectId,taskId,workspaceKey,settings,inputVersion,inputDigest,budget,
    ...(camera && {continuous:true,policy:{autoAdvance:true},checkDispatch(){}}),
    track:'cli',workerTrack:'cli',estimateJob:j=>j.kind==='audit_only'?{...backend.estimateJob(j),tokens:262144}:
      estimateWorkerJob(j,settings,'cli')});
  async function call(action,args) {
    const {epoch,revision}=await c.ledger.state();
    const result=await c.handle({projectId,taskId,epoch,role:'scheduler',turnId:uuid()},
      {v:1,action,args,projectId,taskId,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(result.ok,JSON.stringify(result.error));
    return result.data;
  }
  async function advance(expectFailure=true) {
    const {pendingDecision,planId}=await c.ledger.state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:1,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
    const s=await c.ledger.state(),job=s.operations[operation.operationId].jobs[0];
    assert.deepEqual(s.reservations,{});
    if (!expectFailure) {
      assert.equal(job.status,'succeeded',job.errorCode);
      return s;
    }
    assert.equal(job.errorCode,'QUALITY_FAILED');
    if (job.kind==='audit_only') return s;
    const file=path.join(dir,'refine-'+job.jobId,'image-front.json');
    const {prompt}=JSON.parse(await fs.readFile(file,'utf8'));
    return {file,prompt,used:s.meter.used};
  }
  await call('plan',{goal:'Assembly',wholeViews:'required',target:'whole_views',intent:'production',
    proposedBom:{parts:[{id:'mount',name:sideReview?'Castle tower':'Mount',surfaceType:'hard_surface'}]},budget,bomConfirmation:'auto'});
  return {c,dir,projectId,taskId,advance,call,reviewCount:()=>reviews};
}

test('a live production retry reuses the verified Worker brief until its strategy changes',async t=>{
  const {advance,call,reviewCount}=await setup(t);
  const first=await advance();
  assert.equal(first.used.modelRequests,3); // Worker, one image and one review
  await fs.writeFile(first.file,JSON.stringify({prompt:'Untrusted replacement'}));
  const second=await advance();
  assert.equal(second.used.modelRequests,5);
  assert.equal(second.used.toolCalls,first.used.toolCalls+1); // scheduler advance only
  assert.equal(reviewCount(),2);
  assert.ok(second.prompt.includes(first.prompt.match(/Cobalt paint \d+/)[0]));
  assert.match(second.prompt,/Axial front details/);
  assert.match(second.prompt,/Align hinge 1/);
  assert.doesNotMatch(second.prompt,/Untrusted replacement/);
  await call('revise',{kind:'strategy',stage:'whole_views',reason:'Hinge alignment',brief:'Use the pivot centre.'});
  const third=await advance();
  assert.equal(third.used.modelRequests,8);
  assert.equal(reviewCount(),3);
  assert.match(third.prompt,/Align hinge 2/);
  assert.match(third.prompt,/Use the pivot centre/);
});

test('the third render can reuse the revised Worker brief and still run a full independent audit',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    const {advance,call}=await setup(t,false,2);
    await advance();
    await call('revise',{kind:'strategy',stage:'whole_views',reason:'Hinge alignment',brief:'Use the pivot centre.'});
    await advance();
    const produced=await advance(false),id=produced.bindings['root:whole_views'];
    assert.equal(produced.audits[id],'missing');
    assert.equal(produced.meter.used.modelRequests,12); // two prior rounds plus five images and one front check
    assert.equal(produced.meter.used.attempts['root:whole_views'],3);
    const audited=await advance(false);
    assert.equal(audited.audits[id],'passed');
    assert.equal(audited.pendingDecision?.kind,'WHOLE_VIEWS_READY');
  });

for (const change of [false,true])
test('an audited side redraw requires independent review and '+(change?'rebuilds a changed brief':'reuses its pinned brief'),
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    const {advance,call,dir}=await setup(t,false,0,true);
    const produced=await advance(false),id=produced.bindings['root:whole_views'];
    const veto=await advance();
    assert.equal(veto.audits[id],'failed');
    if (change) await call('revise',{kind:'strategy',stage:'whole_views',reason:'Mount alignment',brief:'Use the pivot centre.'});
    const repaired=await advance(false),newId=repaired.bindings['root:whole_views'];
    assert.notEqual(newId,id);
    assert.equal(repaired.audits[newId],'missing');
    // A strategy change adds both the scheduler revision and another builder submission.
    assert.equal(repaired.meter.used.toolCalls,veto.meter.used.toolCalls+(change?3:1));
    const jobs=Object.values(repaired.operations).flatMap(op=>op.jobs);
    const retry=jobs.find(j=>j.reuseViews?.id===id);
    assert.equal(retry.auditRedraw,true);
    const folder=path.join(dir,'refine-'+retry.jobId);
    assert.deepEqual((await fs.readdir(folder)).filter(f=>f.startsWith('image-')).sort(),['image-left.json','image-right.json']);
    for (const role of ['left','right']) {
      const {prompt}=JSON.parse(await fs.readFile(path.join(folder,'image-'+role+'.json'),'utf8'));
      assert.ok(prompt.includes('Level the '+role+' rail.'));
      assert.equal(prompt.includes('Use the pivot centre.'),change);
    }
    const audited=await advance(false);
    assert.equal(audited.audits[newId],'passed');
    assert.equal(audited.pendingDecision.kind,'WHOLE_VIEWS_READY');
  });

test('two camera vetoes switch the CLI to a guided brief, while three failed rounds still pause',async t=>{
  const {c,dir,projectId,taskId,reviewCount}=await setup(t,true);
  const paused=await c.wake({},{maxTurns:0});
  assert.equal(paused.state,'PAUSED',JSON.stringify(paused.pendingReasons));
  assert.equal(reviewCount(),3,JSON.stringify(paused.pendingReasons));
  const jobs=Object.values(paused.operations).flatMap(o=>o.jobs);
  assert.equal(jobs.length,3);
  assert.deepEqual(paused.reservations,{});
  for (const job of jobs) {
    const folder=path.join(dir,'refine-'+job.jobId);
    const guided=job.reviewedDraft?.frontCameraFailures===2;
    assert.equal(job.frontCameraRetry===true,guided);
    const {references}=JSON.parse(await fs.readFile(path.join(folder,'image-front.json')));
    assert.deepEqual(references,guided?['front-elevation.png','ref0.png']:['ref0.png']);
    if (guided) await fs.access(path.join(folder,'front-elevation.png'));
    await assert.rejects(fs.access(path.join(folder,'image-front-v2.json')),{code:'ENOENT'});
  }
  assert.equal(jobs.filter(j=>j.frontCameraRetry).length,1);
  const ctx={projectId,taskId,epoch:paused.epoch,turnId:uuid(),role:'scheduler',trusted:true,source:'ui'};
  const {data}=await c.handle(ctx,{v:1,action:'status',args:{},projectId,taskId});
  assert.deepEqual(data.productionProgress.draftStall,{view:'front',attempts:3,issues:['alignment'],camera:true});
  assert.ok(data.resumeGate);
  assert.ok(paused.pendingReasons.includes('NO_PROGRESS'));
  assert.ok(!paused.pendingReasons.includes('BUDGET_EXHAUSTED'));
  assert.equal((await c.wake({},{maxTurns:0})).state,'PAUSED');
  assert.equal(reviewCount(),3);
});
