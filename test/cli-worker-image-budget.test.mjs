import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {createMasterController} from '../server/server-master-controller.mjs';
import {estimateWorkerJob,runWorkerBuilderTurn,workerImageEffect} from '../scripts/agent-studio-workers.mjs';
import {createMockAgentRuntime,createWorkerExecutor} from '../server/server-agent-runtime.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {productionBudget} from '../public/production-budget.mjs';

const estimate=job=>estimateWorkerJob(job,{},'cli');
const legacyRoles=['front','left','right','back'];
const whole={kind:'produce',stage:'whole_views',roles:legacyRoles};

async function runBuilder(job,produce,track='cli',start=true) {
  const roles=['front','left','right','back'];
  const runtime=createMockAgentRuntime([async function* (turn,responses) {
    if (!start) throw Object.assign(Error('offline'),{code:'PROVIDER_UNAVAILABLE'});
    yield {type:'start'};
    yield {type:'tool_call',callId:uuid(),name:'worker_generate_views',args:{kind:job.stage,roles,brief:'fixture'}};
    yield {type:'tool_result',callId:responses[0].callId,ok:true};
    yield {type:'usage',inputTokens:1200,outputTokens:34,costMicros:0};
    yield {type:'end',reason:'stop',result:{role:'builder',jobId:job.jobId,outcome:'submitted',draftId:responses[0].result.draftId}};
  }],{track});
  const worker=createWorkerExecutor(job,{route:{track},produce});
  const turn={taskId:uuid(),turnId:uuid(),epoch:job.epoch,role:'builder',tools:worker.tools,job};
  try { return await runWorkerBuilderTurn(runtime,turn,worker,track); }
  finally { await runtime.close(); }
}

test('only an actually launched CLI image builder charges a failed turn and identifies a job ceiling',async()=>{
  const job={...whole,jobId:uuid(),epoch:1,baseDigest:digest('bom'),upperBound:{modelRequests:1}};
  const image=workerImageEffect(job,'cli',()=>assert.fail());
  const exhausted=await runBuilder(job,()=>image('cli',()=>assert.fail()));
  assert.equal(exhausted.code,'BUDGET_EXHAUSTED');
  assert.equal(exhausted.budgetIssue,'job');
  assert.deepEqual(exhausted.usage,{modelRequests:1,toolCalls:1});
  const fail=()=>{throw Object.assign(Error('offline'),{code:'PROVIDER_UNAVAILABLE'});};
  const failed=await runBuilder(job,fail);
  assert.equal(failed.code,'PROVIDER_UNAVAILABLE');
  assert.equal(failed.budgetIssue,undefined);
  assert.deepEqual(failed.usage,{modelRequests:1,toolCalls:1});
  await assert.rejects(runBuilder(job,fail,'cli',false),{code:'PROVIDER_UNAVAILABLE'});
  await assert.rejects(runBuilder(job,fail,'api'),{code:'PROVIDER_UNAVAILABLE'});
});

test('a scoped CLI part repair can correct its roles in the same turn before one submission',async()=>{
  const job={kind:'produce',stage:'part_views',partId:'cap',jobId:uuid(),epoch:1,baseDigest:digest('design'),
    roles:legacyRoles,viewEdit:{redrawViews:['front','back']},upperBound:{modelRequests:13}};
  const head=uuid(),name='worker_generate_views',args={kind:job.stage,brief:'fix the cap',roles:['back','front']};
  let count=0;
  const worker=createWorkerExecutor(job,{route:{track:'cli'},produce:async(ticket,input)=>{
    count++;
    assert.deepEqual(ticket.viewEdit,job.viewEdit);
    assert.deepEqual(input.roles,legacyRoles);
    return {id:head,stage:job.stage,partId:job.partId,digest:digest('cap')};
  }});
  for(const invalid of [{roles:['left','top']},{roles:['front']},{brief:''},{extra:true}])
    await assert.rejects(worker.execute({callId:uuid(),name,args:{...args,...invalid}}),{code:'INVALID_REQUEST'});
  const runtime=createMockAgentRuntime([async function* (turn,responses) {
    yield {type:'start'};
    const first=uuid();
    yield {type:'tool_call',name,callId:first,args};
    assert.equal(count,0);
    assert.equal(responses[0].result.error.code,'INVALID_REQUEST');
    assert.ok(responses[0].result.error.message.includes(JSON.stringify(legacyRoles)));
    yield {type:'tool_result',callId:first,ok:false};
    yield {type:'tool_call',name,callId:uuid(),args:{...args,roles:legacyRoles}};
    yield {type:'tool_result',callId:responses[1].callId,ok:true};
    yield {type:'usage',inputTokens:1500,outputTokens:44,costMicros:0};
    yield {type:'end',reason:'stop',result:{role:'builder',jobId:job.jobId,outcome:'submitted',draftId:responses[1].result.draftId}};
  }],{track:'cli'});
  const turn={taskId:uuid(),turnId:uuid(),epoch:job.epoch,role:'builder',tools:worker.tools,job};
  try {
    const result=await runWorkerBuilderTurn(runtime,turn,worker,'cli');
    assert.equal(result.head.id,head);
    assert.deepEqual(result.usage,{tokens:1544,modelRequests:1,toolCalls:2});
    assert.equal(count,1);
  } finally { await runtime.close(); }
});

