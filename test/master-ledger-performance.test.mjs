import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createMasterLedger} from '../server/server-master-ledger.mjs';
import {canonicalJson,sha256Hex} from '../scripts/master-schema.mjs';

function fixture(t) {
  const projectDir=fs.mkdtempSync(path.join(os.tmpdir(),'mg-ledger-'));
  t.after(()=>fs.rmSync(projectDir,{recursive:true,force:true,maxRetries:4}));
  const budget={maxDecisionTurns:64,maxModelRequests:2048,maxToolCalls:4096,maxJobs:256,maxParallel:8,
    maxAttemptsPerStage:8,maxTokens:2000000,maxImages:256,maxTripoCalls:0,maxCostMicros:0,maxActiveMs:120000};
  const options={projectDir,projectId:'fixture',taskId:randomUUID(),budget};
  return {options,ledger:createMasterLedger(options)};
}

test('ledger drafts and lazily read history stay isolated across commits and callbacks',async t=>{
  const {ledger,options}=fixture(t);
  await ledger.transaction(tx=>{
    tx.s.progress.a={attempt:1};
    tx.commit('First');
    const history=tx.entries;
    assert.deepEqual(history.map(e=>e.type),['TaskCreated','First']);
    history[0].type='edited';
    tx.s.progress.a.attempt++;
    tx.commit('Second');
    assert.equal(history.at(-1).type,'Second');
    tx.s.progress.a.attempt++;
    history.pop();
  });
  for (const reader of [ledger,createMasterLedger(options)]) {
    const copy=await reader.state();
    assert.equal(copy.progress.a.attempt,2);
    copy.progress.a.attempt=9;
    await assert.rejects(reader.transaction(({s,entries})=>{
      s.progress.a.attempt=7;
      entries[0].type='edited';
      throw Error('abort');
    }),/abort/);
    await reader.transaction(({s,entries})=>{
      assert.equal(s.progress.a.attempt,2);
      assert.deepEqual(entries.map(e=>e.type),['TaskCreated','First','Second']);
    },{readOnly:true});
  }
});

test('large ledger patches keep canonical evidence bytes and warm reads detect a changed prefix',async t=>{
  const {ledger,options}=fixture(t);
  const detail={z:'审'.repeat(1500),a:[true,1]};
  const encoded=canonicalJson(detail);
  await ledger.transaction(({s,commit})=>{
    s.details=detail;
    commit('JobSettled');
  });
  const log=fs.readFileSync(ledger.paths.log,'utf8');
  const ref=JSON.parse(log.trimEnd().split('\n').at(-1)).payload.refs.details;
  assert.deepEqual(ref,{bytes:Buffer.byteLength(encoded),digest:sha256Hex(encoded)});
  assert.equal(fs.readFileSync(path.join(ledger.paths.evidence,ref.digest+'.json'),'utf8'),encoded);
  assert.deepEqual(await createMasterLedger(options).state(),await ledger.state());
  fs.writeFileSync(ledger.paths.log,log.replace('TaskCreated','TaskChanged'));
  assert.equal((await ledger.state()).errorCode,'LEDGER_CORRUPT');
  await assert.rejects(ledger.transaction(()=>{}),{code:'LEDGER_CORRUPT'});
});

// Opt in locally. Timings are diagnostic, never CI thresholds.
if (process.env.MG_BENCH_MASTER_LEDGER==='1') test('local ledger timings with 256 synthetic jobs',async t=>{
  const {ledger,options}=fixture(t);
  const operationId=randomUUID();
  await ledger.transaction(({s,commit})=>{
    for (let i=0;i<512;i++) {
      s.meter.used.toolCalls++;
      commit('ToolCalled');
    }
    const jobs=[];
    for (let i=0;i<256;i++) {
      const jobId=randomUUID(),id=randomUUID(),partId='part_'+i,stage='clay';
      jobs.push({operationId,jobId,partId,stage,epoch:0,kind:'produce',status:'succeeded',headId:id,
        upperBound:{images:0,modelRequests:4,tokens:16384,toolCalls:32,costMicros:0,tripoCalls:0}});
      s.heads[id]={id,partId,stage,passed:true,digest:'a'.repeat(64)};
      s.branches[partId]={partId,runId:randomUUID(),sequence:[stage],headId:id,pending:[],jobIds:[jobId],stale:0};
      s.bindingProofs[id]={id,partId,stage,inputVersion:s.inputVersion,inputDigest:s.inputDigest,policyDigest:s.policyDigest};
    }
    s.operations[operationId]={operationId,jobs};
    commit('FixtureReady',true);
  });
  const timed=async (n,run)=>{
    const samples=[];
    for (let i=0;i<n+5;i++) {
      const start=performance.now();
      await run(i);
      if (i>=5) samples.push(performance.now()-start);
    }
    samples.sort((a,b)=>a-b);
    return {p50:samples[Math.floor(n/2)].toFixed(2),p95:samples[Math.floor(n*0.95)].toFixed(2)};
  };
  console.log({node:process.version,log:fs.statSync(ledger.paths.log).size,snapshot:fs.statSync(ledger.paths.snapshot).size,
    stateMs:await timed(100,()=>ledger.state()),
    historyMs:await timed(100,()=>ledger.transaction(({entries})=>entries.slice(-32),{readOnly:true})),
    commitMs:await timed(40,i=>ledger.transaction(({s,commit})=>{
      s.operations[operationId].jobs[i].progress=i;
      commit('JobProgress');
    }))});
  assert.deepEqual(await createMasterLedger(options).state(),await ledger.state());
});
