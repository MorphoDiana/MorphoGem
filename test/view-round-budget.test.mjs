import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {productionBudget,productionDefaults} from '../public/production-budget.mjs';
import {stageAttempts} from '../scripts/agent-parallel.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {tightenBudget} from '../server/server-master-ledger.mjs';

const whole={stage:'whole_views',partId:null,kind:'produce'};
const piece={stage:'part_views',partId:'piece',kind:'produce'};
const budget=productionBudget(productionDefaults);

test('automatic views keep cumulative usage past the former default, without waiving other limits',()=>{
  for (const policy of [{automaticProduction:true,deliveryAuthorized:true},{autoAdvance:true}]) {
    const used=Object.fromEntries(Object.keys(budget).map(k=>[k[3].toLowerCase()+k.slice(4),0]));
    used.attempts={'root:whole_views':6,'piece:part_views:audit':7};
    const state={policy,settings:{maxIterations:5},meter:{limit:budget,used,reserved:{...used,attempts:{}}}};
    for (const job of [whole,piece]) {
      assert.equal(stageAttempts(state,job).limit,Infinity);
      assert.equal(stageAttempts(state,{...job,kind:'audit_only'}).limit,Infinity);
      assert.equal(stageAttempts({...state,forkScope:{}},job).limit,5);
      assert.equal(stageAttempts(state,job,{maxIterations:3}).limit,3);
      assert.equal(stageAttempts(state,job,state.settings,5).limit,5);
    }
    assert.equal(stageAttempts(state,{...piece,stage:'clay'}).limit,5);
    tightenBudget(state,{...budget,maxJobs:budget.maxJobs-1});
    assert.throws(()=>tightenBudget(state,{...state.meter.limit,maxAttemptsPerStage:4}),{code:'BUDGET_EXHAUSTED'});
    used.attempts['piece:part_design']=6;
    assert.throws(()=>tightenBudget(state,state.meter.limit),{code:'BUDGET_EXHAUSTED'});
  }
});

test('view attempts have no implicit limit beyond explicit user budgets',()=>{
  for (const continuous of [true,false]) {
    const state={meter:{continuous,limit:budget,used:{attempts:{
      'root:whole_views':3,'piece:part_views':3,'piece:part_views:audit':2,
    }}}};
    for (const job of [whole,piece]) {
      const info=stageAttempts(state,job);
      assert.equal(info.used,3);
      assert.equal(info.limit,continuous?Infinity:budget.maxAttemptsPerStage);
      assert.equal(info.viewRoundsExhausted,undefined);
      assert.equal(stageAttempts(state,job,{},2).limit,2);
      const review=stageAttempts(state,{...job,kind:'audit_only'});
      assert.ok(review.used<review.limit);
      assert.equal(review.viewRoundsExhausted,undefined);
    }
    assert.equal(stageAttempts(state,{...piece,partId:'other'}).used,0);
    assert.equal(stageAttempts(state,{...piece,stage:'clay'}).limit,continuous?Infinity:budget.maxAttemptsPerStage);
    if (!continuous) {
      assert.equal(stageAttempts(state,piece,{maxIterations:1}).limit,1);
      state.meter.limit={...budget,maxAttemptsPerStage:2};
      assert.equal(stageAttempts(state,whole).limit,2);
    }
  }
});

const parts=['piece','other'].map(id=>({id,name:id,surfaceType:'hard_surface'}));
const ui={trusted:true,source:'ui'};
async function fixture(t,rejected=false) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-view-rounds-'));
  t.after(()=>fs.rm(projectDir,{force:true,recursive:true,maxRetries:3}));
  const projectId='fixture',taskId=uuid();
  const options={projectDir,projectId,taskId,budget,continuous:true,settings:{localModelingOnly:true},
    policy:{autoAdvance:true},executors:{produce:async j=>({ok:true,head:{id:uuid(),stage:j.stage,
      partId:j.partId,digest:digest(j.jobId),passed:!(rejected && j.partId===piece.partId && j.stage===piece.stage)}})}};
  const c=createMasterController(options);
  const state=c.ledger.state;
  async function call(action,args,origin={}) {
    const {epoch,revision}=await state();
    const reply=await c.handle({role:'scheduler',turnId:uuid(),epoch,projectId,taskId,...origin},
      {v:1,action,args,...(action==='status'?{}:{expectedRevision:revision,idempotencyKey:uuid()}),projectId,taskId});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    return reply.data;
  }
  async function step() {
    const {planId,pendingDecision}=await state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:8,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
  }
  async function event(type,data) {
    const {epoch,revision}=await state();
    return c.deliverTrustedEvent({...ui,projectId,taskId,epoch},{eventId:uuid(),type,expectedRevision:revision,...data});
  }
  await call('plan',{goal:'Assembly',wholeViews:'skip',target:'part_views',intent:'production',
    proposedBom:{parts},budget,bomConfirmation:'auto'});
  await step();
  await c.ledger.transaction(({s,commit})=>{
    for (const p of parts) s.meter.used.attempts[p.id+':part_views']=2;
    commit('JobSettled');
  });
  await step();
  // A failed first ticket may close the current batch before the sibling starts.
  if (rejected && (await state()).state==='READY') await step();
  if (rejected) await call('pause',{mode:'drain',reason:'Check rejected view'});
  const s=await state();
  assert.equal(stageAttempts(s,piece).used,3);
  return {call,step,state,event,ledger:c.ledger,reload:()=>createMasterController(options).ledger.state()};
}