test('CLI allowance includes the builder only for image stages that run it',()=>{
  for (const [stage,localRepaint,cli,api] of [
    ['whole_views',false,18,12],['part_views',false,13,8],['part_design',false,6,5],
    ['coloring',true,37,16],['coloring',false,16,16],['clay',false,4,4],['assembly',false,4,4],
  ]) {
    const job={kind:'produce',stage,localRepaint};
    assert.equal(estimate(job).modelRequests,cli);
    assert.equal(estimateWorkerJob(job,{},'api').modelRequests,api);
  }
  assert.deepEqual(estimate({...whole,kind:'audit_only'}),{});
  assert.deepEqual(estimate({...whole,stage:'material'}),{});
  assert.deepEqual(estimate({...whole,stage:'final'}),{});
});

test('image attempts share a ceiling across channels and leave room on older CLI tickets',()=>{
  const sent=[];
  const effect=(step,amount,send)=>{sent.push(step);return send();};
  const image=workerImageEffect({...whole,upperBound:{modelRequests:8}},'cli',effect);
  for (let n=0;n<7;n++) image(n%2?'api':'cli',()=>{});
  assert.throws(()=>image('api',()=>assert.fail()),{code:'BUDGET_EXHAUSTED',field:'image_attempts'});
  assert.equal(sent.length,7);
  assert.equal(sent[6],'image_cli-7');
  for (const [stage,track] of [['coloring','cli'],['whole_views','api']]) {
    const generate=workerImageEffect({...whole,stage,upperBound:{modelRequests:1}},track,effect);
    assert.equal(generate('cli',()=>true),true);
  }
});

test('a refused pre-send image reservation leaves the attempt for the CLI and never reuses a step ID',async()=>{
  const steps=[];
  const generate=workerImageEffect({...whole,upperBound:{modelRequests:2}},'cli',async(step,upper,send)=>{
    steps.push(step);
    if (step==='image-1') throw Object.assign(Error('pre-send'),{code:'BUDGET_EXHAUSTED',field:'image_api'});
    return send();
  });
  await assert.rejects(generate('api',()=>assert.fail()),{field:'image_api'});
  assert.equal(await generate('cli',()=>true),true);
  assert.throws(()=>generate('cli',()=>assert.fail()),{field:'image_attempts'});
  assert.deepEqual(steps,['image-1','image_cli-2']);
});

for (const attempts of [8,12]) test(`four views with ${attempts} image attempts settle one CLI builder request`,async t=>{
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-cli-image-budget-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:4}));
  const scope={projectId:'fixture',taskId:uuid()};
  const budget=productionBudget({jobs:32,minutes:30,usd:20,tripo:0});
  let held,sent=0;
  const controller=createMasterController({projectDir,...scope,budget,policy:{feeAuthorized:true},wholeRoles:legacyRoles,
    accountApi:true,workerTrack:'cli',estimateJob:estimate,executors:{produce:async(job,{effect})=>{
      const generate=workerImageEffect(job,'cli',effect);
      for (let i=1;i<=attempts;i++) {
        const generated=i%(attempts/4)===0;
        await generate(generated && attempts===12?'api':'cli',async()=>{
          sent++;
          return {value:{generated,reason:generated?null:'503'}};
        });
      }
      held=(await controller.ledger.state()).reservations[job.jobId].amount.modelRequests;
      if (attempts===12) assert.throws(()=>generate('api',()=>assert.fail()),{code:'BUDGET_EXHAUSTED'});
      const r=await runBuilder(job,()=>({id:uuid(),stage:job.stage,digest:digest(job.jobId)}));
      return {...r,head:{...r.head,stage:job.stage,digest:digest(job.jobId),passed:true},
        views:['front','left','right','back'].map(role=>({role}))};
    }}});
  const call=async (action,args)=>{
    const {revision,epoch}=await controller.ledger.state();
    const reply=await controller.handle({...scope,epoch,turnId:uuid(),role:'scheduler'},
      {v:1,...scope,action,args,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(reply.ok,reply.error?.code);
    return reply.data;
  };
  const plan=await call('plan',{intent:'production',bomConfirmation:'auto',goal:'Make a model',target:'whole_views',
    wholeViews:'required',budget,proposedBom:{parts:[{id:'body',name:'Body',surfaceType:'hard_surface'}]}});
  const {operation}=await call('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,until:'one_stage',maxJobs:1});
  const before=(await controller.ledger.state()).meter.used.toolCalls;
  await controller.runOperation(operation.operationId);
  const result=await controller.ledger.state();
  assert.equal(sent,attempts);
  assert.equal(held,13-attempts);
  assert.equal(result.meter.used.modelRequests,attempts+1);
  assert.equal(result.meter.used.images,attempts);
  assert.equal(result.meter.used.tokens,1234);
  assert.equal(result.meter.used.toolCalls,before+1);
  assert.equal(result.meter.used.costMicros,attempts===12?2000000:0);
  assert.equal(result.meter.used.parallel,0);
  assert.deepEqual(result.reservations,{});
  assert.equal(Object.keys(result.externalEffects).length,attempts);
  assert.equal(result.operations[operation.operationId].jobs[0].status,'succeeded');
  assert.equal(result.pendingDecision.kind,'WHOLE_VIEWS_READY');
});
