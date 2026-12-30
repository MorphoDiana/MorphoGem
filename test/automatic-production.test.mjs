import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {productionBudget,productionDefaults,estimateProduction} from '../public/production-budget.mjs';
import {createMasterBackend} from '../server/server-blender-agent.mjs';
import {automaticInstructions,createMasterController} from '../server/server-master-controller.mjs';
import {debit,reserveBudget,settleWorkerBudget} from '../server/server-master-ledger.mjs';
import {digest,matchesDefinition} from '../scripts/master-schema.mjs';
import {partStageSequence} from '../scripts/agent-route.mjs';
import {compileJobs,nextQueuedJob} from '../scripts/agent-parallel.mjs';
import {blindCriticPrompt,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';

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

async function scenario(t,overrides={},onProduce,ids=['a','b']) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'auto-mg-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const taskId=randomUUID(),projectId='local',budget=overrides.budget??productionBudget(productionDefaults);
  const jobs=[],heads=new Map();
  const c=createMasterController({projectDir,projectId,taskId,budget,settings:{localModelingOnly:true,concurrency:2},
    policy:{automaticProduction:true,deliveryAuthorized:true},commitPublication:(s,decision)=>{
      assert.equal(s.deliveryApproval,decision.evidenceDigest);
      return {digest:digest('project')};
    },
    verifyJob:(_s,_job,out)=>out,
    executors:{
      produce:async (j,context)=>{
        jobs.push(j.stage);
        const usage=await onProduce?.(j,context);
        const head={id:randomUUID(),digest:digest(j.jobId),stage:j.stage,partId:j.partId,passed:false};
        heads.set(head.id,head);
        return {ok:true,head,missingAudit:true,...(usage && {usage})};
      },
      audit_only:j=>{
        jobs.push('audit '+j.stage);
        return {ok:true,head:{...heads.get(j.sourceId),passed:true},views:['front','left','top','back','right'].map(role=>({role}))};
      },
      mirror:j=>{
        jobs.push('mirror '+j.stage);
        assert.equal(heads.get(j.sourceId)?.partId,j.mirrorOf);
        const head={id:randomUUID(),digest:digest(j.jobId),stage:j.stage,partId:j.partId,passed:false};
        heads.set(head.id,head);
        return {ok:true,head,mirroredFrom:j.sourceId,missingAudit:true};
      },
    },...overrides});
  const parts=ids.map(id=>typeof id==='string'?{id,name:id,surfaceType:id==='a'?'organic':'hard_surface'}:id);
  const p=await c.handle({role:'scheduler',epoch:0,projectId,taskId,turnId:randomUUID()},
    {v:1,projectId,taskId,action:'plan',expectedRevision:0,idempotencyKey:randomUUID(),args:{
      intent:'production',bomConfirmation:'auto',goal:'Finish',target:'final',wholeViews:'required',
      budget,proposedBom:{parts}}});
  assert.ok(p.ok,JSON.stringify(p.error));
  return {c,jobs};
}
const noModel={capabilities(){throw Error('Unexpected paid scheduler call');}};

test('assembled clay runs 7 sources and 4 mirrors with independent reviews, joins and publishes once',async t=>{
  const ids=['base','seat','arch','a','b','c','d'];
  const mirrored=ids.slice(3).map(id=>({id:'other_'+id,name:'other '+id,mirrorOf:id,mirrorAxis:'x',
    surfaceType:id==='a'?'organic':'hard_surface'}));
  const {c,jobs}=await scenario(t,{settings:{localModelingOnly:true,deliveryMode:'assembled_clay',clayThreshold:90,concurrency:4}},
    undefined,[...ids,...mirrored]);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED',JSON.stringify(s.pendingReasons));
  assert.equal(s.plan.deliveryMode,'assembled_clay');
  for (const id of s.plan.partIds) {
    assert.deepEqual(s.plan.routes[id],ids.includes(id)?['part_design','part_views','clay']:['clay']);
    assert.equal(s.audits[s.bindings[id+':clay']],'passed');
  }
  assert.equal(s.meter.used.tripoCalls,0);
  assert.equal(jobs.length,56);
  assert.equal(jobs.filter(k=>k==='audit clay').length,11);
  assert.equal(jobs.filter(k=>k==='mirror clay').length,4);
  assert.deepEqual(jobs.slice(-4),['assembly','audit assembly','final','audit final']);
  assert.ok(s.published.digest);
});

