import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {productionBudget,productionDefaults,estimateProduction} from '../public/production-budget.mjs';
import {createMasterBackend} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {debit,reserveBudget,settleWorkerBudget} from '../server/server-master-ledger.mjs';
import {digest,matchesDefinition} from '../scripts/master-schema.mjs';
import {partStageSequence} from '../scripts/agent-route.mjs';

test('job estimate includes delivery, image targets and mirror work, and validates independent caps',()=>{
  const stages=['whole_views'];
  for(let i=0;i<11;i++) stages.push('part_design','part_views','clay','coloring','material');
  for(let i=0;i<3;i++) stages.push('clay','coloring','material');
  assert.deepEqual(estimateProduction(stages,true,2),{jobs:134,images:60,imageStages:23,finishingStages:2});
  assert.equal(productionBudget(productionDefaults).maxCostMicros,0);
  assert.equal(productionBudget({...productionDefaults,usd:1.25}).maxCostMicros,1250000);
  assert.equal(matchesDefinition('budget',productionBudget({...productionDefaults,jobs:4096,tripo:120})),true);
  for (const bad of [{usd:-1},{usd:0.001},{tripo:-1},{jobs:0},{minutes:1441},{jobs:2.4},{tripo:'20'}])
    assert.equal(productionBudget({...productionDefaults,...bad}),null);
  assert.equal(partStageSequence({surfaceType:'organic'}).at(-1),'tripo_mesh');
  assert.equal(partStageSequence({surfaceType:'organic'},{localModelingOnly:true}).at(-1),'material');
});

async function scenario(t,overrides={},onProduce) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'auto-mg-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const taskId=randomUUID(),projectId='local',budget=productionBudget(productionDefaults);
  const jobs=[],heads=new Map();
  const c=createMasterController({projectDir,projectId,taskId,budget,settings:{localModelingOnly:true,concurrency:2},
    policy:{automaticProduction:true,deliveryAuthorized:true},commitPublication:(s,decision)=>{
      assert.equal(s.deliveryApproval,decision.evidenceDigest);
      return {digest:digest('project')};
    },
    verifyJob:(_s,_job,out)=>out,
    executors:{
      produce:async j=>{
        jobs.push(j.stage);
        await onProduce?.(j);
        const head={id:randomUUID(),digest:digest(j.jobId),stage:j.stage,partId:j.partId,passed:false};
        heads.set(head.id,head);
        return {ok:true,head,missingAudit:true};
      },
      audit_only:j=>{
        jobs.push('audit '+j.stage);
        return {ok:true,head:{...heads.get(j.sourceId),passed:true},views:['front','left','top','back','right'].map(role=>({role}))};
      },
    },...overrides});
  const parts=['a','b'].map(id=>({id,name:id,surfaceType:id==='a'?'organic':'hard_surface'}));
  const p=await c.handle({role:'scheduler',epoch:0,projectId,taskId,turnId:randomUUID()},
    {v:1,projectId,taskId,action:'plan',expectedRevision:0,idempotencyKey:randomUUID(),args:{
      intent:'production',bomConfirmation:'auto',goal:'Finish',target:'final',wholeViews:'required',
      budget,proposedBom:{parts}}});
  assert.ok(p.ok,JSON.stringify(p.error));
  return {c,jobs};
}
const noModel={capabilities(){throw Error('Unexpected paid scheduler call');}};
test('continuous production crosses every work limit and still requires each review and publication',async t=>{
  const {c,jobs}=await scenario(t,{continuous:true,settings:{localModelingOnly:true,maxIterations:1},
    estimateJob:()=>({images:1,modelRequests:1,tokens:50,toolCalls:2})});
  await c.ledger.transaction(({s,commit})=>{
    const {limit,used}=s.meter;
    for (const key of ['activeMs','modelRequests','jobs','images','toolCalls','tokens','decisionTurns'])
      used[key]=limit['max'+key[0].toUpperCase()+key.slice(1)];
    used.attempts={'root:whole_views':5,'root:whole_views:audit':5};
    debit(s,{decisionTurns:1});
    for(const amount of [{costMicros:1},{tripoCalls:1},{parallel:limit.maxParallel+1}])
      assert.throws(()=>reserveBudget(s,randomUUID(),amount),{code:'BUDGET_EXHAUSTED'});
    commit('JobSettled');
  });
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED',JSON.stringify(s.pendingReasons));
  assert.equal(s.meter.used.jobs,s.meter.limit.maxJobs+26);
  assert.equal(s.meter.used.attempts['root:whole_views'],6);
  assert.equal(s.meter.used.attempts['root:whole_views:audit'],6);
  assert.deepEqual(jobs.slice(-4),['assembly','audit assembly','final','audit final']);
  assert.ok(s.published.digest);
  assert.deepEqual(s.reservations,{});
});

