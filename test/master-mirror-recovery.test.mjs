import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {productionBudget,productionDefaults,wholeViewOrder} from '../public/production-budget.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {matchingMirrorAudit,viewRejectionCounts} from '../scripts/agent-parallel.mjs';

const parts=[{id:'left',name:'Left',surfaceType:'hard_surface'},
  {id:'right',name:'Right',surfaceType:'hard_surface',mirrorOf:'left',mirrorAxis:'x'}];
const wake=c=>c.wake({},{maxTurns:0});

async function setup(t,outcomes,whole) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-mirror-review-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:3}));
  const scope={projectId:'fixture',taskId:uuid()},budget=productionBudget(productionDefaults);
  const mirrors=[],reviews=[];
  const head=j=>({id:uuid(),stage:j.stage,partId:j.partId,digest:digest(j.jobId),passed:true});
  const controller=createMasterController({...scope,projectDir,budget,continuous:true,
    settings:{deliveryMode:'assembled_clay',localModelingOnly:true,concurrency:2},
    policy:{automaticProduction:true,deliveryAuthorized:true},
    checkDispatch(){},beforeClaim(){},verifyJob:(_s,_j,out)=>out,
    commitPublication:()=>({digest:digest('verified')}),
    executors:{
      produce:(j,ctx)=>whole && j.stage==='whole_views'?whole(j,ctx):
        {ok:true,head:head(j),views:wholeViewOrder.map(role=>({role}))},
      mirror:j=>{
        const asset={...head(j),passed:false};
        mirrors.push(asset);
        return {ok:true,head:asset,mirroredFrom:j.sourceId,missingAudit:true,
          detail:{receipt:{mirroredFrom:j.sourceId,mirrorAxis:'x'},quality:{reasons:['AUDIT_MISSING']}}};
      },
      audit_only:async (j,{effect})=>{
        reviews.push(j.sourceId);
        const outcome=outcomes.shift();
        if (outcome==='sent' || outcome==='unknown') {
          await effect('review-1',{},async()=>{
            if (outcome==='unknown') throw Error('transport lost');
            return {value:'review returned'};
          });
          return {ok:false,code:'AUDIT_MISSING'};
        }
        if (outcome==='pass' || outcome==='reject') return {ok:true,
          head:{...mirrors[0],passed:outcome==='pass'},score:outcome==='pass'?95:86,auditRef:digest(j.jobId)};
        return {ok:false,code:outcome??'WORKER_FAILED'};
      },
    }});
  const call=(s,action,args)=>controller.handle({...scope,role:'scheduler',turnId:uuid(),epoch:s.epoch},
    {v:1,...scope,action,args,expectedRevision:s.revision,idempotencyKey:uuid()});
  const reply=await call({revision:0,epoch:0},'plan',{goal:'Build',intent:'production',bomConfirmation:'auto',
    target:'final',wholeViews:'required',proposedBom:{parts},budget});
  assert.ok(reply.ok,reply.error?.code);
  const resume=s=>controller.deliverTrustedEvent({...scope,epoch:s.epoch,trusted:true,source:'ui'},{
    type:'UserDecision',eventId:uuid(),scope:'resume',option:'resume',gateId:s.pauseGateId,
    decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
    expectedRevision:s.revision,authorizationId:uuid(),expiresAt:new Date(Date.now()+60000).toISOString()});
  return {controller,mirrors,reviews,call,resume};
}

test('unsent missing mirror review waits for each explicit resume and reuses the same mesh',async t=>{
  const {controller,mirrors,reviews,resume}=await setup(t,['AUDIT_MISSING','TIMEOUT','pass']);
  for (const [i,code] of ['AUDIT_MISSING','TIMEOUT'].entries()) {
    const s=await wake(controller);
    const id=s.bindings['right:clay'];
    assert.equal(s.state,'PAUSED');
    assert.deepEqual(s.pendingReasons,[code]);
    assert.equal(s.audits[id],'missing');
    assert.equal(s.heads[id].passed,false);
    assert.equal(s.bindings['root:assembly'],undefined);
    assert.equal(s.meter.used.attempts['right:clay:audit'],i+1);
    await controller.recover();
    assert.equal((await wake(controller)).state,'PAUSED');
    assert.equal(reviews.length,i+1);
    await resume(s);
  }
  const result=await wake(controller);
  assert.equal(result.state,'COMPLETED');
  assert.equal(result.audits[mirrors[0].id],'passed');
  assert.equal(mirrors.length,1);
  assert.deepEqual(reviews,Array(3).fill(mirrors[0].id));
});

for (const outcome of ['reject','AUDIT_INVALID','sent','unknown'])
test('mirror review never replays an unchanged '+outcome+' result',async t=>{
  const {controller,mirrors,reviews,call,resume}=await setup(t,[outcome]);
  let s=await wake(controller);
  assert.equal(s.heads[mirrors[0].id].passed,false);
  if (outcome==='unknown') {
    assert.equal(s.state,'RECOVERING');
    assert.equal((await controller.recover()).state,'RECOVERING');
  } else {
    assert.equal(s.audits[mirrors[0].id],'failed');
    if (s.state==='PAUSED') {
      await resume(s);
      s=await wake(controller);
    }
    const result=await call(s,'advance',{planId:s.planId,decisionId:s.pendingDecision.decisionId,
      until:'next_milestone',maxJobs:10});
    assert.equal(result.error?.code,'NO_PROGRESS');
    if (outcome==='reject') {
      const legacy=structuredClone(s);
      legacy.details[mirrors[0].id].receipt={};
      assert.equal(matchingMirrorAudit(legacy,parts[1]),'failed');
      legacy.activeBomId=uuid();
      assert.equal(matchingMirrorAudit(legacy,parts[1]),undefined);
    }
  }
  assert.equal((await wake(controller)).published,null);
  assert.equal(mirrors.length,1);
  assert.equal(reviews.length,1);
});

test('whole draft retries preserve uninspected and unresolved directions without counting them twice',async t=>{
  const roles=['top','left','front','top','top'];
  let calls=0;
  const {controller}=await setup(t,[],async (job,{effect})=>{
    const role=roles[calls++];
    if (!role) return {ok:false,code:'WORKER_FAILED'};
    await effect(role==='front'?'review-1':'draft-views',{},async()=>({value:{sourceId:job.sourceId,role,passed:false,
      rejectedRoles:[role,'top','bottom','untrusted'],defects:[{role,area:'alignment',issue:'geometry'}]}}));
    return {ok:false,code:'QUALITY_FAILED'};
  });
  const s=await wake(controller);
  assert.equal(s.state,'PAUSED');
  assert.equal(calls,5);
  assert.deepEqual(s.pendingDecision.evidence.draftStall,{view:'top',issues:['alignment'],attempts:3});
  const effects=Object.values(s.externalEffects).filter(e=>e.step==='draft-views');
  assert.equal(effects.length,4);
  assert.ok(effects.every(e=>e.rejectedRoles.every(role=>['top','left'].includes(role))));
  assert.deepEqual(viewRejectionCounts({'top:a':2,'left:b':1},['left:b']),{'left:b':2});
});