test('clay delivery keeps final surface scoring and independent vetoes, including single-part delivery',async t=>{
  const settings={deliveryMode:'assembled_clay',localModelingOnly:true};
  const {c,jobs}=await scenario(t,{settings},undefined,['a']);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.deepEqual(jobs.slice(-4),['clay','audit clay','final','audit final']);
  assert.match(blindCriticPrompt('final',settings),/Clay surface finish/);
  assert.doesNotMatch(blindCriticPrompt('final',settings),/texture fidelity/);
  assert.match(blindCriticPrompt('final',{deliveryMode:'full'}),/texture fidelity/);
  const response={proof:'123456',rubric:{proportions:10,integrity:10,appearance:6},defects:[],summary:'poor bevels'};
  const result=evaluateBlindCriticResponse('final','123456',JSON.stringify(response));
  assert.equal(result.rubricVeto,true);
});

test('queue favors missing reviews then sources with mirrors, ages waiting peers and guards rejected identical mirrors',()=>{
  const parts=['seat','source','copy'].map(id=>({id,surfaceType:'hard_surface',...(id==='copy' && {mirrorOf:'source'})}));
  const s={inputVersion:randomUUID(),planId:randomUUID(),activeBomId:randomUUID(),
    bom:{parts},plan:{partIds:parts.map(p=>p.id),routes:{seat:['clay'],source:['clay'],copy:['clay']}},
    branches:{},heads:{},audits:{},bindings:{},meter:{used:{activeMs:0}}};
  const op={pipeline:true,until:'next_milestone',partIds:s.plan.partIds};
  op.jobs=compileJobs(s,op);
  assert.equal(nextQueuedJob(s,op).partId,'source');
  op.jobs[0].readyActiveMs=61000;
  assert.equal(nextQueuedJob(s,op).partId,'seat');
  op.jobs.push({kind:'audit_only',status:'queued',partId:'checked',readyActiveMs:120000});
  assert.equal(nextQueuedJob(s,op).partId,'checked');
  for (const id of ['seat','source','copy']) {
    s.bindings[id+':clay']=id;
    s.heads[id]={id,stage:'clay',partId:id,passed:id!=='copy'};
  }
  s.audits.copy='failed';
  s.details={copy:{receipt:{mirroredFrom:'source',mirrorAxis:'x'}}};
  assert.equal(compileJobs(s,op).length,0);
  s.audits.copy='missing';
  assert.equal(compileJobs(s,op)[0].kind,'audit_only');
  s.audits.copy='failed';
  s.heads.changed={...s.heads.source,id:'changed'};
  s.bindings['source:clay']='changed';
  assert.equal(compileJobs(s,op)[0].sourceId,'changed');
});
const cliTokens={workerTrack:'cli',estimateJob:()=>({tokens:262144,modelRequests:1,toolCalls:8})};
test('disabling the CLI job token check records both ice build overruns and keeps independent review',async t=>{
  const {c,jobs}=await scenario(t,{...cliTokens,track:'api',continuous:true,tokenBudgetCheck:false},
    j=>j.stage==='clay'?{tokens:j.partId==='a'?384657:284283,modelRequests:1,toolCalls:3}:undefined);
  await c.wake(noModel,{maxTurns:0});
  const s=await c.ledger.state();
  assert.equal(s.state,'COMPLETED');
  assert.equal(s.meter.tokenBudgetCheck,false);
  assert.equal(s.meter.used.tokens,384657+284283);
  assert.equal(s.meter.reserved.tokens,0);
  assert.deepEqual(s.reservations,{});
  assert.equal(jobs.filter(k=>k==='audit clay').length,2);
  const clay=Object.values(s.operations).flatMap(o=>o.jobs).filter(j=>j.kind==='produce' && j.stage==='clay');
  assert.equal(clay.length,2);
  for(const j of clay) {
    assert.equal(j.observedTokenOverrun,j.partId==='a'?122513:22139);
    assert.equal(j.budgetIssue,undefined);
    assert.equal(j.status,'succeeded');
    assert.equal(s.audits[j.headId],'passed');
  }
});
test('default enforces CLI reservation and a trusted resume can change it without refunding usage',async t=>{
  const {c}=await scenario(t,cliTokens,()=>({tokens:384657}));
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  const {projectId,taskId,epoch}=s;
  const ui={projectId,taskId,epoch,trusted:true,source:'ui',role:'scheduler',turnId:randomUUID()};
  const stopped=await c.handle(ui,{v:1,action:'status',projectId,taskId,args:{}});
  assert.equal(stopped.data.blockedStages[0].tokenOverrun,122513);
  const resume={type:'UserDecision',eventId:randomUUID(),scope:'resume',option:'resume',
    gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
    expectedRevision:s.revision,authorizationId:randomUUID(),expiresAt:new Date(Date.now()+60000).toISOString(),tokenBudgetCheck:false};
  await assert.rejects(c.deliverTrustedEvent(ui,{...resume,tokenBudgetCheck:'false'}),{code:'INVALID_REQUEST'});
  await assert.rejects(c.deliverTrustedEvent(ui,{...resume,option:'approve'}),{code:'INVALID_REQUEST'});
  await assert.rejects(c.deliverTrustedEvent(ui,{...resume,expectedRevision:s.revision-1}),{code:'REVISION_CONFLICT'});
  assert.notEqual((await c.ledger.state()).meter.tokenBudgetCheck,false);
  await c.deliverTrustedEvent(ui,resume);
  assert.equal((await c.deliverTrustedEvent(ui,resume)).replayed,true);
  const status=await c.handle(ui,{v:1,action:'status',projectId,taskId,args:{}});
  assert.equal(status.data.budget.tokenBudgetCheck,false);
  assert.deepEqual(status.data.budget.used,s.meter.used);
  assert.deepEqual(status.data.budget.limit,s.meter.limit);
  const job=Object.values((await c.ledger.state()).operations)[0].jobs[0];
  assert.equal(job.errorCode,'BUDGET_EXHAUSTED');
  assert.equal(job.budgetOverrun.tokens,122513);
  assert.equal(job.headId,undefined);
});
for(const [label,cfg,usage] of [
  ['API worker',{workerTrack:'api'},{tokens:384657}],
  ['unidentified worker',{workerTrack:undefined},{tokens:384657}],
  ['task token limit',{}, {tokens:productionBudget(productionDefaults).maxTokens+1}],
  ['mixed limits',{continuous:true},{tokens:384657,modelRequests:2}],
  ['fee limit',{continuous:true},{tokens:384657,costMicros:1}],
  ['Tripo allowance',{continuous:true},{tokens:384657,tripoCalls:1}],
]) test('CLI token opt-out preserves '+label,async t=>{
  const {c}=await scenario(t,{...cliTokens,track:'cli',tokenBudgetCheck:false,...cfg},()=>usage);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  const job=Object.values(s.operations)[0].jobs[0];
  assert.equal(job.errorCode,'BUDGET_EXHAUSTED');
  assert.equal(job.observedTokenOverrun,undefined);
  assert.equal(s.meter.used.tokens,usage.tokens);
  assert.equal(s.meter.reserved.tokens,0);
});
test('continuous production crosses work limits and still requires review and publication beyond round three',async t=>{
  const {c,jobs}=await scenario(t,{continuous:true,settings:{localModelingOnly:true,maxIterations:1},
    estimateJob:()=>({images:1,modelRequests:1,tokens:50,toolCalls:2})});
  await c.ledger.transaction(({s,commit})=>{
    const {limit,used}=s.meter;
    for (const key of ['activeMs','modelRequests','jobs','images','toolCalls','tokens','decisionTurns'])
      used[key]=limit['max'+key[0].toUpperCase()+key.slice(1)];
    used.attempts={'root:whole_views':5,'root:whole_views:audit':5,'a:part_design':5,'a:part_design:audit':5};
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
  assert.equal(s.meter.used.attempts['a:part_design'],6);
  assert.equal(s.meter.used.attempts['a:part_design:audit'],6);
  assert.deepEqual(jobs.slice(-4),['assembly','audit assembly','final','audit final']);
  assert.ok(s.published.digest);
  assert.deepEqual(s.reservations,{});
});

test('an explicit review budget stop can opt in, reload and continue the same plan without resetting usage',async t=>{
  const {c,jobs}=await scenario(t,{budget:{...productionBudget(productionDefaults),maxAttemptsPerStage:4}});
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used.attempts['root:whole_views:audit']=4;
    commit('JobSettled');
  });
  const stopped=await c.wake(noModel);
  const {projectId,taskId,epoch}=stopped;
  const ui={projectId,taskId,epoch,trusted:true,source:'ui',role:'scheduler'};
  const status=async()=> (await c.handle({...ui,turnId:randomUUID()},{v:1,action:'status',projectId,taskId,args:{}})).data;
  assert.deepEqual((await status()).stageBudget,{stage:'whole_views',partId:null,kind:'audit_only',used:4,limit:4});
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
  assert.deepEqual(jobs,['whole_views']);
  await resume(enabled);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.equal(s.meter.used.attempts['root:whole_views'],1);
  assert.equal(s.meter.used.attempts['root:whole_views:audit'],5);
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
test('automatic builds overlap independent clay jobs and refill a free slot across stages',async t=>{
  const {withWorker}=createMasterBackend({projectPath:'test.mgem'});
  const both=Promise.withResolvers(),paint=Promise.withResolvers(),active=new Set();
  let peak=0,mixed=false;
  const {c}=await scenario(t,{withWorker},async job=>{
    if (job.stage==='clay') {
      active.add(job.partId);
      peak=Math.max(peak,active.size);
      if (active.size===2) both.resolve();
      await both.promise;
      if (job.partId==='a') await paint.promise;
      active.delete(job.partId);
    }
    if (job.stage==='coloring' && job.partId==='b') {
      mixed=active.has('a');
      paint.resolve();
    }
  });
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED');
  assert.equal(peak,2);
  assert.ok(mixed);
  assert.equal(s.meter.used.jobs,26);
  assert.equal(s.meter.used.parallel,0);
});
function singleStep(c) {
  return async function step(partIds) {
    const s=await c.ledger.state();
    const {projectId,taskId,epoch,planId}=s;
    const reply=await c.handle({role:'scheduler',epoch,projectId,taskId,turnId:randomUUID()},
      {v:1,projectId,taskId,action:'advance',expectedRevision:s.revision,idempotencyKey:randomUUID(),
        args:{planId,until:'one_stage',maxJobs:partIds?.length??8,...(partIds && {partIds}),
          ...(s.pendingDecision && {decisionId:s.pendingDecision.decisionId})}});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    const {operationId}=reply.data.operation;
    await c.runOperation(operationId);
    return (await c.ledger.state()).operations[operationId];
  };
}
test('a new image awaiting approval cannot block an independent pending audit',async t=>{
  let paidOnly=false;
  const {c}=await scenario(t,{budget:{...productionBudget(productionDefaults),maxCostMicros:10000000},
    checkDispatch(jobs,options) {
      if (paidOnly && options.requireFeeApproval && jobs.some(j=>j.kind==='produce' && j.stage==='part_design'))
        throw Object.assign(Error('image approval'),{code:'APPROVAL_REQUIRED'});
    }});
  const step=singleStep(c);
  await step();
  await step();
  await step(['a']);
  paidOnly=true;
  const batch=await step(['a','b']);
  assert.deepEqual(batch.jobs.map(j=>[j.partId,j.kind,j.status]),[['a','audit_only','succeeded']]);
  const s=await c.ledger.state();
  assert.equal(s.audits[s.bindings['a:part_design']],'passed');
  assert.equal(s.bindings['b:part_design'],undefined);
  assert.equal(s.meter.used.attempts['b:part_design'],undefined);
  await assert.rejects(step(['b']),/APPROVAL_REQUIRED/);
  assert.equal((await c.ledger.state()).userGate.kind,'fee');
});
test('automatic one-stage repair runs three clay jobs alongside two coloring jobs in the selected scope',async t=>{
  const parts=['dais','seat','arch','piers','flags'];
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:8},
    budget:{...productionBudget(productionDefaults),maxParallel:8}},undefined,[...parts,'outside']);
  const step=singleStep(c);
  for (let i=0;i<6;i++) await step(); // whole views, designs and part views, with reviews
  await step(['dais','piers']);
  await step(['dais','piers']);
  const batch=await step(parts);
  assert.deepEqual(batch.jobs.map(j=>[j.partId,j.stage]),[
    ['dais','coloring'],['seat','clay'],['arch','clay'],['piers','coloring'],['flags','clay']]);
  assert.equal(batch.claimed,5);
  assert.ok(batch.jobs.every(j=>j.status==='succeeded'));
  assert.equal((await c.ledger.state()).bindings['outside:clay'],undefined);
});
test('a rejected clay audit holds just its part and independent work can finish within the grant',async t=>{
  const {c}=await scenario(t,{verifyJob:(_s,j,result)=>{
    if (j.stage==='clay' && j.partId==='a' && j.kind==='audit_only') result.head.passed=false;
    return result;
  }});
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.deepEqual(s.pendingDecision.evidence.failed,['a']);
  assert.deepEqual(s.pendingDecision.evidence.succeeded,['b']);
  assert.equal(s.meter.used.attempts['a:clay'],1);
  assert.equal(s.audits[s.bindings['a:clay']],'failed');
  assert.equal(s.bindings['a:coloring'],undefined);
  assert.equal(s.audits[s.bindings['b:material']],'passed');
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.published,null);
});
for (const stage of ['part_design','clay','coloring','material']) test('local timeout in '+stage+' frees a slot without replaying its ticket',async t=>{
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:1},
    verifyJob:(_s,j,result)=>j.partId==='a' && j.stage===stage && j.kind==='produce'?{ok:false,code:'TIMEOUT'}:result});
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingReasons,['TIMEOUT']);
  assert.deepEqual(s.pendingDecision.evidence.failed,['a']);
  assert.equal(s.meter.used.attempts['a:'+stage],1);
  assert.equal(s.audits[s.bindings['b:material']],'passed');
  assert.equal(s.bindings['a:'+stage],undefined);
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.published,null);
});