test('an existing stage stop can opt in, reload and continue the same plan without resetting usage',async t=>{
  const {c,jobs}=await scenario(t);
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used.attempts['root:whole_views']=5;
    commit('JobSettled');
  });
  const stopped=await c.wake(noModel);
  const {projectId,taskId,epoch}=stopped;
  const ui={projectId,taskId,epoch,trusted:true,source:'ui',role:'scheduler'};
  const status=async()=> (await c.handle({...ui,turnId:randomUUID()},{v:1,action:'status',projectId,taskId,args:{}})).data;
  assert.deepEqual((await status()).stageBudget,{stage:'whole_views',partId:null,kind:'produce',used:5,limit:5});
  assert.equal((await status()).resumeGate,null);
  const resume=(s,d)=>c.deliverTrustedEvent(ui,{type:'UserDecision',eventId:randomUUID(),scope:'resume',option:'resume',
    gateId:s.pauseGateId,decisionId:d?.decisionId??null,evidenceDigest:d?.evidenceDigest??s.inputDigest,
    expectedRevision:s.revision,authorizationId:randomUUID(),expiresAt:new Date(Date.now()+60000).toISOString()});
  await assert.rejects(resume(stopped,stopped.pendingDecision),{code:'BUDGET_EXHAUSTED'});
  const enabled=await c.enableContinuous();
  assert.equal((await c.enableContinuous()).revision,enabled.revision);
  assert.ok((await c.recover()).meter.continuous);
  assert.deepEqual(enabled.meter,{...stopped.meter,continuous:true});
  assert.equal(enabled.planId,stopped.planId);
  assert.equal(enabled.state,'PAUSED');
  assert.ok((await status()).resumeGate);
  assert.equal(jobs.length,0);
  await resume(enabled);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.equal(s.meter.used.attempts['root:whole_views'],6);
  assert.equal(s.activeBomId,stopped.activeBomId);
});
test('ordinary modeling chat advances a verified production plan including delivery',async t=>{
  const {c,jobs}=await scenario(t,{policy:{autoAdvance:true,deliveryAuthorized:true}});
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.equal(s.userGate,null);
  assert.equal(s.meter.used.decisionTurns,0);
  assert.equal(jobs.length,26);
  assert.ok(s.published.digest);
});

