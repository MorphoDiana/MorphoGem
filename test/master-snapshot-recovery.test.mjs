import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {productionBudget} from '../public/production-budget.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {createMasterLedger,reserveBudget,settleBudget} from '../server/server-master-ledger.mjs';

const budget=productionBudget({jobs:32,minutes:30,usd:0,tripo:0});
const amount={images:1,modelRequests:1};
function fixture(t) {
  const projectDir=fs.mkdtempSync(path.join(os.tmpdir(),'mg-snapshot-'));
  t.after(()=>fs.rmSync(projectDir,{recursive:true,force:true,maxRetries:4}));
  return {projectDir,projectId:'fixture',taskId:uuid(),budget};
}
const read=file=>JSON.parse(fs.readFileSync(file));
const events=ledger=>fs.readFileSync(ledger.paths.log,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line).type);
function blockRename(t,rule) {
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    const code=rule(from,to);
    if (code) throw Object.assign(Error('injected rename'),{code});
    return rename(from,to);
  });
}

test('a cold reader can restore a blocked first snapshot while the original handle remains open',async t=>{
  const options=fixture(t),ledger=createMasterLedger(options);
  let locked=true;
  blockRename(t,(_,to)=>locked && to===ledger.paths.snapshot && 'EBUSY');
  const expected=await ledger.state();
  assert.ok(!fs.existsSync(ledger.paths.snapshot));
  locked=false;
  assert.deepEqual(await createMasterLedger(options).state(),expected);
  assert.deepEqual(await ledger.state(),expected);
  assert.deepEqual(read(ledger.paths.snapshot),expected);
});

test('busy snapshot preserves the log, multi-commit drafts and exclusive production lease',async t=>{
  const options=fixture(t),ledger=createMasterLedger(options);
  const sibling=createMasterLedger({...options,taskId:uuid()});
  const previous=await ledger.state(),operationId=uuid();
  let locked=true;
  blockRename(t,(_,to)=>locked && to===ledger.paths.snapshot && 'EPERM');
  await ledger.transaction(({s,commit})=>{
    s.activeOperationId=operationId;
    commit('AdvanceAccepted',true);
    s.progress.body={attempt:1};
    commit('JobReserved');
  });
  assert.deepEqual(read(ledger.paths.snapshot),previous);
  const current=await ledger.state();
  assert.equal(current.activeOperationId,operationId);
  assert.equal(current.progress.body.attempt,1);
  assert.deepEqual(await createMasterLedger(options).state(),current);
  const assertLease=()=>sibling.transaction(tx=>tx.assertProductionLease());
  await assert.rejects(assertLease(),{code:'BUSY'});
  locked=false;
  assert.deepEqual(await ledger.state(),current);
  assert.deepEqual(read(ledger.paths.snapshot),current);
  await assert.rejects(assertLease(),{code:'BUSY'});
  await ledger.transaction(({s,commit})=>{ s.activeOperationId=null; commit('OperationSettled'); });
  await assertLease();
  assert.equal(fs.readdirSync(ledger.paths.dir).some(f=>f.endsWith('.tmp')),false);
});

test('snapshot retry never masks evidence failures or non-sharing errors',async t=>{
  const ledger=createMasterLedger(fixture(t));
  const before=await ledger.state();
  blockRename(t,(_,to)=>path.dirname(to)===ledger.paths.evidence?'EPERM':to===ledger.paths.snapshot?'EIO':null);
  await assert.rejects(ledger.transaction(({s,commit})=>{
    s.details='x'.repeat(5000);
    commit('Details');
  }),{code:'EPERM'});
  assert.deepEqual(await ledger.state(),before);
  await assert.rejects(ledger.reserveBudget(uuid(),amount),{code:'EIO'});
  assert.deepEqual(events(ledger),['TaskCreated','BudgetReserved']);
});