test('guided local plans advertise parallel grants without relaxing stage confirmations',()=>{
  const plan={partIds:['a','b'],routes:{a:['part_views','clay'],b:['part_views','clay']}};
  const state={plan,policy:{autoAdvance:true}};
  assert.match(automaticInstructions(state,false).instruction,/next_milestone/);
  assert.doesNotMatch(automaticInstructions({...state,policy:{confirmEachStage:true}},false).instruction,/next_milestone/);
  plan.routes.b.push('tripo_mesh');
  assert.doesNotMatch(automaticInstructions(state,false).instruction,/next_milestone/);
});

for(const hook of ['beforeClaim','verifyJob']) test('a paint-only input change leaves peer clay dispatchable at '+hook,async t=>{
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:1},[hook](_s,j,result){
    if(j.stage==='coloring' && j.kind==='audit_only')
      throw Object.assign(Error('paint changed'),{code:'INPUT_CHANGED',field:'coloringThreshold'});
    if (hook==='verifyJob') return result;
  }});
  const step=singleStep(c);
  for(let i=0;i<6;i++) await step();
  for(let i=0;i<3;i++) await step(['a']);
  const before=await c.ledger.state();
  const batch=await step(['a','b']);
  assert.deepEqual(batch.jobs.map(j=>[j.partId,j.kind,j.stage,j.status]),[
    ['a','audit_only','coloring','failed'],['b','produce','clay','succeeded']]);
  const s=await c.ledger.state();
  assert.equal(s.state,'PAUSED');
  assert.equal(s.meter.used.jobs,before.meter.used.jobs+(hook==='verifyJob'?2:1));
  assert.deepEqual(s.pendingReasons,['INPUT_CHANGED']);
  assert.equal(s.bindings['a:coloring'],before.bindings['a:coloring']);
  assert.equal(s.audits[s.bindings['a:coloring']],'missing');
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.wakeQueue.at(-1).decisionId,s.pendingDecision.decisionId);
  assert.equal(s.wakeQueue.at(-1).reason,'PAUSED');
  // The fixture advanced earlier operations manually. None of their older
  // unclaimed notifications can start a scheduler turn during this pause.
  assert.equal(await c.claimWake(),null);
  assert.ok((await c.ledger.state()).wakeQueue.every(w=>w.status==='consumed'));
});