test('per-stage confirmation stops only at reviewed checkpoints and resumes without extra model turns',async t=>{
  const {c,jobs}=await scenario(t,{policy:{automaticProduction:true,deliveryAuthorized:false,confirmEachStage:true}});
  const expected=['production','whole_views','part_design','part_views','clay','coloring','join','final','publish'];
  for (const step of expected) {
    const s=await c.wake(noModel,{maxTurns:0});
    assert.equal(s.state,'WAITING_USER',step);
    const {userGate:g,pendingDecision:d,projectId,taskId,epoch}=s;
    const {stage,phase,heads,viewId}=d.evidence;
    assert.equal(stage || phase || (viewId?'whole_views':g.kind),step);
    if (heads) assert.ok(heads.length===2 && heads.every(h=>h.passed && s.audits[h.id]==='passed'));
    assert.equal(g.kind,step==='publish'?'delivery':step==='production'?'production':'stage');
    assert.equal(s.published,null);
    const count=jobs.length;
    await c.wake(noModel,{maxTurns:0});
    assert.equal(jobs.length,count);
    await c.deliverTrustedEvent({projectId,taskId,epoch,source:'ui',trusted:true},{
      type:'UserDecision',eventId:randomUUID(),option:'approve',scope:g.kind,gateId:g.gateId,
      decisionId:g.decisionId,evidenceDigest:g.evidenceDigest,authorizationId:randomUUID(),
      expectedRevision:s.revision,expiresAt:new Date(Date.now()+60000).toISOString()});
  }
  const done=await c.wake(noModel,{maxTurns:0});
  assert.equal(done.state,'COMPLETED');
  assert.equal(jobs.length,26);
  assert.equal(done.meter.used.decisionTurns,0);
});
test('delegated run advances all stages, separate audits, assembly and verification without more model turns',async t=>{
  const {c,jobs}=await scenario(t);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED',JSON.stringify([s.pendingReasons,s.pendingDecision?.kind,s.pendingDecision?.evidence?.phase,s.state,jobs]));
  assert.deepEqual(jobs.slice(-4),['assembly','audit assembly','final','audit final']);
  assert.equal(jobs.length,26);
  assert.equal(s.meter.used.jobs,26);
  assert.equal(s.meter.used.tripoCalls,0);
  assert.equal(s.meter.used.decisionTurns,0);
  assert.ok(s.published.digest);
  assert.equal((await c.wake(noModel)).meter.used.jobs,26);
});
test('independent designs overlap but generated clay scripts hold the workspace alone',async t=>{
  const {exclusiveJob}=createMasterBackend({projectPath:'test.mgem'});
  let overlap=false,active=0,clayOverlap=false;
  const {c}=await scenario(t,{exclusiveJob},async job=>{
    active++;
    if (job.stage==='part_design' && active>1) overlap=true;
    if (job.stage==='clay' && active>1) clayOverlap=true;
    await new Promise(r=>setTimeout(r,job.partId?80:0));
    active--;
  });
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.ok(overlap);
  assert.equal(clayOverlap,false);
  assert.equal(s.meter.used.jobs,26);
});
for (const [counter,limit] of [['toolCalls','maxToolCalls'],['activeMs','maxActiveMs'],['jobs','maxJobs']])
test(counter+' cap before the next handoff pauses once and cannot offer an unusable resume',async t=>{
  const {c,jobs}=await scenario(t);
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used[counter]=s.meter.limit[limit];
    commit('ToolCalled');
  });
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingReasons,['BUDGET_EXHAUSTED']);
  assert.equal((await c.wake(noModel,{maxTurns:0})).revision,s.revision);
  assert.equal(jobs.length,0);
  const {projectId,taskId,epoch}=s;
  const ui={projectId,taskId,epoch,trusted:true,source:'ui',role:'scheduler',turnId:randomUUID()};
  const status=await c.handle(ui,{v:1,action:'status',projectId,taskId,args:{}});
  assert.equal(status.data.budgetIssue,'task');
  assert.equal(status.data.resumeGate,null);
});
test('legacy exhausted CLI tickets release their lane, preserve counters and expose a paused job',async t=>{
  const {c}=await scenario(t,{estimateJob:()=>({images:1,modelRequests:1,tokens:250}),
    executors:{produce:async (j,{effect})=>{
      await effect('image_cli-1',{images:1,modelRequests:1},async()=>({value:'recorded'}));
      return {ok:true,head:{id:randomUUID(),digest:digest(j.jobId),partId:j.partId,stage:j.stage,passed:true},
        usage:{tokens:25,modelRequests:1}};
    }}});
  const s=await c.wake(noModel,{maxTurns:0});
  const job=Object.values(s.operations)[0].jobs[0];
  assert.equal(s.state,'PAUSED');
  assert.ok(s.pauseGateId);
  assert.equal(s.activeOperationId,null);
  assert.equal(job.status,'failed');
  assert.deepEqual(job.budgetOverrun,{modelRequests:1});
  assert.equal(job.errorCode,'BUDGET_EXHAUSTED');
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.meter.used.modelRequests,2);
  assert.equal(s.meter.used.tokens,25);
  assert.deepEqual(s.reservations,{});
  assert.deepEqual(s.activity.running,[]);
  assert.equal(s.published,null);
  // UUID sort order must not select an unrelated failure after a ledger reload.
  await c.ledger.transaction(({s,commit})=>{
    s.operations['ffffffff-ffff-4fff-bfff-ffffffffffff']={jobs:[{stage:'clay',status:'failed',errorCode:'QUALITY_FAILED'}]};
    commit('OperationSettled');
  });
  const {projectId,taskId,epoch}=s;
  const status=await c.handle({role:'scheduler',source:'ui',trusted:true,projectId,taskId,epoch,turnId:randomUUID()},
    {v:1,action:'status',args:{},taskId,projectId});
  assert.ok(status.ok,JSON.stringify(status.error));
  assert.equal(status.data.budgetIssue,'job');
  assert.equal(status.data.resumeGate.gateId,s.pauseGateId);
  assert.deepEqual(status.data.blockedStages,[{stage:'whole_views',partId:null,code:'BUDGET_EXHAUSTED'}]);
  assert.equal(status.data.productionProgress.imageRequests,1);
  assert.deepEqual(status.data.productionProgress.stages,[]);
});
test('settling a legacy overrun preserves sibling and unknown reservations',()=>{
  const a=randomUUID(),b=randomUUID();
  const s={meter:{used:{modelRequests:0,tokens:0},reserved:{modelRequests:0,tokens:0},
    limit:{maxModelRequests:4,maxTokens:50}},reservations:{}};
  reserveBudget(s,a,{modelRequests:1,tokens:30});
  reserveBudget(s,b,{modelRequests:2,tokens:20});
  assert.deepEqual(settleWorkerBudget(s,a,{modelRequests:2,tokens:5},true),{modelRequests:1});
  assert.deepEqual(s.meter.used,{modelRequests:2,tokens:5});
  assert.deepEqual(s.meter.reserved,{modelRequests:2,tokens:45});
  assert.deepEqual(s.reservations[b].amount,{modelRequests:2,tokens:20});
  assert.equal(s.reservations[a].unknown,true);
  assert.deepEqual(s.reservations[a].amount,{modelRequests:0,tokens:25});
  assert.throws(()=>reserveBudget(s,randomUUID(),{modelRequests:1}),{code:'BUDGET_EXHAUSTED'});
  assert.throws(()=>settleWorkerBudget(s,b,{modelRequests:3,tokens:-1},false),{code:'BUDGET_EXHAUSTED'});
  assert.deepEqual(s.reservations[b].amount,{modelRequests:2,tokens:20});
});
test('incurred usage beyond the task cap is visible and cannot authorize a retry',async t=>{
  const {c}=await scenario(t,{estimateJob:()=>({modelRequests:1}),
    executors:{produce:()=>({ok:false,code:'WORKER_FAILED',usage:{modelRequests:2}})}});
  await c.ledger.transaction(({s,commit})=>{
    s.meter.limit.maxModelRequests=1;
    commit('BudgetTightened');
  });
  const s=await c.wake(noModel,{maxTurns:0});
  const {projectId,taskId,epoch,pendingDecision:d}=s;
  const ui={source:'ui',trusted:true,projectId,taskId,epoch};
  const status=await c.handle({...ui,role:'scheduler',turnId:randomUUID()},
    {v:1,action:'status',args:{},taskId,projectId});
  assert.equal(status.data.state,'PAUSED');
  assert.equal(status.data.budget.used.modelRequests,2);
  assert.equal(status.data.budget.limit.maxModelRequests,1);
  assert.equal(status.data.budgetIssue,'task');
  assert.equal(status.data.resumeGate,null);
  await assert.rejects(c.deliverTrustedEvent(ui,{type:'UserDecision',eventId:randomUUID(),
    option:'resume',scope:'resume',gateId:s.pauseGateId,decisionId:d.decisionId,evidenceDigest:d.evidenceDigest,
    authorizationId:randomUUID(),expectedRevision:s.revision,expiresAt:new Date(Date.now()+60000).toISOString()}),
    {code:'BUDGET_EXHAUSTED'});
  assert.equal((await c.wake(noModel,{maxTurns:0})).revision,s.revision);
});
test('a stage at its attempt ceiling pauses before any worker or scheduler call',async t=>{
  const {c,jobs}=await scenario(t);
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used.attempts['root:whole_views']=s.meter.limit.maxAttemptsPerStage;
    commit('JobSettled');
  });
  const s=await c.wake(noModel);
  const {taskId,projectId,epoch}=s;
  const status=await c.handle({role:'scheduler',source:'ui',trusted:true,projectId,taskId,epoch,turnId:randomUUID()},
    {v:1,action:'status',args:{},taskId,projectId});
  assert.equal(status.data.state,'PAUSED');
  assert.equal(status.data.budgetIssue,'stage');
  assert.equal(status.data.blockedStages[0].stage,'whole_views');
  assert.equal(status.data.budget.used.jobs,0);
  assert.equal(jobs.length,0);
  assert.equal((await c.wake(noModel)).revision,s.revision);
});
test('automatic runs do not waive review, preflight failure or user delivery gates',async t=>{
  for (const [config,state,reason] of [
    [{policy:{automaticProduction:true,deliveryAuthorized:true,confirmBeforeProduction:true}},'WAITING_USER','production'],
    [{preflight:()=>false},'PAUSED','BLENDER_REQUIRED'],
    [{policy:{automaticProduction:true,deliveryAuthorized:true,feeAuthorized:true},
      settings:{concurrency:2,hardSurfaceColoring:'tripo'},budget:productionBudget({...productionDefaults,tripo:1}),
      preflight:()=>false},'PAUSED','BUDGET_EXHAUSTED'],
    [{requireUserDelivery:true},'WAITING_USER','delivery'],
  ]) {
    const {c,jobs}=await scenario(t,config);
    const s=await c.wake(noModel,{maxTurns:0});
    assert.equal(s.state,state);
    assert.equal(s.userGate?.kind??s.pendingReasons[0],reason);
    assert.equal(s.published,null);
    if(reason!=='delivery') assert.equal(jobs.length,0);
  }
});