async function planned(t,{fee=false,fault,send,estimate=amount,tripo=false}={}) {
  const {projectId,taskId,projectDir}=fixture(t),scope={projectId,taskId};
  const options={...scope,projectDir,budget:tripo?{...budget,maxTripoCalls:1}:budget,fault,track:'cli',workerTrack:'cli',accountApi:true,
    imageApiLimitMicros:fee?500000:0,estimateJob:()=>estimate,
    executors:{produce:async (job,{effect})=>{
      if (tripo) await effect('generate',{tripoCalls:1},send,{requiresId:true});
      else await effect(fee?'image-1':'image_cli-5',amount,send);
      return {ok:true,head:{id:uuid(),stage:job.stage,partId:job.partId,digest:digest(job.jobId),passed:true}};
    }}};
  const controller=createMasterController(options);
  async function call(action,args) {
    const {epoch,revision}=await controller.ledger.state();
    const answer=await controller.handle({...scope,role:'scheduler',turnId:uuid(),epoch},
      {v:1,...scope,action,args,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(answer.ok,answer.error?.code);
    return answer.data;
  }
  const {planId,decision}=await call('plan',{intent:'production',bomConfirmation:'auto',goal:'Model',
    target:'part_design',wholeViews:'skip',budget:options.budget,proposedBom:{parts:[{id:'body',name:'Body',surfaceType:'hard_surface'}]}});
  const {operation}=await call('advance',{planId,decisionId:decision.decisionId,until:'one_stage',maxJobs:1});
  return {ledger:controller.ledger,options,claim:()=>controller.claimJob(operation.operationId),
    cancel:()=>call('pause',{mode:'cancel',reason:'Stop'}),run:async()=>{
    await controller.runOperation(operation.operationId);
    return controller.ledger.state();
  }};
}

test('transient sharing violations during intent, submission and receipt never replay the send',async t=>{
  let sends=0;
  const {ledger,options,run}=await planned(t,{send:async(_,submitted)=>{
    sends++;
    await submitted('fixture-1');
    return {value:{generated:true}};
  }});
  const blocked=new Set();
  blockRename(t,(from,to)=>{
    if (to!==ledger.paths.snapshot) return;
    const status=Object.values(read(from).externalEffects)[0]?.status;
    if (!status || blocked.has(status)) return;
    blocked.add(status);
    return {intent:'EPERM',submitted:'EBUSY',settled:'EACCES'}[status];
  });
  const result=await run();
  assert.deepEqual([...blocked],['intent','submitted','settled']);
  assert.deepEqual(events(ledger).filter(k=>k.startsWith('Effect')),['EffectIntent','EffectSubmitted','EffectSettled']);
  assert.equal(result.meter.used.images,1);
  assert.deepEqual(result.reservations,{});
  assert.deepEqual(read(ledger.paths.snapshot),result);
  assert.deepEqual(await createMasterController(options).recover(),result);
  assert.equal(sends,1);
});

test('cancel reconciles only empty childless tickets, including prior hosts, with no counter change',async t=>{
  for (const estimate of [{},{tokens:0},{tokens:123}]) {
    const {ledger,options,claim,cancel}=await planned(t,{estimate});
    const job=await claim();
    await cancel();
    const stopped=await ledger.state();
    const pending=stopped.reservations[job.jobId];
    assert.equal(stopped.state,'PAUSED');
    assert.equal(stopped.pauseMode,'cancel');
    if (estimate.tokens) {
      assert.equal(pending.unknown,true);
      assert.deepEqual(pending.amount,estimate);
    } else {
      assert.equal(pending,undefined);
      // Reproduce the empty ticket left behind by a previous host.
      await ledger.transaction(({s,commit})=>{
        reserveBudget(s,job.jobId,estimate);
        settleBudget(s,job.jobId,{},true);
        commit('Paused');
      });
    }
    const restored=await createMasterController(options).recover();
    assert.deepEqual(restored.reservations,stopped.reservations);
    assert.deepEqual(restored.meter,stopped.meter);
    assert.equal(restored.pauseMode,'cancel');
    assert.deepEqual(await createMasterController(options).recover(),restored);
  }
});

test('cancel retains even a zero parent until its child has a matching receipt, and remains cancel',async t=>{
  const submitted=Promise.withResolvers(),finish=Promise.withResolvers();
  let sends=0,queries=0;
  const {options,ledger,run,cancel}=await planned(t,{tripo:true,estimate:{tripoCalls:1},send:async(_,record)=>{
    sends++;
    await record('remote-job');
    submitted.resolve();
    await finish.promise;
    return {value:'late'};
  }});
  const previous=await ledger.state(),running=run();
  try {
    await Promise.race([submitted.promise,running.then(()=>assert.fail('expected a submitted effect'))]);
    await cancel();
  } finally { finish.resolve(); }
  const stopped=await running;
  const [row]=Object.values(stopped.externalEffects);
  assert.equal(row.status,'unknown');
  assert.equal(stopped.reservations[row.jobId].amount.tripoCalls,0);
  assert.equal(stopped.reservations[row.jobId].unknown,true);
  assert.equal(stopped.reservations[row.effectId].unknown,true);
  const open=()=>createMasterController({...options,queryEffect:async()=>{
    queries++;
    return {status:'succeeded',createdOpId:queries===1?'mismatch':'remote-job'};
  }}).recover();
  const unknown=await open();
  assert.equal(unknown.state,'RECOVERING');
  assert.equal(unknown.meter.reserved.tripoCalls,1);
  const reconciled=await open();
  assert.equal(reconciled.state,'PAUSED');
  assert.equal(reconciled.pauseMode,'cancel');
  assert.equal(reconciled.meter.used.tripoCalls,1);
  assert.deepEqual(reconciled.reservations,{});
  assert.deepEqual(reconciled.heads,previous.heads);
  assert.deepEqual(await open(),reconciled);
  assert.equal(queries,2);
  assert.equal(sends,1);
});

for (const fee of [false,true]) test('same-process failure after intent append reconciles unsent '+(fee?'API':'CLI')+' exactly once',async t=>{
  let sends=0;
  const {ledger,options,run}=await planned(t,{fee,send:()=>{ sends++; },fault(point,event){
    if (event.type==='EffectIntent' && point==='afterAppend') throw Error('local failure before send');
  }});
  const result=await run();
  assert.equal(Object.values(result.externalEffects)[0].status,'not_sent');
  assert.deepEqual(result.reservations,{});
  assert.equal(result.meter.imageApi.reservedMicros,0);
  assert.equal(result.meter.imageApi.usedMicros,0);
  assert.equal(result.meter.used.modelRequests,0);
  assert.deepEqual(await createMasterController(options).recover(),result);
  assert.deepEqual(events(ledger).filter(k=>k.startsWith('Effect')),['EffectIntent','EffectSettled']);
  assert.equal(sends,0);
});

test('unconfirmed send and a crash leaving only an intent stay frozen across repeated recovery',async t=>{
  let sends=0;
  const backup=fixture(t).projectDir;
  const {ledger,options,run}=await planned(t,{fee:true,send:async()=>{
    sends++;
    // A process lost at the send boundary leaves only the fsynced intent.
    fs.cpSync(ledger.paths.dir,path.join(backup,'work','master',options.taskId),{recursive:true});
    throw Error('no receipt');
  }});
  await run();
  for (const projectDir of [options.projectDir,backup]) {
    const open=()=>createMasterController({...options,projectDir}).recover();
    const result=await open();
    assert.equal(result.state,'RECOVERING');
    const [row]=Object.values(result.externalEffects);
    assert.equal(row.status,'unknown');
    assert.equal(result.reservations[row.effectId].unknown,true);
    assert.equal(result.meter.imageApi.reservedMicros,500000);
    assert.deepEqual(await open(),result);
  }
  assert.equal(sends,1);
});