test('an unavailable view provider cannot strand a sibling ready to build clay',async t=>{
  let offline=false;
  const {c}=await scenario(t,{checkDispatch(jobs){
    if (offline && jobs.some(j=>j.kind==='produce' && j.stage==='part_views'))
      throw Object.assign(Error('offline'),{code:'PROVIDER_UNAVAILABLE'});
  }});
  const step=singleStep(c);
  for(let i=0;i<4;i++) await step();
  await step(['a']);
  await step(['a']);
  offline=true;
  const batch=await step(['b','a']);
  assert.deepEqual(batch.jobs.map(j=>[j.partId,j.stage]),[['a','clay']]);
  assert.equal((await c.ledger.state()).meter.used.attempts['b:part_views'],undefined);
});

for(const permanent of [false,true]) test('local clay INTERNAL preserves parallel siblings and retries once, permanent='+permanent,async t=>{
  let count=0;
  const ids=['dice','base','flags','arch','seat'];
  const {c}=await scenario(t,{track:'cli',workerTrack:'cli',settings:{localModelingOnly:true,concurrency:2}},
    j=>{
      if (j.partId==='dice' && j.stage==='clay' && (++count===1 || permanent)) throw Error('local worker exited');
    },ids);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(count,2);
  for (const id of ids.slice(1)) {
    assert.equal(s.audits[s.bindings[id+':material']],'passed');
    assert.equal(s.meter.used.attempts[id+':clay'],1);
  }
  assert.equal(s.meter.used.attempts['dice:clay'],2);
  assert.equal(s.meter.used.parallel,0);
  assert.deepEqual(s.reservations,{});
  if (permanent) {
    assert.equal(s.state,'PAUSED');
    assert.deepEqual(s.pendingReasons,['INTERNAL']);
    assert.deepEqual(s.pendingDecision.evidence.failed,['dice']);
    assert.equal(s.bindings['dice:coloring'],undefined);
    assert.equal(s.published,null);
    assert.equal((await c.wake(noModel,{maxTurns:0})).meter.used.jobs,s.meter.used.jobs);
  } else assert.equal(s.state,'COMPLETED');
});