for (const origin of ['scheduler','user','brief']) test('edits preserve total spending and never impose a three-round limit: '+origin,async t=>{
  const {call,state,step,reload}=await fixture(t);
  const before=await state(),key='piece:part_views',baseId=before.bindings[key];
  assert.equal(before.audits[baseId],'passed');
  await call('revise',{kind:'strategy',stage:piece.stage,partIds:[piece.partId],
    ...(origin!=='brief' && {baseId,viewEdit:{redrawViews:['right']}}),
    brief:'Correct this projection',reason:'Shifted interface'},origin==='scheduler'?{}:ui);
  const revised=await reload();
  assert.equal(revised.meter.used.attempts[key],3);
  assert.equal(stageAttempts(revised,piece).limit,Infinity);
  assert.equal(stageAttempts(revised,{...piece,partId:'other'}).limit,Infinity);
  assert.equal(revised.bindings['other:part_views'],before.bindings['other:part_views']);
  if (origin==='user') {
    await step();
    const done=await reload();
    assert.equal(done.meter.used.attempts[key],4);
    assert.equal(stageAttempts(done,piece).limit,Infinity);
    assert.equal(done.audits[done.bindings[key]],'passed');
    assert.notEqual(done.bindings[key],baseId);
    done.meter.continuous=false;
    assert.equal(stageAttempts(done,piece).limit,Infinity);
    assert.equal(stageAttempts({...done,policy:{}},piece).limit,budget.maxAttemptsPerStage);
  }
});

test('a saved three-round stop resumes on a continuous project without losing previous attempts',async t=>{
  const {ledger,call,reload,event}=await fixture(t,true);
  await ledger.transaction(({s,commit})=>{
    s.pauseBudgetIssue='stage';
    s.pauseStageBudget={...piece,used:3,limit:3,viewRoundsExhausted:true};
    s.pendingReasons=['QUALITY_FAILED','BUDGET_EXHAUSTED'];
    commit('JobSettled');
  });
  assert.equal((await reload()).state,'PAUSED');
  const {resumeGate:g,stageBudget}=await call('status',{},ui);
  assert.equal(stageBudget,undefined);
  assert.ok(g);
  await event('UserDecision',{scope:'resume',option:'resume',authorizationId:uuid(),decisionId:g.decisionId,
    gateId:g.gateId,evidenceDigest:g.evidenceDigest,expiresAt:'2099-01-01T00:00:00Z'});
  const next=await reload();
  assert.equal(next.pauseBudgetIssue,null);
  assert.equal(stageAttempts(next,piece).used,3);
  assert.equal(stageAttempts(next,piece).limit,Infinity);
});

test('a manual correction after the third attempt can resume without lifting unrelated limits',async t=>{
  const {call,state,reload,event}=await fixture(t,true);
  const stopped=await state();
  assert.equal(stopped.state,'PAUSED');
  const blocked=await call('status',{},ui);
  assert.equal(blocked.stageBudget,undefined);
  assert.ok(blocked.resumeGate);
  await call('revise',{kind:'strategy',stage:piece.stage,partIds:[piece.partId],
    baseId:stopped.bindings['piece:part_views'],viewEdit:{redrawViews:['front']},
    brief:'Move the bracket',reason:'Correct a real oversight'},ui);
  const revised=await reload(),{resumeGate}=await call('status',{},ui);
  assert.equal(revised.state,'PAUSED');
  assert.ok(resumeGate);
  await event('UserDecision',{scope:'resume',option:'resume',authorizationId:uuid(),decisionId:resumeGate.decisionId,
    gateId:resumeGate.gateId,evidenceDigest:resumeGate.evidenceDigest,expiresAt:'2099-01-01T00:00:00Z'});
  assert.equal((await reload()).state,'READY');
});

test('an approved input version starts fresh view windows and preserves task usage',async t=>{
  const {state,event,call,reload}=await fixture(t);
  const inputDigest=digest('changed source');
  await event('InputChangeObserved',{observedDigest:inputDigest});
  assert.equal((await state()).state,'WAITING_USER');
  const {userGate:g}=await state();
  await event('UserDecision',{scope:'input',option:'approve',authorizationId:uuid(),decisionId:null,
    gateId:g.gateId,evidenceDigest:g.evidenceDigest,expiresAt:'2099-01-01T00:00:00Z'});
  await call('revise',{kind:'inputs',inputDigest,reason:'Updated reference'});
  const changed=await reload();
  assert.equal(changed.inputDigest,inputDigest);
  assert.equal(changed.bindings['piece:part_views'],undefined);
  assert.equal(stageAttempts(changed,piece).used,3);
  assert.equal(stageAttempts(changed,piece).limit,Infinity);
});

for (const origin of ['scheduler','user']) test('a BOM change preserves usage for invalidated views: '+origin,async t=>{
  const {state,call,reload}=await fixture(t);
  const {activeBomId}=await state();
  await call('revise',{kind:'bom',baseId:activeBomId,parts:parts.map(p=>({...p,dimensions:[1,2,3]})),
    reason:'Revised dimensions'},origin==='user'?ui:{});
  const changed=await reload();
  assert.equal(stageAttempts(changed,piece).used,3);
  assert.equal(stageAttempts(changed,piece).limit,Infinity);
});
