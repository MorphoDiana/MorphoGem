import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {createMasterController,reserveApiEffect} from '../server/server-master-controller.mjs';
import {estimateWorkerJob} from '../scripts/agent-studio-workers.mjs';
import {bindProvider} from '../server/server-ai-keys.mjs';
import {tripoSteps} from '../scripts/agent-route.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {productionBudget} from '../public/production-budget.mjs';

const limits=productionBudget({jobs:32,minutes:30,usd:20,tripo:8});
const part={id:'body',name:'Body',surfaceType:'organic'};
async function planned(t,overrides={},target='part_design',parts=[part]) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-job-budget-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:4}));
  const scope={projectId:'fixture',taskId:uuid()};
  const controller=createMasterController({projectDir,...scope,policy:{feeAuthorized:true},budget:limits,...overrides});
  const state=controller.ledger.state;
  const call=async (action,args)=>{
    const {revision,epoch}=await state();
    const reply=await controller.handle({...scope,epoch,turnId:uuid(),role:'scheduler'},
      {v:1,...scope,action,args,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(reply.ok,reply.error?.code);
    return reply.data;
  };
  const plan=await call('plan',{intent:'production',bomConfirmation:'auto',goal:'Make a model',target,
    wholeViews:'skip',budget:overrides.budget??limits,proposedBom:{parts}});
  return {state,estimate:plan.decision.evidence.estimate,run:async()=>{
    const {operation}=await call('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,until:'one_stage',maxJobs:1});
    await controller.runOperation(operation.operationId);
    return state();
  }};
}

test('API builder shares its job allowance across tool continuations and charges actual usage once',async t=>{
  const model='offline',provider=await bindProvider({providerId:'test',model},async()=>({
    enabled:true,capability:'multimodal',protocol:'openai',model,apiKey:'fixture',baseUrl:'https://example.invalid'}));
  const image={type:'image',mimeType:'image/png',data:encodeRgbaPng(2,2,Buffer.alloc(16,255)).toString('base64')};
  const upper={modelRequests:1,tokens:262144,images:8};
  const totals={modelRequests:5,tokens:262144,images:25,toolCalls:8};
  const sent=[];
  const {run,state}=await planned(t,{accountApi:true,workerTrack:'api',estimateJob:estimateWorkerJob,
    executors:{produce:async(job,{effect})=>{
      const request=(n,length=32000)=>effect('builder-'+n,upper,async()=>({
        value:await provider.request({model,systemPrompt:'',messages:[{role:'user',content:[{type:'text',text:'a'.repeat(length)},image]}]},
          {allowImages:true,reserve:reserveApiEffect,fetchImpl:async()=>{
            sent.push(n);
            return Response.json({model,choices:[{message:{content:'ok'},finish_reason:'stop'}],
              usage:{prompt_tokens:27500,completion_tokens:2500,costMicros:1750}});
          }})}));
      await request(1);
      const held=(await state()).reservations[job.jobId].amount;
      assert.deepEqual(held,{...totals,tokens:232144,images:24,modelRequests:4});
      // Within the single-request ceiling but above the remaining job limit.
      await assert.rejects(request(2,236000),{code:'BUDGET_EXHAUSTED'});
      await request(3);
      await effect('image-1',{images:1,modelRequests:1},async()=>({value:{generated:true}}));
      await request(4);
      await request(5);
      await assert.rejects(request(6),{code:'BUDGET_EXHAUSTED'});
      return {ok:true,head:{id:uuid(),digest:digest(job.jobId),stage:job.stage,partId:job.partId,passed:true}};
    }}});
  const result=await run();
  assert.deepEqual(sent,[1,3,4,5]);
  assert.equal(result.meter.used.modelRequests,5);
  assert.equal(result.meter.used.tokens,120000);
  assert.equal(result.meter.used.costMicros,500000+4*1750);
  assert.equal(result.meter.used.images,5);
  assert.deepEqual(result.reservations,{});
  assert.equal(Object.values(result.operations)[0].state,'succeeded');
});

test('a second API round must independently fit the remaining fee cap',async t=>{
  const amount={modelRequests:1,tokens:262144,images:8};
  const {run}=await planned(t,{accountApi:true,workerTrack:'api',estimateJob:estimateWorkerJob,
    budget:{...limits,maxCostMicros:1000000},executors:{produce:async(job,{effect})=>{
      const send=async()=>{
        const permit=await reserveApiEffect({images:0,tokens:20000,costMicros:600000});
        await permit.settle({usage:{inputTokens:15000,outputTokens:50,costMicros:450000}});
        return {value:'ok'};
      };
      await effect('builder-1',amount,send);
      await effect('builder-2',amount,send);
    }}});
  const result=await run();
  assert.deepEqual(result.pendingReasons,['BUDGET_EXHAUSTED']);
  assert.deepEqual(Object.values(result.externalEffects).map(e=>e.status).sort(),['not_sent','settled']);
  assert.equal(result.meter.used.costMicros,450000);
  assert.equal(result.meter.used.modelRequests,1);
  assert.deepEqual(result.reservations,{});
});

test('an unknown API response freezes its reservation and never refunds the job',async t=>{
  const amount={modelRequests:1,tokens:262144,images:8};
  const {run}=await planned(t,{accountApi:true,workerTrack:'api',estimateJob:()=>amount,
    executors:{produce:async(job,{effect})=>effect('builder-1',amount,async()=>{
      const permit=await reserveApiEffect({images:0,tokens:13000,costMicros:12000});
      await permit.settle({unknown:true});
      throw Error('transport closed');
    })}});
  const result=await run();
  assert.equal(result.state,'RECOVERING');
  const [row]=Object.values(result.externalEffects);
  assert.equal(row.status,'unknown');
  assert.deepEqual(result.reservations[row.effectId].amount,amount);
  assert.equal(result.reservations[row.effectId].unknown,true);
  assert.equal(result.meter.reserved.costMicros,12000);
  assert.equal(result.meter.reserved.tokens,262144);
});

test('Tripo plan and job reserve the same submissions for each route, excluding mirrors and status polls',async t=>{
  const parts=[part,{id:'left',name:'Left',surfaceType:'hard_surface'},
    {id:'right',name:'Right',surfaceType:'hard_surface',mirrorOf:'left',mirrorAxis:'x'}];
  for (const [settings,mesh,paint] of [
    [{},['generate','smart_uv','retexture','export'],['upload_model','smart_uv','retexture','export']],
    [{tripoSmartUv:false},['generate','export'],['upload_model','retexture','export']],
    [{tripoSmartUv:false,tripoQuality:'smart'},['generate','retexture','export'],['upload_model','retexture','export']],
  ]) {
    for(const [stage,steps] of [['tripo_mesh',mesh],['tripo_retexture',paint]]) {
      assert.deepEqual(tripoSteps(stage,settings),steps);
      assert.deepEqual(estimateWorkerJob({stage,kind:'produce'},settings),{tripoCalls:steps.length});
      assert.deepEqual(estimateWorkerJob({stage,kind:'mirror'},settings),{});
    }
    const {estimate}=await planned(t,{settings},'final',parts);
    assert.equal(estimate.tripoCalls,mesh.length+paint.length);
  }
});