test('a pending local review interrupted by INTERNAL only repeats the review',async t=>{
  const {c}=await scenario(t,{track:'cli',workerTrack:'cli',settings:{localModelingOnly:true,concurrency:1}});
  const step=singleStep(c);
  for(let i=0;i<3;i++) await step();
  const s=await c.ledger.state();
  const {taskId,projectId,epoch,planId,pendingDecision}=s;
  const accepted=await c.handle({role:'scheduler',epoch,projectId,taskId,turnId:randomUUID()},
    {v:1,projectId,taskId,action:'advance',expectedRevision:s.revision,idempotencyKey:randomUUID(),
      args:{planId,until:'next_milestone',maxJobs:64,...(pendingDecision && {decisionId:pendingDecision.decisionId})}});
  const id=accepted.data.operation.operationId;
  const j=await c.claimJob(id);
  assert.equal(j.kind,'audit_only');
  await c.settleJob(j,{ok:false,code:'INTERNAL'});
  const failed=await c.ledger.state();
  assert.equal(failed.audits[j.sourceId],'missing');
  const done=await c.wake(noModel,{maxTurns:0});
  assert.equal(done.state,'COMPLETED');
  assert.equal(done.bindings[j.partId+':part_design'],j.sourceId);
  assert.equal(done.audits[j.sourceId],'passed');
  assert.equal(done.meter.used.attempts[j.partId+':part_design'],1);
});

for(const fault of ['no_image','RUNTIME_INCOMPATIBLE']) test('a local CLI sheet fault releases its lane without replaying '+fault,async t=>{
  let attempts=0;
  const {c}=await scenario(t,{track:'cli',workerTrack:'cli',settings:{localModelingOnly:true,concurrency:1}},
    async(j,ctx)=>{
      if(j.partId!=='a'||j.stage!=='part_views') return;
      attempts++;
      if (fault==='no_image') await ctx.effect('image_cli-1',{},async()=>({value:{generated:false,reason:'no_image'}}));
      throw Object.assign(Error('no sheet'),{code:fault==='no_image'?'PROVIDER_UNAVAILABLE':fault});
    });
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(attempts,1);
  assert.equal(s.audits[s.bindings['b:material']],'passed');
  assert.equal(s.state,'PAUSED');
  assert.equal(s.bindings['a:clay'],undefined);
  assert.deepEqual(s.pendingDecision.evidence.failed,['a']);
  assert.equal(s.meter.used.parallel,0);
});

test('12 local parts: a failed clay lane is refilled before its seven peers settle',{timeout:90000},async t=>{
  const ids=['base','dice','gate','seat','walls','arch','piers','dais','arms','flags','fittings','tubes'];
  const full=Promise.withResolvers(),refilled=Promise.withResolvers(),active=new Set(),calls=[];
  let peak=0,first;
  const {c}=await scenario(t,{track:'cli',workerTrack:'cli',settings:{localModelingOnly:true,concurrency:8}},
    async (j,context)=>{
      if(j.partId==='tubes' && j.stage==='part_views') {
        await context.effect('image_cli-1',{},async()=>({value:{generated:false,reason:'no_image'}}));
        throw Object.assign(Error('no sheet'),{code:'PROVIDER_UNAVAILABLE'});
      }
      if (j.stage!=='clay') return;
      const index=calls.push(j.partId);
      active.add(j.partId);
      peak=Math.max(peak,active.size);
      if(index===8) full.resolve();
      if(index===1) {
        first=j.partId;
        await full.promise;
        active.delete(j.partId);
        throw Error('local worker exited');
      }
      if(index===9) refilled.resolve(active.size);
      await refilled.promise;
      active.delete(j.partId);
    },ids);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(peak,8);
  assert.equal(await refilled.promise,8);
  assert.equal(new Set(calls.slice(0,9)).size,9);
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingDecision.evidence.failed,['tubes']);
  assert.equal(s.meter.used.attempts['tubes:part_views'],1);
  assert.equal(s.bindings['tubes:clay'],undefined);
  for (const id of ids.slice(0,-1)) {
    assert.equal(s.meter.used.attempts[id+':clay'],id===first?2:1);
    assert.equal(s.audits[s.bindings[id+':material']],'passed');
  }
  assert.equal(s.meter.used.parallel,0);
  assert.deepEqual(s.reservations,{});
  assert.equal(s.published,null);
});

test('an exhausted clay stage cannot consume or strand a free lane',async t=>{
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:1},
    stageLimit:j=>j.partId==='a' && j.stage==='clay'?0:Infinity});
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  assert.equal(s.pauseBudgetIssue,'stage');
  assert.equal(s.meter.used.attempts['a:clay'],undefined);
  assert.equal(s.audits[s.bindings['b:material']],'passed');
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.published,null);
});

test('an unknown external result still freezes the operation before dispatching another part',async t=>{
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:1},
    verifyJob:(_s,j,result)=>j.partId==='a' && j.stage==='clay'?{ok:false,unknown:true}:result});
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'RECOVERING');
  assert.equal(s.meter.used.attempts['b:clay'],undefined);
  assert.equal(s.branches['a:clay'].heldPart,undefined);
  assert.equal(s.published,null);
});

test('after one clay timeout eight other branches can occupy every slot', {timeout:60000},async t=>{
  const ids=Array.from({length:10},(_,i)=>'piece'+i);
  const active=new Set(),full=Promise.withResolvers();
  let peak=0;
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:8},
    budget:{...productionBudget(productionDefaults),maxParallel:8,maxJobs:200},
    verifyJob:(_s,j,result)=>j.partId===ids[0] && j.stage==='clay'?{ok:false,code:'TIMEOUT'}:result},
    async job=>{
      if(job.stage!=='coloring') return;
      active.add(job.partId);
      peak=Math.max(peak,active.size);
      if(active.size===8) full.resolve();
      await full.promise;
      active.delete(job.partId);
    },ids);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(peak,8);
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingDecision.evidence.failed,[ids[0]]);
  assert.equal(s.meter.used.attempts['piece0:clay'],1);
  assert.equal(s.bindings['piece0:coloring'],undefined);
  for (const id of ids.slice(1)) assert.equal(s.audits[s.bindings[id+':material']],'passed');
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.published,null);
});

test('ten parts keep eight slots occupied and never dispatch a second job on a busy branch',async t=>{
  const ids=Array.from({length:10},(_,i)=>'piece'+i);
  const active=new Set(),seen=new Set(),full=Promise.withResolvers();
  let peak=0,duplicate=false;
  const {c}=await scenario(t,{settings:{localModelingOnly:true,concurrency:8},
    budget:{...productionBudget(productionDefaults),maxParallel:8,maxJobs:200}},async job=>{
    if (!job.partId) return;
    const key=job.partId+':'+job.stage;
    if (active.has(job.partId)||seen.has(key)) duplicate=true;
    seen.add(key);
    active.add(job.partId);
    peak=Math.max(peak,active.size);
    if (active.size===8) full.resolve();
    await full.promise;
    active.delete(job.partId);
  },ids);
  const s=await c.wake(noModel,{maxTurns:0});
  assert.equal(s.state,'COMPLETED',JSON.stringify(s.pendingReasons));
  assert.equal(duplicate,false);
  assert.equal(peak,8);
  assert.equal(seen.size,50);
  assert.equal(s.meter.used.parallel,0);
  assert.deepEqual(s.reservations,{});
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
test('an explicit stage ceiling pauses before any worker or scheduler call',async t=>{
  const {c,jobs}=await scenario(t,{budget:{...productionBudget(productionDefaults),maxAttemptsPerStage:4}});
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
  assert.equal(status.data.stageBudget.limit,s.meter.limit.maxAttemptsPerStage);
  assert.equal(status.data.stageBudget.viewRoundsExhausted,undefined);
  assert.equal(status.data.resumeGate,null);
  assert.equal(status.data.budget.used.jobs,0);
  assert.equal(jobs.length,0);
  assert.equal((await c.wake(noModel)).revision,s.revision);
  const extended=await c.enableContinuous();
  assert.equal(extended.meter.continuous,true);
  assert.equal(extended.state,'PAUSED');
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
