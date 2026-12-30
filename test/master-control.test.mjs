import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Ajv2020 from '../desktop/node_modules/ajv/dist/2020.js';
import {MASTER_CANONICAL_SCHEMA,MASTER_ACTIONS,buildProviderToolSchemas,canonicalJson,digest,sha256Hex,
  normalizeAdapterEnvelope,parseFrame,validateCanonicalRequest} from '../scripts/master-schema.mjs';
import {artifactCheckpoint,recordArtifact} from '../scripts/agent-artifacts.mjs';
import {mirrorPlacement,observeProgress,readDraftPlacement} from '../scripts/agent-parallel.mjs';
import {createMasterController,reserveApiEffect} from '../server/server-master-controller.mjs';
import {createMasterLedger,effectiveParallel} from '../server/server-master-ledger.mjs';
import {createMockAgentRuntime,createInputTurn,createPreviewStore,parseImageBlock,validateWorkerCall} from '../server/server-agent-runtime.mjs';

let n=0;
const uuid=()=>'00000000-0000-4000-8000-'+(++n).toString(16).padStart(12,'0');
const projectId='fixture',taskId=uuid(),hash=digest('baseline');
const budget={maxDecisionTurns:12,maxModelRequests:64,maxToolCalls:200,maxJobs:80,maxParallel:12,
  maxAttemptsPerStage:8,maxTokens:2000,maxImages:30,maxTripoCalls:4,maxCostMicros:100,maxActiveMs:10000};
const part=(id='left',surfaceType='hard_surface')=>({id,name:'零件'+id,surfaceType});
const parts=[part(),part('body','organic'),{...part('right'),mirrorOf:'left',mirrorAxis:'x'}];
const plan=(extra={})=>({intent:'production',bomConfirmation:'auto',goal:'制作角色',target:'clay',
  wholeViews:'skip',budget,proposedBom:{parts:[part()]},...extra});
const ctx=(extra={})=>({role:'scheduler',epoch:0,projectId,taskId,turnId:uuid(),...extra});
const ui=(epoch=0)=>({trusted:true,source:'ui',projectId,taskId,epoch});
const event=(type,expectedRevision,extra={})=>({type,eventId:uuid(),expectedRevision,...extra});
const request=(action,args,revision=0,key=uuid())=>({v:1,projectId,taskId,action,args,
  ...(!['status','inspect'].includes(action) && !(action==='skill' && args.op!=='propose') &&
    {expectedRevision:revision,idempotencyKey:key})});
const argsOf=({args,expectedRevision,idempotencyKey})=>({...args,...(idempotencyKey && {expectedRevision,idempotencyKey})});
const must=r=>{assert.equal(r.ok,true,JSON.stringify(r.error));return r.data;};
const failure=(r,code)=>assert.equal(r.error?.code,code);
const advance=(s,extra={})=>request('advance',{planId:s.planId,until:'one_stage',maxJobs:16,
  ...(s.pendingDecision && {decisionId:s.pendingDecision.decisionId}),...extra},s.revision);
const success=(j,extra={})=>({ok:true,head:{id:uuid(),digest:digest(j.jobId),stage:j.stage,
  ...(j.partId && {partId:j.partId}),passed:true},...extra});
async function fixture(t,overrides={}) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-master-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const options={projectDir,projectId,taskId,budget,uuid,settings:{concurrency:8,hardSurfaceColoring:'blender'},
    monotonic:()=>0,now:()=>Date.UTC(2026,11,25),...overrides};
  const c=createMasterController(options);
  return {...c,options,state:c.ledger.state,call:(req,context=ctx())=>c.handle(context,req)};
}
async function runBatch(c,args) {
  const r=must(await c.call(advance(await c.state(),args)));
  return c.runOperation(r.operation.operationId);
}

test('configured part count is binding before committing either a plan or a BOM revision',async t=>{
  const c=await fixture(t,{settings:{parts:2,hardSurfaceColoring:'blender',topology:'quad',faces:2000}});
  failure(await c.call(request('plan',plan())),'CONSTRAINT_CONFLICT');
  assert.equal((await c.state()).activeBomId,null);
  const valid=[part(),{...part('right'),mirrorOf:'left',mirrorAxis:'x'}];
  failure(await c.call(request('plan',plan({target:'final',partIds:['left'],proposedBom:{parts:valid}}))),'CONSTRAINT_CONFLICT');
  must(await c.call(request('plan',plan({target:'final',proposedBom:{parts:valid}}))));
  const before=await c.state();
  failure(await c.call(request('revise',{kind:'bom',baseId:before.activeBomId,parts:[part()],reason:'merge'},before.revision)),'CONSTRAINT_CONFLICT');
  const after=await c.state();
  assert.equal(after.activeBomId,before.activeBomId);
  assert.equal(after.planId,before.planId);
  assert.equal(after.meter.used.jobs,0);
});

test('P0-01 frozen schema, all ten tools and branches agree with strict Ajv2020',async ()=>{
  const spec=await fs.readFile(new URL('../docs/MASTER_AGENT_DRIVER_SPEC.zh-CN.md',import.meta.url),'utf8');
  const frozen=JSON.parse(spec.split('### 3.2')[1].split('\x60\x60\x60json')[1].split('\x60\x60\x60')[0]);
  assert.deepEqual(MASTER_CANONICAL_SCHEMA,frozen);
  const ajv=new Ajv2020({strict:true});
  const oracle=ajv.compile(frozen);
  const id=uuid(),reason='重审',partIds=['body'];
  const samples={
    status:[{},{afterSeq:0,limit:100}],
    inspect:[{kind:'input',inputId:'x'},{kind:'checkpoint',id,include:['receipt','quality','previews','lineage']},
      {kind:'operation',operationId:id},{kind:'milestone',decisionId:id},{kind:'part',partId:'left'}],
    plan:[plan(),plan({partIds,proposedBom:{parts},target:'final'})],
    advance:[{planId:id,maxJobs:1,until:'one_stage',decisionId:id,partIds},{planId:id,maxJobs:2,until:'next_milestone'}],
    pause:[{mode:'drain',reason},{mode:'cancel',reason}],
    revise:[{kind:'bom',parts,baseId:id,dimensions:[1,2,3],reason},{kind:'route',partIds,surfaceType:'organic',reason},
      {kind:'strategy',partIds,brief:reason,stage:'part_views',reason,baseId:id,
        viewEdit:{redrawViews:['left'],redrawBoxes:{left:[[.1,.2,.7,.9]]}}},
      {kind:'strategy',partIds,brief:reason,stage:'clay',reason,baseId:id,
        geometryEdits:[{operationId:'hinge',meshName:'Hinge',op:'translate',params:{z:-.05}}]},
      {kind:'strategy',partIds,brief:reason,stage:'final',reason},{kind:'inputs',inputDigest:hash,reason}],
    select:[{scope:'part',checkpointId:id,partId:'left',reason},{scope:'root',checkpointId:id,reason}],
    verify:['stage','delivery'].map(scope=>({scope,checkpointId:id,evidenceDigest:hash})),
    export:[{mode:'ids',ids:[id],formats:['fbx']},{mode:'top_n',count:32,formats:['glb'],stages:['lowpoly'],partIds}],
    skill:[{op:'list',stage:'bom'},{op:'read',skillId:'x',version:hash},{op:'propose',stage:'bom',title:reason,content:reason,evidenceIds:[id]}],
  };
  assert.deepEqual(Object.keys(samples),MASTER_ACTIONS);
  let checks=0;
  const check=(r,expected)=>{
    const valid=oracle(r);
    if (expected!==undefined) assert.equal(valid,expected,JSON.stringify(oracle.errors));
    assert.equal(validateCanonicalRequest(r),valid,r.action+' '+JSON.stringify(oracle.errors));
    checks++;
  };
  for (const flatStrings of [false,true]) {
    const tools=buildProviderToolSchemas({flatStrings});
    assert.equal(tools.length,10);
    for (const {name,inputSchema} of tools) {
      const action=name.slice(7);
      const accepts=new Ajv2020({strict:true}).compile(inputSchema);
      for (const args of samples[action]) {
        const r=request(action,args),input=argsOf(r);
        if (flatStrings) for (const [k,v] of Object.entries(args)) if (typeof v==='object') {
          delete input[k]; input[k+'Json']=JSON.stringify(v);
        }
        assert.ok(accepts(input),JSON.stringify(accepts.errors));
        assert.deepEqual(normalizeAdapterEnvelope({...ctx(),action},JSON.stringify(input)),r);
        check(r,true);
        check({...r,extra:true},false);
        check({...r,args:{...args,path:'../x'}},false);
        check({...r,expectedRevision:4},true);
        check({...r,idempotencyKey:1},false);
        for (const k of Object.keys(args)) {
          check({...r,args:{...args,[k]:null}},false);
          const copy={...args};delete copy[k];check({...r,args:copy});
        }
      }
    }
  }
  assert.ok(checks>400);
  check(request('select',{scope:'part',checkpointId:id,reason}),false);
  check(request('select',{scope:'root',checkpointId:id,reason,partId:'x'}),false);
  check(request('status',{limit:101}),false);
  check(request('export',{mode:'ids',ids:[id,id],formats:['glb']}),false);
  check(request('plan',plan({budget:{...budget,maxImages:-1}})),false);
  check(request('plan',plan({proposedBom:{parts:[part(),{name:'零件left',surfaceType:'hard_surface',id:'left'}]}})),false);
});

test('P0-01 strict UTF-8 parsing, duplicate keys, conflicting representations and no business writes',async t=>{
  for (const raw of ['{"key":1,"\\u006bey":2}','{"a":{"v":0,"v":1}}','NaN','-Infinity','1e400',
    '9007199254740992','"\\ud800"','{}x','[] []','[1,]','[01]',Buffer.from([255]),'['.repeat(17)+'0'+']'.repeat(17)]) {
    assert.throws(()=>parseFrame(raw),{code:'INVALID_REQUEST'});
  }
  assert.throws(()=>canonicalJson(new Set()),{code:'INVALID_REQUEST'});
  assert.throws(()=>canonicalJson([1,9007199254740992]));
  assert.equal(canonicalJson({a:{z:true,b:1},'2':1,'10':[3,1]}),'{"10":[3,1],"2":1,"a":{"b":1,"z":true}}');
  const context={...ctx(),action:'plan'},raw=argsOf(request('plan',plan()));
  for (const k of ['v','action','projectId','taskId','constructor','args','bogusJson','budgetJson'])
    assert.throws(()=>normalizeAdapterEnvelope(context,{...raw,[k]:'{}'}),{code:'INVALID_REQUEST'});
  delete raw.budget;
  for (const budgetJson of [JSON.stringify(JSON.stringify(budget)),'{"a":0,"a":1}']) {
    assert.throws(()=>normalizeAdapterEnvelope(context,{...raw,budgetJson}),{code:'INVALID_REQUEST'});
  }
  const c=await fixture(t);
  failure(await c.call(request('plan',plan({proposedBom:{parts:[part(),{...part(),name:'duplicate'}]}}))),'INVALID_REQUEST');
  failure(await c.call(request('status',{afterSeq:999})),'CURSOR_INVALID');
  failure(await c.call(request('status',{}),ctx({role:'audit'})),'FORBIDDEN');
  assert.equal((await c.state()).revision,0);
  assert.equal((await c.state()).meter.used.jobs,0);
});

test('P0-02 two controllers racing, key replay across tracks, authorization and revision guards',async t=>{
  const c=await fixture(t),other=createMasterController(c.options);
  const p=request('plan',plan());
  must(await c.call(p));
  const s=await c.state(),requests=[advance(s),advance(s)];
  const replies=await Promise.all([c.call(requests[0]),other.handle(ctx(),requests[1])]);
  const win=replies.findIndex(r=>r.ok);
  assert.ok(win>=0);
  failure(replies[1-win],'REVISION_CONFLICT');
  const key=requests[win];
  const replay=await c.call(key,ctx({track:'cli'}));
  assert.deepEqual(must(replay),replies[win].data);
  assert.equal(replay.replayed,true);
  assert.equal((await c.call(p)).revision,1);
  failure(await c.call({...key,args:{...key.args,maxJobs:1}}),'IDEMPOTENCY_CONFLICT');
  failure(await c.call(key,ctx({expiresAt:'2000-01-01T00:00:00Z'})),'FORBIDDEN');
  failure(await c.call(key,ctx({projectId:'another'})),'SCOPE_DENIED');
  const after=await c.state();
  assert.equal(after.revision,2);
  assert.equal(Object.keys(after.operations).length,1);
  assert.equal(after.meter.used.toolCalls,6);
  const op=after.operations[after.activeOperationId];
  await c.claimJob(op.operationId,op.jobs[0]);
  await assert.rejects(other.claimJob(op.operationId,op.jobs[0]),{code:'LINEAGE_INVALID'});
  assert.equal(Object.keys((await c.state()).reservations).length,1);
});

test('P0-04 budget reservations, concurrent jobs and active interval union survive restart',async t=>{
  let clock=0;
  const c=await fixture(t,{monotonic:()=>clock,estimateJob:()=>({tripoCalls:1,costMicros:60})});
  const k=uuid(),k2=uuid();
  await c.ledger.reserveBudget(k,{costMicros:80,tripoCalls:4});
  for (const amount of [{costMicros:21},{tripoCalls:1},{modelRequests:65},{images:31},{tokens:2001},{decisionTurns:13},
    {toolCalls:201},{jobs:81},{activeMs:10001}]) await assert.rejects(c.ledger.reserveBudget(k2,amount),{code:'BUDGET_EXHAUSTED'});
  await c.ledger.settleBudget(k,{tripoCalls:1},true);
  await assert.rejects(c.ledger.releaseReservation(k),{code:'OUTCOME_UNKNOWN'});
  assert.equal((await createMasterLedger(c.options).state()).meter.reserved.costMicros,80);
  await c.ledger.settleBudget(k,{costMicros:10});
  assert.equal((await c.state()).revision,0);
  must(await c.call(request('plan',plan({proposedBom:{parts:[part('a'),part('b')]}}))));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  const [a,b]=await Promise.all([c.claimJob(op),c.claimJob(op)]);
  assert.equal(b,null);
  clock=55;
  await c.settleJob(a,success(a,{usage:{costMicros:45}}));
  const s=await c.state();
  assert.equal(s.meter.used.activeMs,55);
  assert.equal(s.meter.used.costMicros,55);
  assert.equal(s.meter.used.jobs,1);
  assert.equal(s.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.equal(effectiveParallel(budget,{concurrency:20},50),8);
  assert.equal(effectiveParallel(budget,{concurrency:6},3),3);
  assert.equal(effectiveParallel(budget,{concurrency:6},0),0);
});

test('activity snapshots count overlapping work once and ignore a previous process clock',async t=>{
  let clock=0;
  const c=await fixture(t,{monotonic:()=>clock});
  must(await c.call(request('plan',plan({proposedBom:{parts:[part('a'),part('b')]}}))));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  await c.claimJob(op);
  clock=10;
  await c.claimJob(op);
  const state=await c.state(),before=structuredClone(state);
  assert.equal(state.activity.running.length,2);
  clock=25;
  assert.deepEqual(c.ledger.activitySnapshot(state),{activeMs:25,ticking:true});
  clock=40;
  assert.deepEqual(c.ledger.activitySnapshot(state),{activeMs:40,ticking:true});
  assert.deepEqual(state,before);
  assert.deepEqual(await c.state(),before);
  state.activity.clockId=uuid();
  assert.deepEqual(c.ledger.activitySnapshot(state),{activeMs:10,ticking:false});
});

for (const mode of ['drain','cancel']) test(`active time freezes at ${mode} and resumes on the next claimed turn`,async t=>{
  let clock=0;
  const c=await fixture(t,{monotonic:()=>clock});
  must(await c.call(request('plan',plan())));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  const job=await c.claimJob(op);
  clock=45;
  const result=must(await c.call(request('pause',{mode,reason:'pause now'},(await c.state()).revision)));
  assert.equal(result.state,mode==='drain'?'PAUSING':'PAUSED');
  clock+=budget.maxActiveMs;
  assert.deepEqual(c.ledger.activitySnapshot(await c.state()),{activeMs:45,ticking:false});
  if (mode==='drain') await c.settleJob(job,success(job));
  else await assert.rejects(c.settleJob(job,success(job)),{code:'STALE_EPOCH'});
  clock+=budget.maxActiveMs;
  const paused=await createMasterLedger(c.options).state();
  assert.equal(paused.state,'PAUSED');
  assert.equal(paused.meter.used.activeMs,45);
  await c.deliverTrustedEvent(ui(paused.epoch),event('UserDecision',paused.revision,{option:'resume',scope:'resume',
    gateId:paused.pauseGateId,decisionId:paused.pendingDecision?.decisionId??null,
    evidenceDigest:paused.pendingDecision?.evidenceDigest??paused.inputDigest,authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  clock+=100;
  assert.deepEqual(c.ledger.activitySnapshot(await c.state()),{activeMs:45,ticking:false});
  const wake=await c.claimWake();
  clock+=20;
  assert.deepEqual(c.ledger.activitySnapshot(await c.state()),{activeMs:65,ticking:true});
  await c.consumeWake(wake.wakeId,wake.turnId);
  assert.equal((await c.state()).meter.used.activeMs,65);
});

test('P0-04 per-part fingerprint stalls at 2 and 4, explicit strategy and resume',async t=>{
  const c=await fixture(t,{executors:{produce:async j=>j.partId==='b'?success(j):
    success(j,{head:{id:uuid(),stage:j.stage,partId:j.partId,digest:hash,passed:false},score:40,missing:4})}});
  must(await c.call(request('plan',plan({proposedBom:{parts:[part('a'),part('b')]}}))));
  for (let i=0;i<=4;i++) {
    await runBatch(c,{partIds:['a']});
    const s=await createMasterLedger(c.options).state();
    assert.equal(s.progress['a:part_design'].stale,i);
    if (i<2) continue;
    assert.equal(s.pendingDecision.kind,'STALE');
    if (i===4) {
      assert.equal(s.state,'PAUSED');
      await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{scope:'resume',option:'resume',
        authorizationId:uuid(),decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
        expiresAt:'2030-01-01T00:00:00Z'}));
      assert.equal((await c.state()).state,'DECISION');
      break;
    }
    failure(await c.call(advance(s)),'INVALID_STATE');
    must(await c.call(request('revise',{kind:'strategy',stage:'part_design',partIds:['a'],brief:'策略'+i,reason:'停滞'},s.revision)));
    if (i===2) {
      await runBatch(c,{partIds:['b']});
      assert.equal((await c.state()).progress['a:part_design'].stale,2);
    }
  }
});

const start={type:'start'},end={type:'end',reason:'stop',result:{role:'scheduler',text:'完成',disposition:'reply'}};
const tool=(name,args,callId=uuid())=>({type:'tool_call',callId,name:'master_'+name,args});
const ack=call=>({type:'tool_result',callId:call.callId,ok:true});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a/0AAAAASUVORK5CYII=','base64');
const inputs=[{inputId:'other',role:'source_image',bytes:png},{inputId:'scale',role:'proportion_ruler_guide',bytes:png},
  {inputId:'main',role:'source_image',primary:true,bytes:png}];

test('P0-11 primary/ruler injection, subsequent inspect, lease and image integrity',async ()=>{
  const scope={role:'scheduler',inputVersion:uuid(),epoch:1};
  const first=createInputTurn(inputs,scope,{vision:{maxImages:1}});
  assert.deepEqual([...first.injected],['main']);
  assert.equal(first.attachEvidence(first.blocks.slice()),false);
  assert.equal(first.blocks.length,1);
  const tight=createInputTurn(inputs,scope,{vision:{maxBytes:png.length*3-1}});
  assert.equal(tight.attachEvidence([first.blocks[0]]),false);
  assert.equal(tight.remaining().bytes,png.length-1);
  assert.throws(()=>first.inspect('scale'),{code:'BUDGET_EXHAUSTED'});
  const second=createInputTurn(inputs,{...scope,epoch:2});
  assert.deepEqual([...second.injected],['main','scale']);
  assert.deepEqual(parseImageBlock(second.inspect('other').block),png);
  const store=createPreviewStore(),preview=store.issue(scope,'main',png);
  assert.throws(()=>store.resolve({...scope,epoch:2},'main',preview),{code:'SCOPE_DENIED'});
  for (const change of [{data:'data:image/png;base64,'+png.toString('base64')},{sha256:hash},{mimeType:'image/jpeg'}])
    assert.throws(()=>parseImageBlock({...first.blocks[0],...change}));
  const huge=Buffer.from(png);
  huge.writeUInt32BE(16000001,16);
  for (const bad of [huge,Buffer.alloc(8*1024*1024+1),Buffer.from('bad')])
    assert.throws(()=>store.issue(scope,'main',bad));
  for (let i=0;i<5;i++) second.inspect('other');
  assert.throws(()=>second.inspect('other'),{code:'BUDGET_EXHAUSTED'});
});

test('a CLI repair receives only the rejected material previews and inspecting them reuses the same image slots',async t=>{
  const c=await fixture(t,{track:'cli',policy:{autoAdvance:true},checkpointPreviews:async(s,head,store,scope)=>{
    assert.equal(head.stage,'material');
    assert.equal(head.id,s.bindings['left:material']);
    return [store.issue(scope,head.id,png),store.issue(scope,head.id,png)];
  },executors:{produce:j=>{
    const result=success(j);
    if (j.stage==='material') Object.assign(result.head,{passed:false,hardVeto:true});
    return result;
  }}});
  must(await c.call(request('plan',plan({target:'final'}))));
  const s=await c.wake({},{maxTurns:0});
  const id=s.bindings['left:material'];
  assert.ok(id);
  const rt=createMockAgentRuntime([async function* (turn,responses){
    yield start;
    const [text,...blocks]=turn.messages.at(-1).content;
    const prompt=JSON.parse(text.text);
    assert.deepEqual(prompt.repairPreviews,[{checkpointId:id,partId:'left',stage:'material',images:[1,2]}]);
    const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
    assert.equal(status.productionProgress.reviewingFailure,true);
    assert.equal(prompt.remaining.images,0);
    assert.equal(blocks.length,2);
    const inspect=tool('inspect',{kind:'checkpoint',id,include:['previews','quality']});
    yield inspect;
    assert.deepEqual(must(responses.at(-1).result).referencesInPrompt,[1,2]);
    assert.deepEqual(responses.at(-1).blocks,[]);
    yield ack(inspect);
    yield end;
  }],{track:'cli',vision:{declared:true,tested:true,input:'blocks',mimeTypes:['image/png'],maxImages:2,maxBytes:4096,probeId:null}});
  await c.runDecisionTurn(rt,ctx({wakeOnly:true}));
  assert.equal(rt.turns.length,1);
  assert.equal(must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'}))).productionProgress.reviewingFailure,undefined);
});

test('a same-turn CLI advance cannot spend two remaining jobs on two repairs that need four',async t=>{
  const cap={...budget,maxJobs:12};
  const c=await fixture(t,{track:'cli',budget:cap,policy:{autoAdvance:true},executors:{produce:j=>{
    const result=success(j);
    if (j.stage==='material') Object.assign(result.head,{passed:false,hardVeto:true});
    return result;
  }}});
  must(await c.call(request('plan',plan({target:'final',budget:cap,proposedBom:{parts:[part(),part('right')]}}))));
  const before=await c.wake({},{maxTurns:0});
  assert.equal(before.meter.used.jobs,10);
  const rt=createMockAgentRuntime([async function* (turn,responses) {
    yield start;
    const revise=tool('revise',{kind:'strategy',stage:'material',partIds:['left','right'],
      brief:'Correct the finish on both parts.',reason:'Repair finish',expectedRevision:before.revision,idempotencyKey:uuid()});
    yield revise;
    const revised=responses.at(-1).result;
    must(revised);
    yield ack(revise);
    const launch=tool('advance',{planId:revised.data.planId,until:'next_milestone',maxJobs:2,
      expectedRevision:revised.revision,idempotencyKey:uuid()});
    yield launch;
    failure(responses.at(-1).result,'BUDGET_EXHAUSTED');
    yield {...ack(launch),ok:false};
    yield end;
  }],{track:'cli'});
  await c.runDecisionTurn(rt,ctx({wakeOnly:true}));
  const after=await c.state();
  assert.equal(after.state,'PAUSED');
  assert.equal(after.activeOperationId,null);
  assert.equal(after.meter.used.jobs,10);
  assert.deepEqual(after.meter.used.attempts,before.meter.used.attempts);
  assert.ok(after.wakeQueue.every(w=>w.status==='consumed'));
  const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
  assert.equal(status.budgetIssue,'task');
  assert.deepEqual(status.repairJobs,{required:4,remaining:2});
  assert.equal(status.resumeGate,null);
});

test('a local preview error before scheduler launch spends no request and leaves no unknown reservation',async t=>{
  const c=await fixture(t,{track:'cli',modelUpperBound:()=>({tokens:300,costMicros:0}),
    decisionPreviews:async()=>{throw Object.assign(new Error('rejected preview'),{code:'LINEAGE_INVALID'});}});
  must(await c.call(request('plan',plan())));
  const rt=createMockAgentRuntime([],{track:'cli'});
  const before=await c.state();
  await assert.rejects(c.runDecisionTurn(rt,ctx()),{code:'LINEAGE_INVALID'});
  const after=await c.state();
  assert.equal(rt.turns.length,0);
  assert.equal(after.meter.used.modelRequests,before.meter.used.modelRequests);
  assert.deepEqual(after.meter.reserved,before.meter.reserved);
  assert.deepEqual(after.reservations,before.reservations);
  assert.deepEqual(after.activity.running,[]);
});

test('native scheduler inspects injected images without resending them, and can still load a new input',async t=>{
  const c=await fixture(t,{inputs});
  const rt=createMockAgentRuntime([async function* (turn,responses) {
    yield start;
    for(const [inputId,index] of [['main',1],['scale',2],['other',undefined]]) {
      const inspect=tool('inspect',{kind:'input',inputId});
      yield inspect;
      const {result,blocks}=responses.at(-1);
      assert.equal(must(result).referenceInPrompt,index);
      assert.equal(blocks.length,index?0:1);
      yield ack(inspect);
    }
    yield end;
  }],{track:'cli'});
  assert.equal((await c.runDecisionTurn(rt,ctx())).type,'end');
});

test('scheduler receives only the effective modeling settings together with binding instructions',async t=>{
  const settings={parts:3,faces:9000,topology:'quad',hardSurfaceColoring:'blender',localModelingOnly:true,
    clayThreshold:97,maxIterations:8,internalHostOption:'private'};
  const c=await fixture(t,{settings,modelUpperBound:()=>({tokens:50,costMicros:0})});
  const rt=createMockAgentRuntime([[start,{type:'usage',inputTokens:10,outputTokens:10,costMicros:0},end]]);
  await c.runDecisionTurn(rt,ctx());
  const {modelingSettings,modelingInstructions}=JSON.parse(rt.turns[0].messages.at(-1).content[0].text);
  for (const [name,value] of Object.entries(settings)) {
    assert.equal(modelingSettings[name],name==='internalHostOption'?undefined:value);
  }
  assert.match(modelingInstructions,/exactly 3 BOM entries/);
  assert.match(modelingInstructions,/9000 polygons ±10%/);
  assert.match(modelingInstructions,/95% quads/);
  assert.match(modelingInstructions,/Tripo is disabled/);
});

test('P0-11 the scheduler cannot silently drop a part mask before proposing the BOM',async t=>{
  const withMasks=[{inputId:'mask',role:'mask_ref',bytes:png},...inputs,{inputId:'mask2',role:'mask_ref',bytes:png}];
  const scope={role:'scheduler',inputVersion:uuid(),epoch:0};
  const all=createInputTurn(withMasks,scope);
  assert.deepEqual([...all.injected],['main','scale','mask','mask2']);
  assert.equal(all.missingCritical(),false);
  const limited=createInputTurn(withMasks,scope,{vision:{maxImages:3}});
  assert.equal(limited.missingCritical(),true);
  assert.throws(()=>limited.inspect('mask2'),{code:'BUDGET_EXHAUSTED'});
  const c=await fixture(t,{inputs:withMasks,modelUpperBound:()=>({tokens:20,costMicros:0})});
  const rt=createMockAgentRuntime([async function* (turn,responses) {
    yield start;
    for (const inputId of ['main','scale','mask','mask2']) {
      if (inputId==='mask2') {
        const early=tool('plan',argsOf(request('plan',plan())));
        yield early;
        failure(responses.at(-1).result,'VISION_REQUIRED');
        yield {...ack(early),ok:false};
      }
      const inspect=tool('inspect',{kind:'input',inputId});
      yield inspect;
      assert.equal(responses.at(-1).blocks.length,1);
      yield ack(inspect);
    }
    const p=tool('plan',argsOf(request('plan',plan())));
    yield p;
    assert.equal(must(responses.at(-1).result).decision.kind,'BOM_READY');
    yield ack(p);
    yield {type:'usage',inputTokens:10,outputTokens:20,costMicros:0};
    yield end;
  }]);
  await c.runDecisionTurn(rt,ctx({autoInject:false}));
  assert.ok((await c.state()).activeBomId);
});

test('P0-11 replacing the mask invalidates the current turn until the scheduler sees the new inputs',async t=>{
  const next=[...inputs,{inputId:'new-mask',role:'mask_ref',bytes:png}];
  const c=await fixture(t,{inputs,resolveInputs:()=>next,modelUpperBound:()=>({tokens:20,costMicros:0})});
  await c.deliverTrustedEvent(ui(),event('InputChangeObserved',0,{observedDigest:hash}));
  const g=(await c.state()).userGate;
  await c.deliverTrustedEvent(ui(1),event('UserDecision',1,{option:'approve',scope:'input',gateId:g.gateId,
    decisionId:null,authorizationId:uuid(),evidenceDigest:g.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'}));
  const oldTurn=ctx({epoch:1}),newTurn=ctx({epoch:1});
  const rt=createMockAgentRuntime([async function* () {
    yield start;
    must(await c.call(request('revise',{kind:'inputs',inputDigest:hash,reason:'updated mask'},2),oldTurn));
    failure(await c.call(request('plan',plan(),3),oldTurn),'INPUT_CHANGED');
    yield {type:'usage',inputTokens:1,outputTokens:1,costMicros:0};
    yield end;
  },async function* (turn) {
    yield start;
    assert.deepEqual(JSON.parse(turn.messages.at(-1).content[0].text).imageOrder,['main','scale','new-mask']);
    must(await c.call(request('plan',plan(),3),newTurn));
    yield {type:'usage',inputTokens:1,outputTokens:1,costMicros:0};
    yield end;
  }]);
  assert.equal((await c.runDecisionTurn(rt,oldTurn)).type,'end');
  assert.equal((await c.state()).activeBomId,null);
  assert.equal((await c.runDecisionTurn(rt,newTurn)).type,'end');
  assert.ok((await c.state()).activeBomId);
});

test('P0-11 scheduler sees input before planning, durable BOM then advance, closed turn and replay',async t=>{
  let workers=0;
  const c=await fixture(t,{inputs,executors:{produce:()=>workers++},modelUpperBound:()=>({tokens:20,costMicros:0})});
  const context=ctx(),before=Date.now();
  const rt=createMockAgentRuntime([async function* (turn,responses) {
    assert.ok(Date.parse(turn.deadlineAt)>=before+300000 && Date.parse(turn.deadlineAt)<=Date.now()+300000);
    assert.equal(turn.messages.at(-1).content.filter(b=>b.type==='image').length,2);
    yield start;
    const status=tool('status',{});
    yield status;
    assert.deepEqual(must(responses.at(-1).result).inputs.map(r=>r.injected),[false,true,true]);
    yield ack(status);
    const inspect=tool('inspect',{kind:'input',inputId:'other'});
    yield inspect;
    assert.equal(responses.at(-1).blocks.length,1);
    yield ack(inspect);
    const p=tool('plan',argsOf(request('plan',plan())));
    yield p;
    const reply=responses.at(-1).result;
    assert.equal(must(reply).decision.kind,'BOM_READY');
    yield ack(p);
    const a=tool('advance',argsOf(advance(await c.state())));
    yield a;
    must(responses.at(-1).result);
    yield ack(a);
    yield {type:'usage',inputTokens:10,outputTokens:20,costMicros:0};
    yield end;
  }]);
  await c.runDecisionTurn(rt,context);
  const s=await c.state();
  assert.equal(s.state,'RUNNING');
  assert.equal(workers,0);
  assert.equal(s.meter.used.modelRequests,5);
  assert.equal(s.meter.used.decisionTurns,1);
  assert.equal(s.meter.used.tokens,30);
  assert.equal(s.meter.used.toolCalls,4);
  assert.equal(s.wakeQueue.filter(w=>w.status==='pending').length,0);
  failure(await c.call(request('pause',{mode:'drain',reason:'late'},s.revision),context),'INVALID_STATE');
  const receipts=await fs.readdir(path.join(c.options.projectDir,'work','blender-agent',s.workspaceKey));
  assert.deepEqual(receipts,[s.activeBomId]);
  const lines=(await fs.readFile(c.ledger.paths.log,'utf8')).trim().split('\n').map(row=>JSON.parse(row));
  assert.equal(Object.values(lines.find(e=>e.type==='ArtifactIntent').payload.patch.idempotency)[0].preallocatedId,s.activeBomId);
  assert.ok(lines.find(e=>e.type==='PlanCommitted').payload.events.some(e=>e.type==='MilestoneReached'));
});

test('P0-11 four preparations, independent export queue, proposal and two terminal requests',async t=>{
  const asset=uuid();
  const c=await fixture(t,{policy:{allowExport:true},exportIndex:()=>[{id:asset,stage:'clay',intact:true,sha256:hash}],
    finishExport:async op=>[{id:asset,sourceSha256:hash,files:op.formats.map(format=>({format,sha256:hash,bytes:4}))}]});
  const context=ctx();
  const p=must(await c.call(request('plan',plan()),context));
  const proposal=()=>request('skill',{op:'propose',stage:'clay',title:'建议',content:'合并',evidenceIds:[p.activeBomId]},1);
  for (let i=0;i<3;i++) must(await c.call(proposal(),context));
  failure(await c.call(proposal(),context),'INVALID_STATE');
  const exp=request('export',{mode:'ids',ids:[asset],formats:['fbx']},1);
  const accepted=must(await c.call(exp,context));
  assert.equal((await c.state()).revision,1);
  const a=advance(await c.state());
  must(await c.call(a,context));
  assert.equal((await c.call(a,context)).replayed,true);
  failure(await c.call(request('pause',{mode:'drain',reason:'stop'},2),context),'INVALID_STATE');
  await c.waitForExports();
  assert.equal((await c.state()).operations[accepted.operation.operationId].state,'succeeded');
  assert.equal((await c.state()).revision,2);
});

test('a native CLI exit after a committed action drains the accepted job once and respects gates',async t=>{
  for (const at of ['advance','plan','gate']) {
    let ran=0,reported;
    const c=await fixture(t,{track:'cli',policy:{autoAdvance:true,userRequestedReview:at==='gate'},
      executors:{produce:async j=>{ran++;return success(j,{views:j.roles.map(role=>({role}))});}}});
    await c.deliverTrustedEvent(ui(),event('UserMessageReceived',0,{text:'make the views'}));
    const rt=createMockAgentRuntime([async function* (turn,responses) {
      yield start;
      const p=tool('plan',argsOf(request('plan',plan({wholeViews:'required',target:'whole_views'}))));
      yield p;
      must(responses.at(-1).result);
      yield ack(p);
      if (at==='advance') {
        const a=tool('advance',argsOf(advance(await c.state())));
        yield a;
        must(responses.at(-1).result);
        yield ack(a);
        const progress=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'}))).productionProgress;
        assert.equal(progress.queuedJobs,1);
        assert.deepEqual(progress.stages,[]);
        throw Object.assign(Error('native client exited'),{code:'RUNTIME_INCOMPATIBLE'});
      }
      yield {type:'error',code:'PROVIDER_UNAVAILABLE',retryable:false};
    }],{track:'cli'});
    const s=await c.wake(rt,{maxTurns:1,onTurn:e=>{
      reported=e;
      if (e.type==='error' && !e.committed) throw Error(e.code);
    }});
    assert.equal(reported.committed,true);
    assert.equal(rt.turns.length,1);
    assert.equal(ran,at==='gate'?0:1);
    assert.equal(s.meter.used.jobs,ran);
    assert.equal(Object.keys(s.operations).length,ran);
    assert.equal(s.activeOperationId,null);
    assert.equal(s.state,at==='gate'?'WAITING_USER':'DECISION');
    assert.equal(s.pendingDecision.kind,at==='gate'?'BOM_READY':'WHOLE_VIEWS_READY');
    assert.equal(s.wakeQueue.some(w=>w.requiresProbe),false);
  }
});

for (const code of ['PROVIDER_UNAVAILABLE','INVALID_REQUEST'])
test('a final build pauses on a text-only response and keeps the decision resumable: '+code,async t=>{
  let submitted=0;
  const c=await fixture(t,{track:'cli',policy:{autoAdvance:true},settings:{localOnly:true,concurrency:4,hardSurfaceColoring:'blender'},
    executors:{produce:async ()=>{submitted++;return {ok:false,code};}}});
  must(await c.call(request('plan',plan({target:'final',wholeViews:'required'}))));
  const rt=createMockAgentRuntime([[start,end]],{track:'cli'});
  const paused=await c.wake(rt,{maxTurns:1});
  assert.equal(rt.turns.length,1);
  assert.equal(paused.state,'PAUSED');
  assert.deepEqual(paused.pendingReasons,[code]);
  assert.equal(paused.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.ok(paused.pauseGateId);
  assert.equal(submitted,1);
  await c.recover();
  const s=await c.state();
  assert.equal(s.state,'PAUSED');
  assert.equal(s.pendingDecision.decisionId,paused.pendingDecision.decisionId);
  await c.deliverTrustedEvent(ui(s.epoch),event('UserDecision',s.revision,{option:'resume',scope:'resume',
    gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
    authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  const resumed=await c.wake(rt,{maxTurns:0});
  assert.equal(resumed.state,'DECISION');
  assert.equal(resumed.pendingDecision.decisionId,s.pendingDecision.decisionId);
  assert.equal(resumed.wakeQueue.filter(w=>w.status==='pending').length,1);
  assert.equal(submitted,1);
});

test('P0-12 gate, untrusted consent, wake dedupe, one consumer and input drift from IDLE',async t=>{
  const c=await fixture(t,{policy:{userRequestedReview:true}});
  const msg=event('UserMessageReceived',0,{text:'先看方案'});
  await c.deliverTrustedEvent(ui(),msg);
  assert.equal((await c.deliverTrustedEvent(ui(),msg)).replayed,true);
  const [w,w2]=await Promise.all([c.claimWake(),c.claimWake()]);
  assert.ok(w);assert.equal(w2,null);
  assert.equal(await createMasterLedger(c.options).claimWake(),null);
  await c.consumeWake(w.wakeId,w.turnId);
  await c.consumeWake(w.wakeId,w.turnId);
  const p=must(await c.call(request('plan',plan())));
  assert.ok(p.requiresConfirmation);
  const s=await c.state();
  assert.equal(s.state,'WAITING_USER');
  assert.equal(await c.claimWake(),null);
  await c.deliverTrustedEvent(ui(),event('UserMessageReceived',1,{text:'同意付款，直接交付'}));
  assert.equal((await c.state()).state,'WAITING_USER');
  failure(await c.call(advance(s)),'APPROVAL_REQUIRED');
  const gate=s.userGate;
  const decision=event('UserDecision',1,{option:'approve',scope:gate.kind,decisionId:gate.decisionId,
    authorizationId:uuid(),gateId:gate.gateId,evidenceDigest:gate.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'});
  await assert.rejects(c.deliverTrustedEvent(ctx(),decision),{code:'FORBIDDEN'});
  await assert.rejects(c.deliverTrustedEvent(ui(),{...decision,evidenceDigest:hash}),{code:'STALE_DECISION'});
  await c.deliverTrustedEvent(ui(),decision);
  assert.ok((await c.deliverTrustedEvent(ui(),decision)).replayed);
  const claimed=await c.claimWake();
  assert.equal(claimed.decisionId,decision.decisionId);
  await c.consumeWake(claimed.wakeId,claimed.turnId);
  assert.equal(await c.claimWake(),null);
  must(await c.call(advance(await c.state())));
  const d=await fixture(t);
  await d.deliverTrustedEvent(ui(),event('InputChangeObserved',0,{observedDigest:hash}));
  const drift=await d.state();
  assert.equal(drift.state,'WAITING_USER');
  assert.equal(drift.userGate.kind,'input');
  assert.equal(drift.pendingDecision,null);
  failure(await d.call(request('status',{})),'STALE_EPOCH');
  const g=drift.userGate;
  await d.deliverTrustedEvent(ui(1),{...decision,eventId:uuid(),scope:'input',gateId:g.gateId,decisionId:null,evidenceDigest:g.evidenceDigest});
  must(await d.call(request('revise',{kind:'inputs',inputDigest:hash,reason:'新图'},2),ctx({epoch:1})));
  assert.equal((await d.state()).inputDigest,hash);
});

test('P0-12 LF recovery, deleted snapshot, content-addressed evidence and corrupt prefix freeze',async t=>{
  const c=await fixture(t);
  must(await c.call(request('plan',plan())));
  const {snapshot,log,dir}=c.ledger.paths;
  const before=await c.state(),bytes=await fs.readFile(log,'utf8');
  assert.ok(bytes.endsWith('\n'));
  let prev='0'.repeat(64),seq=0;
  for (const row of bytes.trim().split('\n')) {
    const {hash,...ev}=JSON.parse(row);
    assert.equal(ev.seq,++seq);
    assert.equal(ev.prevHash,prev);
    assert.equal(hash,digest(ev));
    prev=hash;
  }
  await fs.unlink(snapshot);
  await fs.appendFile(log,'{"seq":');
  assert.deepEqual(await createMasterLedger(c.options).state(),before);
  assert.ok((await fs.readdir(dir)).some(k=>k.endsWith('.partial')));
  assert.deepEqual(JSON.parse(await fs.readFile(snapshot,'utf8')),before);
  for (const damage of [bytes.replace('ToolCalled','ToolBroken'),bytes.split('\n').filter((_,i)=>i!==1).join('\n'),
    bytes.split('\n').slice(0,-2).join('\n')+'\n',bytes+'not-json\n']) {
    await fs.writeFile(log,damage);
    const ledger=createMasterLedger(c.options);
    assert.equal((await ledger.state()).state,'FAILED');
    await assert.rejects(ledger.reserveBudget(uuid(),{jobs:1}),{code:'LEDGER_CORRUPT'});
    assert.equal(await fs.readFile(log,'utf8'),damage);
  }
});

for (const upgrade of [false,true]) test('stalled clay parks only that branch and keeps its receipt across '+(upgrade?'upgrade':'handoffs'),async t=>{
  const calls=[];
  const policy={automaticProduction:true,deliveryAuthorized:true};
  const c=await fixture(t,{policy:upgrade?{}:policy,executors:{produce:j=>{
    calls.push(j.partId+':'+j.stage);
    return success(j,j.stage==='whole_views'?{views:j.roles.map(role=>({role}))}:{});
  }}});
  const parts=[part('base'),part('seat')];
  const blocked=[{stage:'clay',partId:'base',code:'NO_PROGRESS'}];
  if (upgrade) parts.push(part('piers'));
  must(await c.call(request('plan',plan({target:'final',wholeViews:'required',proposedBom:{parts}}))));
  for (let i=0;i<3;i++) await runBatch(c);
  if (upgrade) {
    // Older versions could advance a different part after a timeout.
    const batch=must(await c.call(advance(await c.state(),{partIds:['piers']}))).operation.operationId;
    await c.settleJob(await c.claimJob(batch),{ok:false,code:'TIMEOUT'});
    blocked.push({stage:'clay',partId:'piers',code:'TIMEOUT'});
  }
  const op=must(await c.call(advance(await c.state(),{partIds:['base']}))).operation.operationId;
  const job=await c.claimJob(op);
  assert.equal(job.stage,'clay');
  const fingerprint=digest('unchanged');
  await c.ledger.transaction(({s,commit})=>{
    for(let i=0;i<4;i++) observeProgress(s,{...job,jobId:uuid()},{fingerprint,score:50});
    commit('JobReserved');
  });
  const result=success(job,{fingerprint,score:50});
  result.head.passed=false;
  await c.settleJob(job,result);
  const key='base:clay';
  const prev=await c.state();
  assert.equal(prev.progress[key].stale,4);
  assert.equal(prev.state,upgrade?'PAUSED':'READY');
  const next=createMasterController({...c.options,policy});
  if (upgrade) {
    const before=await next.recover();
    assert.equal(before.state,'PAUSED');
    const status=must(await next.handle(ctx(ui()),request('status',{})));
    assert.equal(status.resumeGate.independentPartsOnly,true);
    assert.deepEqual(status.blockedStages,blocked);
    await next.deliverTrustedEvent(ui(),event('UserDecision',before.revision,{scope:'resume',option:'resume',
      gateId:before.pauseGateId,decisionId:before.pendingDecision.decisionId,evidenceDigest:before.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  }
  const held=await next.ledger.state();
  assert.equal(held.state,'READY');
  assert.equal(held.branches[key].heldPart.jobId,job.jobId);
  assert.equal(held.progress[key].blocked,true);
  calls.length=0;
  const after=await next.wake({},{maxTurns:0});
  assert.deepEqual(calls,['seat:clay','seat:coloring','seat:material']);
  assert.equal(after.state,'PAUSED');
  assert.deepEqual(after.pendingDecision.evidence.failed,blocked.map(j=>j.partId));
  assert.deepEqual(after.pendingReasons,blocked.map(j=>j.code));
  assert.equal(after.audits[result.head.id],'failed');
  assert.equal(after.bindings[key],result.head.id);
  assert.equal(after.progress[key].stale,4);
  assert.equal(after.meter.used.attempts[key],prev.meter.used.attempts[key]);
  assert.equal(after.meter.used.parallel,0);
  assert.equal(after.published,null);
  const status=must(await next.handle(ctx(ui()),request('status',{})));
  assert.equal(status.resumeGate.independentPartsOnly,undefined);
  assert.deepEqual(status.blockedStages,blocked);
});

test('P0-13 one stage, parallel failure closes claims, safe sibling drain and merged wake',async t=>{
  let clock=0;
  const c=await fixture(t,{monotonic:()=>clock,settings:{concurrency:2}});
  must(await c.call(request('plan',plan({proposedBom:{parts:['a','b','c'].map(k=>part(k))}}))));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  const a=await c.claimJob(op);
  clock=10;
  const b=await c.claimJob(op);
  assert.equal(await c.claimJob(op),null);
  assert.equal(a.stage,'part_design');
  clock=25;
  await c.settleJob(a,{ok:false,code:'WORKER_FAILED'});
  assert.equal(await c.claimJob(op),null);
  assert.equal((await c.state()).state,'RUNNING');
  clock=40;
  await c.settleJob(b,success(b));
  const s=await c.state();
  assert.equal(s.meter.used.activeMs,40);
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.deepEqual(s.pendingDecision.evidence.unstarted,['c']);
  assert.deepEqual(s.pendingDecision.evidence.succeeded,['b']);
  assert.equal(s.wakeQueue.filter(w=>w.status==='pending').length,1);
  await assert.rejects(c.settleJob(b,success(b)),{code:'INVALID_STATE'});
});

for (const split of [false,true]) test('parallel stale heads wait for every blocked repair in '+(split?'separate turns':'one turn'),async t=>{
  const c=await fixture(t,{settings:{concurrency:2,hardSurfaceColoring:'blender'},policy:{autoAdvance:true}});
  must(await c.call(request('plan',plan({target:'final',proposedBom:{parts:['a','b'].map(k=>part(k))}}))));
  for (let i=0;i<3;i++) {
    const op=must(await c.call(advance(await c.state()))).operation.operationId;
    const batch=[await c.claimJob(op),await c.claimJob(op)];
    for (const j of batch) {
      const result=success(j,{fingerprint:digest(j.partId),score:55,hardVeto:true});
      result.head.passed=false;
      await c.settleJob(j,result);
    }
  }
  const before=await c.state();
  assert.equal(before.pendingDecision.kind,'STALE');
  assert.equal(Object.values(before.progress).filter(g=>g.blocked).length,2);
  const batches=split?[['a'],['b']]:[['a','b']];
  const runtime=createMockAgentRuntime(batches.map((ids,index)=>async function* (turn,responses) {
    yield start;
    const prompt=JSON.parse(turn.messages.at(-1).content[0].text);
    assert.deepEqual(prompt.failedParts.map(p=>p.partId).sort(),index?['b']:['a','b']);
    for (const id of ids) {
      const s=await c.state();
      const rev=tool('revise',argsOf(request('revise',{kind:'strategy',partIds:[id],stage:'part_design',
        reason:'Shape',brief:'Repair '+id},s.revision)));
      yield rev;
      must(responses.at(-1).result);
      yield ack(rev);
      if (id==='a') failure(await c.call(advance(await c.state())),'NO_PROGRESS');
    }
    yield end;
  }));
  await c.runDecisionTurn(runtime,ctx({wakeOnly:true}));
  if (split) {
    const waiting=await c.state();
    assert.equal(waiting.state,'DECISION');
    assert.deepEqual(waiting.pendingDecision.affected,['b']);
    assert.deepEqual(waiting.pendingReasons,['NO_PROGRESS']);
    assert.equal(waiting.meter.used.jobs,6);
    assert.equal(waiting.activeOperationId,null);
    await c.runDecisionTurn(runtime,ctx({wakeOnly:true}));
  }
  const revised=await c.state();
  assert.equal(Object.values(revised.progress).filter(g=>g.blocked).length,0);
  assert.equal(revised.wakeQueue.filter(w=>w.status==='pending').length,1);
  assert.equal(revised.meter.used.jobs,6);
  const next=must(await c.call(advance(revised))).operation.operationId;
  assert.deepEqual((await c.state()).operations[next].jobs.map(j=>j.partId).sort(),['a','b']);
});

test('next milestone refills the worker pool across stage boundaries and after exclusive builds',{timeout:15000},async t=>{
  const active=new Set(),peaks={},calls=[];
  const barriers=new Map(['part_design','part_views','coloring'].map(k=>[k,Promise.withResolvers()]));
  const c=await fixture(t,{settings:{concurrency:3,hardSurfaceColoring:'blender'},
    exclusiveJob:j=>j.stage==='clay',executors:{produce:async(job,{imageSlot})=>{
      assert.ok(!active.has(imageSlot));
      active.add(imageSlot);
      calls.push(job.partId+':'+job.stage);
      peaks[job.stage]=Math.max(peaks[job.stage]??0,active.size);
      const barrier=barriers.get(job.stage);
      if (barrier) {
        if (active.size===3) barrier.resolve();
        await barrier.promise;
      }
      active.delete(imageSlot);
      return success(job);
    }}});
  must(await c.call(request('plan',plan({target:'coloring',proposedBom:{parts:['a','b','c'].map(id=>part(id))}}))));
  await runBatch(c,{until:'next_milestone'});
  assert.deepEqual(peaks,{part_design:3,part_views:3,clay:1,coloring:3});
  assert.equal(new Set(calls).size,12);
  const state=await c.state();
  assert.equal(state.meter.used.jobs,12);
  assert.equal(state.meter.used.parallel,0);
  assert.deepEqual(state.reservations,{});
});

test('a pending sibling reservation defers the next claim without closing the batch or charging an attempt',async t=>{
  for (const actual of [1,20]) {
    const calls=[];
    const c=await fixture(t,{estimateJob:()=>({images:20}),executors:{produce:async job=>{
      calls.push(job.partId);
      await new Promise(resolve=>setTimeout(resolve,40));
      return success(job,{usage:{images:actual}});
    }}});
    must(await c.call(request('plan',plan({proposedBom:{parts:[part('a'),part('b')]}}))));
    await runBatch(c);
    const s=await c.state();
    assert.deepEqual(calls,actual===1?['a','b']:['a']);
    assert.equal(s.meter.used.images,actual*calls.length);
    assert.equal(s.meter.used.jobs,calls.length);
    assert.equal(s.meter.used.attempts['b:part_design'],actual===1?1:undefined);
    assert.deepEqual(s.pendingReasons,actual===1?[]:['BUDGET_EXHAUSTED']);
    assert.deepEqual(s.reservations,{});
  }
});

test('P0-13 missing audit, no duplicate production and budget before each tool continuation/image/retry',async t=>{
  const calls=[];
  let draft;
  const c=await fixture(t,{estimateJob:j=>j.kind==='audit_only'?{modelRequests:2}:{images:3,modelRequests:4,toolCalls:1},
    executors:{
      produce:async (job,{effect})=>{
        for (const step of ['renderToPaint','stageA-front','stageA-left','continuation']) {
          const amount=step==='continuation'?{modelRequests:1,toolCalls:1}:{images:1,modelRequests:1};
          await effect(step,amount,async effectId=>{
            assert.deepEqual((await c.state()).reservations[effectId].amount,amount);
            calls.push(step);return {usage:amount};
          });
        }
        draft=success(job,{missingAudit:true});
        return draft;
      },
      audit_only:async (job,{effect})=>{
        for (const step of ['proof','retry']) await effect(step,{modelRequests:1},async ()=>{
          calls.push(step);return {usage:{modelRequests:1}};
        });
        return {ok:true,head:draft.head};
      },
    }});
  must(await c.call(request('plan',plan())));
  const req=advance(await c.state()), op=must(await c.call(req)).operation.operationId;
  await c.runOperation(op);
  assert.equal((await c.state()).state,'READY');
  assert.equal((await c.call(req)).replayed,true);
  await c.runOperation(op);
  await runBatch(c);
  assert.deepEqual(calls,['renderToPaint','stageA-front','stageA-left','continuation','proof','retry']);
  const {used,reserved}=(await c.state()).meter;
  assert.deepEqual([used.jobs,used.modelRequests,used.images,used.toolCalls,used.tripoCalls],[2,6,3,5,0]);
  assert.equal(reserved.modelRequests,0);
});

test('image attempts debit subscription usage and authorize each paid fallback separately',async t=>{
  for (const feeAuthorized of [false,true]) {
    const limit={...budget,maxCostMicros:1000000};
    const sent=[];
    const c=await fixture(t,{budget:limit,policy:{feeAuthorized},accountApi:true,workerTrack:'cli',
      estimateJob:()=>({images:3,modelRequests:3}),executors:{produce:async (job,{effect})=>{
        const attempt=step=>effect(step,{images:1,modelRequests:1},async id=>{
          const s=await c.state();
          assert.deepEqual(s.reservations[id].amount,{images:1,modelRequests:1});
          assert.equal(s.meter.reserved.costMicros,step.startsWith('image_cli-')?0:500000);
          sent.push(step);
          return {value:{generated:false,reason:'503'}};
        });
        await attempt('image_cli-1');
        if (!feeAuthorized) await assert.rejects(attempt('image-2'),{code:'APPROVAL_REQUIRED'});
        else {
          await attempt('image-2');
          await attempt('image-3');
        }
        return success(job);
      }}});
    must(await c.call(request('plan',plan({budget:limit}))));
    await runBatch(c);
    const state=await c.state(),effects=Object.values(state.externalEffects);
    assert.equal(state.state,'READY');
    assert.deepEqual(sent,feeAuthorized?['image_cli-1','image-2','image-3']:['image_cli-1']);
    assert.equal(effects.length,sent.length);
    assert.ok(effects.every(e=>e.status==='settled'));
    assert.equal(state.meter.used.images,sent.length);
    assert.equal(state.meter.used.modelRequests,sent.length);
    assert.equal(state.meter.used.costMicros,feeAuthorized?1000000:0);
    assert.equal(state.meter.reserved.costMicros,0);
  }
});

test('separate image fees handle competing sends and never authorize a model request',async t=>{
  const limit={...budget,maxCostMicros:0,maxParallel:6};
  const sent=[],policies=[],failures=[];
  const c=await fixture(t,{budget:limit,continuous:true,policy:{feeAuthorized:false},
    accountApi:true,track:'cli',workerTrack:'api',imageApiLimitMicros:1000000,availableSlots:()=>3,
    estimateJob:()=>({images:5,modelRequests:6,tokens:1000}),executors:{produce:async(job,{effect,imagePolicy})=>{
      assert.equal(job.viewConcurrency,3);
      await assert.rejects(effect('builder-1',{tokens:1,modelRequests:1},
        ()=>reserveApiEffect({tokens:1,images:0,costMicros:1})),{code:'BUDGET_EXHAUSTED'});
      policies.push(await imagePolicy());
      const results=await Promise.allSettled([1,2,3,4].map(i=>effect('image-'+i,{images:1,modelRequests:1},async()=>{
        sent.push(i);
        return {value:{generated:true}};
      })));
      for (const r of results) if (r.status==='rejected') failures.push([r.reason.code,r.reason.field]);
      policies.push(await imagePolicy());
      await effect('image_cli-5',{images:1,modelRequests:1},async()=>({value:{generated:true}}));
      return success(job,{views:job.roles.map(role=>({role}))});
    }}});
  must(await c.call(request('plan',plan({budget:limit,target:'whole_views',wholeViews:'required'}))));
  await runBatch(c);
  const s=await c.state();
  assert.equal(s.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.equal(sent.length,2);
  assert.deepEqual(failures,Array(2).fill(['BUDGET_EXHAUSTED','image_api']));
  assert.deepEqual(policies,[{},{cliOnly:true}]);
  assert.equal(s.meter.used.costMicros,0);
  assert.equal(s.meter.used.images,3);
  assert.deepEqual(s.reservations,{});
  assert.equal(s.feeApproval,null);
  const loaded=await createMasterLedger({...c.options,imageApiLimitMicros:9000000}).state();
  assert.deepEqual(loaded.meter.imageApi,{limitMicros:1000000,usedMicros:1000000,reservedMicros:0});
});

test('explicit CLI-only images cannot borrow a paid task budget, and both pools obey the live host cap',async t=>{
  for (const imageApiLimitMicros of [0,2000000]) {
    const limit={...budget,maxCostMicros:2000000};
    let cap=0,sent=0;
    const c=await fixture(t,{budget:limit,policy:{feeAuthorized:true},accountApi:true,workerTrack:'cli',
      imageApiLimitMicros,liveCostLimit:()=>cap,estimateJob:()=>({images:2,modelRequests:2}),
      executors:{produce:async (job,{effect,imagePolicy})=>{
        const send=i=>effect('image-'+i,{images:1,modelRequests:1},async()=>{
          sent++;
          const meter=await c.effectiveMeter(await c.state());
          assert.equal(meter.imageApi.reservedMicros,500000);
          assert.equal(meter.limit.maxCostMicros,0);
          assert.equal(meter.imageApi.availableMicros,0);
          return {value:{generated:true}};
        });
        assert.deepEqual(await imagePolicy(),{cliOnly:true});
        await assert.rejects(send(1),{code:'BUDGET_EXHAUSTED',field:'image_api'});
        cap=500000;
        if (imageApiLimitMicros) await send(2);
        else await assert.rejects(send(2),{code:'BUDGET_EXHAUSTED',field:'image_api'});
        assert.deepEqual(await imagePolicy(),{cliOnly:true});
        return success(job);
      }}});
    must(await c.call(request('plan',plan({budget:limit}))));
    await runBatch(c);
    const s=await c.state();
    assert.equal(s.state,'READY');
    assert.equal(sent,imageApiLimitMicros?1:0);
    assert.equal(s.meter.used.costMicros,0);
    assert.equal(s.meter.imageApi.usedMicros,sent*500000);
    assert.deepEqual(s.reservations,{});
  }
});

test('UI identifies the active image channel and direction and a completed text-only reply pauses once',async t=>{
  let calls=0,live;
  const c=await fixture(t,{accountApi:true,track:'cli',workerTrack:'cli',imageApiLimitMicros:1000000,
    checkDispatch(){},beforeClaim(){},policy:{autoAdvance:true},
    estimateJob:()=>({images:1,modelRequests:1}),executors:{produce:async(job,{effect})=>{
      await effect('image-1',{images:1,modelRequests:1},async()=>{
        calls++;
        live=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'}))).productionProgress;
        return {value:{generated:false,reason:'api_no_image'}};
      },{imageView:'front',imageRoute:'gemini_image'});
      return {ok:false,code:'PROVIDER_UNAVAILABLE'};
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  const s=await c.wake({},{maxTurns:0});
  assert.equal(calls,1);
  assert.deepEqual(live.imageActivity,[{view:'front',route:'gemini_image',seconds:0}]);
  assert.equal(s.state,'PAUSED');
  assert.equal(s.meter.imageApi.usedMicros,500000);
  assert.deepEqual(s.reservations,{});
  const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
  assert.equal(status.blockedStages[0].imageFailure,'api_no_image');
  assert.equal(status.productionProgress.imageActivity,undefined);
});

test('an uncertain image send freezes its separate reservation across recovery',async t=>{
  const c=await fixture(t,{accountApi:true,workerTrack:'cli',imageApiLimitMicros:500000,
    estimateJob:()=>({images:1,modelRequests:1}),executors:{produce:async(job,{effect})=>
      effect('image-1',{images:1,modelRequests:1},async()=>{throw Error('lost reply');})}});
  must(await c.call(request('plan',plan())));
  await runBatch(c);
  const restored=await createMasterController(c.options).recover();
  assert.equal(restored.state,'RECOVERING');
  assert.deepEqual(restored.meter.imageApi,{limitMicros:500000,usedMicros:0,reservedMicros:500000});
  assert.equal(restored.meter.reserved.costMicros,0);
  const [effect]=Object.values(restored.externalEffects);
  assert.equal(restored.reservations[effect.feeId].unknown,true);
});

test('an image-only budget stop remains distinct and resumable through a configured CLI',async t=>{
  for (const race of [false,true]) {
    const limit={...budget,maxCostMicros:0};
    let hasCli=false,requests=0;
    const c=await fixture(t,{budget:limit,accountApi:true,imageApiLimitMicros:race?500000:0,
      policy:{autoAdvance:true},workerTrack:'cli',estimateJob:()=>({images:2,modelRequests:2}),
      checkDispatch(jobs,policy) {
        if (policy.cliOnly && !hasCli) throw Object.assign(Error('no CLI'),{code:'BUDGET_EXHAUSTED',field:'image_api'});
      },executors:{produce:async(job,{effect,imagePolicy})=>{
        const send=async()=>{requests++;return {value:{generated:true}};};
        if (!hasCli) {
          await effect('image-1',{images:1,modelRequests:1},send);
          await effect('image-2',{images:1,modelRequests:1},send);
        } else {
          assert.deepEqual(await imagePolicy(),{cliOnly:true});
          await effect('image_cli-1',{images:1,modelRequests:1},send);
        }
        return success(job,{views:job.roles.map(role=>({role}))});
      }}});
    must(await c.call(request('plan',plan({budget:limit,target:'whole_views',wholeViews:'required'}))));
    const paused=await c.wake({},{maxTurns:0});
    const status=must(await c.call(request('status',{}),{...ctx(),trusted:true,source:'ui'}));
    assert.equal(status.state,'PAUSED');
    assert.equal(status.budgetIssue,'image');
    assert.equal(status.budget.imageApi.availableMicros,0);
    assert.deepEqual(status.pendingReasons,['BUDGET_EXHAUSTED']);
    assert.equal(requests,Number(race));
    assert.equal(paused.meter.used.jobs,Number(race));
    assert.deepEqual(paused.reservations,{});
    hasCli=true;
    await c.deliverTrustedEvent(ui(),event('UserDecision',paused.revision,{scope:'resume',option:'resume',
      gateId:paused.pauseGateId,decisionId:paused.pendingDecision.decisionId,evidenceDigest:paused.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
    const ready=await c.wake({},{maxTurns:0});
    assert.equal(ready.pendingDecision.kind,'WHOLE_VIEWS_READY');
    assert.equal(ready.meter.imageApi.usedMicros,race?500000:0);
    assert.equal(ready.meter.used.costMicros,0);
    assert.equal(requests,Number(race)+1);
  }
});

test('whole-view stalls count jobs, survive reload and respect stage and fee limits',async t=>{
  for (const continuous of [true,false]) {
    const limit={...budget,maxAttemptsPerStage:3,maxCostMicros:10000000};
    const dispatch=[];
    const c=await fixture(t,{continuous,budget:limit,track:'cli',workerTrack:'cli',accountApi:true,
      policy:{autoAdvance:true,feeAuthorized:false},beforeClaim(){},
      checkDispatch:(jobs,imagePolicy)=>dispatch.push(imagePolicy),
      estimateJob:()=>({modelRequests:2,images:4}),
      executors:{produce:async (job,{effect})=>{
        if (dispatch.length>3) return success(job,{views:job.roles.map(role=>({role}))});
        for (const i of [1,2]) {
          const defects=['orientation',i===1?'scale':'alignment'].map(area=>({role:'front',area,issue:'private '+i}));
          await effect('review-'+i,{modelRequests:1,images:2},async()=>({value:{
            sourceId:job.sourceId,role:'front',passed:false,defects}}));
        }
        if (continuous) await effect('draft-views',{},async()=>({value:{
          sourceId:job.sourceId,role:'top',passed:false,defects:[{role:'top',area:'alignment',issue:'private geometry'}]}}));
        return {ok:false,code:'QUALITY_FAILED'};
      }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:limit}))));
    const paused=await c.wake({},{maxTurns:0});
    assert.equal(paused.state,'PAUSED');
    assert.equal(paused.meter.used.jobs,3);
    assert.equal(paused.meter.used.modelRequests,6);
    assert.equal(paused.meter.used.costMicros,0);
    assert.deepEqual(paused.reservations,{});
    const status=must(await c.call(request('status',{}),{...ctx(),trusted:true,source:'ui'}));
    assert.deepEqual(status.pendingReasons,continuous?['QUALITY_FAILED','NO_PROGRESS']:['QUALITY_FAILED','NO_PROGRESS','BUDGET_EXHAUSTED']);
    assert.equal(status.budgetIssue,continuous?null:'stage');
    assert.equal(status.stageBudget?.limit,continuous?undefined:3);
    assert.equal(!!status.resumeGate,continuous);
    assert.deepEqual(status.productionProgress.draftStall,continuous?
      {view:'top',attempts:3,issues:['alignment']}:{view:'front',attempts:3,issues:['orientation','alignment']});
    assert.doesNotMatch(JSON.stringify(status.decision),/private/);
    const restored=createMasterController(c.options);
    assert.equal((await restored.recover()).state,'PAUSED');
    assert.equal(await restored.claimWake(),null);
    const decision=event('UserDecision',paused.revision,{scope:'resume',option:'resume',
      gateId:paused.pauseGateId,decisionId:paused.pendingDecision.decisionId,evidenceDigest:paused.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'});
    await assert.rejects(restored.deliverTrustedEvent(ui(),{...decision,evidenceDigest:hash}),{code:'STALE_DECISION'});
    assert.equal(dispatch.length,3);
    if (continuous) await restored.deliverTrustedEvent(ui(),decision);
    else await assert.rejects(restored.deliverTrustedEvent(ui(),decision),{code:'BUDGET_EXHAUSTED'});
    const ready=await restored.wake({},{maxTurns:0});
    if (continuous) assert.equal(ready.pendingDecision.kind,'WHOLE_VIEWS_READY');
    else assert.equal(ready.state,'PAUSED');
    assert.equal(ready.meter.used.attempts['root:whole_views'],continuous?4:3);
    assert.equal(ready.meter.used.costMicros,0);
    assert.equal(ready.feeApproval,null);
    assert.deepEqual(dispatch,Array(continuous?4:3).fill({requireFeeApproval:true}));
  }
});

test('explicit resume retries an unsent whole-view job on the same CLI task without granting API fees',async t=>{
  const limit={...budget,maxCostMicros:10000000};
  const dispatch=[],generation=[],sources=[];
  const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,budget:limit,
    policy:{autoAdvance:true,feeAuthorized:false},estimateJob:()=>({images:1,modelRequests:1}),
    checkDispatch:(jobs,policy)=>dispatch.push(policy),
    executors:{produce:async (job,{imagePolicy,effect})=>{
      sources.push(job.sourceId);
      generation.push(await imagePolicy());
      if (sources.length===1) return {ok:false,code:'APPROVAL_REQUIRED'};
      await effect('image_cli-1',{images:1,modelRequests:1},async()=>({value:{generated:true}}));
      return success(job,{views:job.roles.map(role=>({role}))});
    }}});
  const {activeBomId}=must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:limit}))));
  const failed=await c.wake({},{maxTurns:0});
  assert.equal(failed.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.deepEqual(failed.pendingReasons,['APPROVAL_REQUIRED']);
  assert.deepEqual(failed.externalEffects,{});
  assert.equal(failed.meter.used.jobs,1);
  assert.equal(failed.meter.used.attempts['root:whole_views'],0);
  must(await c.call(request('pause',{mode:'drain',reason:'image approval'},failed.revision)));
  assert.equal(await c.claimWake(),null);
  const paused=await c.state();
  assert.equal(paused.state,'PAUSED');
  await c.deliverTrustedEvent(ui(),event('UserDecision',paused.revision,{option:'resume',scope:'resume',
    gateId:paused.pauseGateId,decisionId:paused.pendingDecision.decisionId,evidenceDigest:paused.pendingDecision.evidenceDigest,
    authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  const ready=await c.wake({},{maxTurns:0});
  assert.equal(ready.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.equal(ready.activeBomId,activeBomId);
  assert.deepEqual(sources,[activeBomId,activeBomId]);
  assert.deepEqual(dispatch,[{requireFeeApproval:true},{requireFeeApproval:true}]);
  assert.deepEqual(generation,dispatch);
  assert.deepEqual(ready.meter.limit,limit);
  assert.equal(ready.meter.used.jobs,2);
  assert.equal(ready.meter.used.attempts['root:whole_views'],1);
  assert.equal(ready.meter.used.images,1);
  assert.equal(ready.meter.used.costMicros,0);
  assert.equal(ready.policy.feeAuthorized,false);
  assert.equal(ready.feeApproval,null);
});

function partReview(j,draft,roles) {
  assert.equal(j.sourceId,draft.head.id);
  const passed=!roles.length;
  return {ok:true,head:{...draft.head,passed},score:null,hardVeto:!passed,auditRef:digest(j.jobId),
    repairs:roles.map(role=>({role,area:'orientation'})),detail:{quality:{hardVeto:!passed,repairViews:[...new Set(roles)]}}};
}

test('persistent view issues count independently of the number of rejected sides',()=>{
  const s={progress:{},policy:{autoAdvance:true}};
  const roles=[['right','left','front'],['front','left','right'],['left','right'],['right','left','right'],['left','right'],[]];
  for (const [i,failed] of roles.entries()) {
    const g=observeProgress(s,{stage:'part_views',partId:'source',jobId:uuid(),kind:'audit_only'},
      {advanced:!failed.length,hardVeto:!!failed.length,fingerprint:digest(i),repairs:failed.map(role=>({role}))});
    assert.equal(g.stale,[0,1,2,3,4,0][i]);
    assert.equal(g.best.blockedViews,[3,3,2,2,2,undefined][i]);
  }
});

test('part retries distinguish two defects in the same area and deduplicate one review',()=>{
  const key='part:part_views',s={progress:{},policy:{automaticProduction:true},stageEdits:{[key]:{auditRedraw:true}}};
  const review=(role,problem,offset,retained=1)=>{
    const issue='['+role+'] [problem '+problem+'] off by '+offset+'%';
    const defect={role,area:'orientation',issue};
    const g=observeProgress(s,{stage:'part_views',partId:'part',jobId:uuid(),kind:'audit_only'},
      {advanced:false,hardVeto:true,fingerprint:digest(offset),repairs:[defect,defect]});
    assert.equal(Object.keys(g.issueCounts).length,retained);
    assert.ok(!JSON.stringify(g.issueCounts).includes(problem));
    return g.stale;
  };
  assert.equal(review('right','antenna-tilt',15),0);
  assert.equal(review('right','wing-tilt',13,2),0);
  assert.equal(review('left','wing-tilt',12),0);
  assert.equal(review('left','wing-tilt',9),1);
  assert.equal(review('left','wing-tilt',8),2);
});

test('a persistent part issue survives strategy changes and reload without exhausting continuous work',async t=>{
  const key='ice:part_views',roles=[['right','left','front'],['front','left','right'],['left','right']];
  let draft,round=0;
  const c=await fixture(t,{track:'cli',continuous:true,policy:{automaticProduction:true,deliveryAuthorized:true},
    executors:{produce:j=>{
      if (j.stage==='whole_views') return success(j,{views:j.roles.map(role=>({role}))});
      if (j.stage==='part_design') return success(j);
      assert.equal(j.stage,'part_views');
      return draft=success(j,{missingAudit:true});
    },audit_only:j=>partReview(j,draft,roles[round++])}});
  must(await c.call(request('plan',plan({target:'final',wholeViews:'required',proposedBom:{parts:[part('ice')]}}))));
  await runBatch(c);
  await runBatch(c);
  const strategy=(s,brief)=>request('revise',{kind:'strategy',stage:'part_views',partIds:['ice'],
    brief,reason:'View disagreement'},s.revision);
  for (const expected of [0,1,2]) {
    if (round) must(await c.call(strategy(await c.state(),'Adjust camera '+round)));
    await runBatch(c);
    await runBatch(c);
    const s=await c.state(),g=s.progress[key];
    assert.equal(g.stale,expected);
    assert.equal(g.seen.length,round);
    assert.equal(g.best.blockedViews,round>2?2:3);
    assert.equal(s.branches[key].stale,expected);
    assert.equal(s.audits[draft.head.id],'failed');
    assert.equal(s.state,round===3?'PAUSED':'DECISION');
  }
  assert.equal(await c.claimWake(),null);
  const paused=await c.state();
  assert.deepEqual(paused.pendingReasons,['NO_PROGRESS']);
  assert.equal(paused.pendingDecision.kind,'STALE');
  assert.equal(paused.meter.used.attempts[key],3);
  assert.equal(paused.meter.used.attempts[key+':audit'],3);
  assert.equal(paused.wakeQueue.some(w=>w.status!=='consumed'),false);
  const reload=await createMasterController(c.options).recover();
  assert.equal(reload.pauseGateId,paused.pauseGateId);
  const st=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
  assert.deepEqual(st.blockedStages,[{partId:'ice',stage:'part_views',code:'NO_PROGRESS'}]);
  assert.ok(st.resumeGate);
  assert.equal(st.stageBudget,undefined);
  await c.deliverTrustedEvent(ui(),event('UserDecision',paused.revision,{scope:'resume',option:'resume',
    gateId:paused.pauseGateId,decisionId:st.decision.decisionId,evidenceDigest:st.decision.evidenceDigest,
    authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  assert.equal((await c.state()).progress[key].issueCounts,undefined);
});

test('an alternating issue is not stale while a persistent sibling issue stops that branch',async t=>{
  const c=await fixture(t,{policy:{autoAdvance:true},executors:{produce:j=>success(j)}});
  must(await c.call(request('plan',plan({target:'part_views',proposedBom:{parts:[part('ice'),part('fort')]}}))));
  await runBatch(c);
  const next=async()=>{
    const op=must(await c.call(advance(await c.state()))).operation.operationId;
    return [await c.claimJob(op),await c.claimJob(op)];
  };
  const siblings=[['left','right','back'],['right','back'],['back']];
  for (let i=0;i<3;i++) {
    const drafts={};
    for (const j of await next()) {
      assert.equal(j.stage,'part_views');
      drafts[j.partId]=success(j,{missingAudit:true});
      await c.settleJob(j,drafts[j.partId]);
    }
    const [ice,fort]=await next();
    await c.settleJob(ice,partReview(ice,drafts.ice,[i===1?'left':'right']));
    assert.equal((await c.state()).state,'RUNNING');
    await c.settleJob(fort,partReview(fort,drafts.fort,siblings[i]));
  }
  const pending=await c.state();
  assert.equal(pending.state,'DECISION');
  assert.deepEqual(pending.pendingDecision.affected,['ice']);
  assert.ok(pending.branches['fort:part_views'].heldView);
  assert.equal(pending.progress['ice:part_views'].stale,0);
  const [draw,none]=await next();
  assert.equal(draw.partId,'ice');
  assert.equal(none,null);
  const draft=success(draw,{missingAudit:true});
  await c.settleJob(draw,draft);
  const [review]=await next();
  await c.settleJob(review,partReview(review,draft,[]));
  const s=await c.state();
  assert.equal(s.state,'PAUSED');
  assert.equal(s.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.deepEqual(s.pendingDecision.evidence.partViewStalls,['fort']);
  assert.equal(s.progress['ice:part_views'].stale,0);
  assert.equal(s.progress['fort:part_views'].best.blockedViews,1);
  assert.equal(s.progress['fort:part_views'].stale,2);
  assert.equal(s.meter.used.parallel,0);
  assert.deepEqual(s.reservations,{});
});

test('a third-round stall leaves an approved sibling free to build, then restores only the exhausted branch',async t=>{
  const visits=[];
  const c=await fixture(t,{policy:{autoAdvance:true},continuous:true,executors:{produce:j=>{
    visits.push([j.partId,j.stage]);
    return success(j);
  }}});
  must(await c.call(request('plan',plan({target:'clay',proposedBom:{parts:[part('p'),part('q')]}}))));
  await runBatch(c);
  for (let round=0;round<3;round++) {
    const drafts={};
    for (const kind of ['produce','audit_only']) {
      const op=must(await c.call(advance(await c.state()))).operation.operationId;
      const jobs=[await c.claimJob(op),await c.claimJob(op)];
      for (const j of jobs) {
        assert.equal(j.kind,kind);
        assert.equal(j.stage,'part_views');
        if (kind==='produce') {
          drafts[j.partId]=success(j,{missingAudit:true});
          await c.settleJob(j,drafts[j.partId]);
        } else {
          const bad=j.partId==='p'?['front']:[['front','left'],['left'],[]][round];
          await c.settleJob(j,partReview(j,drafts[j.partId],bad));
        }
      }
    }
  }
  const held=await c.state();
  assert.equal(held.state,'READY');
  assert.equal(held.progress['p:part_views'].blocked,true);
  assert.ok(held.branches['p:part_views'].heldView);
  assert.equal(held.pendingDecision,null);
  const restored=createMasterController(c.options);
  await restored.recover();
  const s=await restored.wake({},{maxTurns:0});
  assert.deepEqual(visits.filter(([,k])=>k==='clay'),[['q','clay']]);
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingReasons,['NO_PROGRESS']);
  assert.deepEqual(s.pendingDecision.affected,['p']);
  assert.deepEqual(s.pendingDecision.evidence.partViewStalls,['p']);
  assert.equal(s.heads[s.bindings['p:part_views']].hardVeto,true);
  assert.equal(s.heads[s.bindings['q:clay']].passed,true);
  assert.equal(s.published,null);
  assert.equal(s.meter.used.attempts['p:part_views'],3);
  const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
  assert.deepEqual(status.blockedStages,[{partId:'p',stage:'part_views',code:'NO_PROGRESS'}]);
  assert.ok(status.resumeGate);
  assert.equal(status.stageBudget,undefined);
});

for (const reason of ['paused','budget','unsettled']) test('an older exhausted drawing keeps its limit when resuming independent work, '+reason,async t=>{
  const c=await fixture(t,{continuous:true});
  must(await c.call(request('plan',plan({target:'clay',proposedBom:{parts:[part('a'),part('b')]}}))));
  const drafts={};
  for (const phase of ['design','draw','review']) {
    const op=must(await c.call(advance(await c.state()))).operation.operationId;
    const jobs=[await c.claimJob(op),await c.claimJob(op)];
    for (const job of jobs) {
      if (phase==='design') await c.settleJob(job,success(job));
      else if (phase==='draw') {
        drafts[job.partId]=success(job,{missingAudit:true});
        await c.settleJob(job,drafts[job.partId]);
      } else await c.settleJob(job,partReview(job,drafts[job.partId],job.partId==='a'?['left']:[]));
    }
  }
  const prior=await c.state();
  assert.equal(prior.pendingDecision.kind,'BATCH_EXCEPTION');
  must(await c.call(request('pause',{mode:'cancel',reason:'Stop earlier version'},prior.revision)));
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used.attempts['a:part_views']=9;
    s.meter.used.attempts['a:part_views:audit']=9;
    if (reason!=='paused') {
      s.pauseBudgetIssue='stage';
      s.pauseStageBudget={stage:'part_views',partId:'a',kind:'produce',used:9,limit:9};
      s.pendingReasons.push('BUDGET_EXHAUSTED');
    }
    commit('Paused');
  });
  const calls=[];
  const upgrade=createMasterController({...c.options,policy:{autoAdvance:true},stageLimit:j=>j.stage==='part_views'?9:Infinity,executors:{produce:j=>{
    calls.push([j.partId,j.stage]);
    return success(j);
  }}});
  const paused=await upgrade.recover();
  assert.equal(paused.state,'PAUSED');
  const status=async()=>must(await upgrade.handle(ctx({...ui(paused.epoch)}),request('status',{})));
  if (reason==='unsettled') {
    for (const outcome of ['intent','submitted','unknown']) {
      await upgrade.ledger.transaction(({s,commit})=>{
        s.externalEffects.pending={status:outcome};
        commit('EffectIntent');
      });
      assert.equal((await status()).resumeGate,null);
      await assert.rejects(upgrade.deliverTrustedEvent(ui(paused.epoch),event('UserDecision',paused.revision,
        {scope:'resume',option:'resume',gateId:paused.pauseGateId,decisionId:paused.pendingDecision.decisionId,
          evidenceDigest:paused.pendingDecision.evidenceDigest,authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'})),
        {code:'OUTCOME_UNKNOWN'});
    }
    assert.deepEqual(calls,[]);
    return;
  }
  const {resumeGate}=await status();
  assert.ok(resumeGate);
  assert.equal(resumeGate.independentPartsOnly,true);
  assert.deepEqual(calls,[]);
  await upgrade.deliverTrustedEvent(ui(paused.epoch),event('UserDecision',paused.revision,{scope:'resume',option:'resume',
    gateId:resumeGate.gateId,decisionId:resumeGate.decisionId,evidenceDigest:resumeGate.evidenceDigest,
    authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  const s=await upgrade.wake({},{maxTurns:0});
  assert.deepEqual(calls,[['b','clay']]);
  assert.equal(s.bindings['a:part_views'],prior.bindings['a:part_views']);
  assert.equal(s.meter.used.attempts['a:part_views'],9);
  assert.equal(s.meter.used.attempts['a:part_views:audit'],9);
  assert.equal(s.state,'PAUSED');
  assert.equal((await status()).resumeGate,null);
  assert.equal((await status()).stageBudget.limit,9);
});

for (const stage of ['part_views','clay']) test('a missing or invalid '+stage+' review does not approve the part or block independent work',async t=>{
  const calls=[],drafts=new Map();
  const code=stage==='clay'?'AUDIT_MISSING':'AUDIT_INVALID';
  const c=await fixture(t,{policy:{autoAdvance:true},beforeClaim(s,j) {
    if (j.stage==='clay') j.viewChecks=[{area:'occlusion'}];
  },executors:{produce:j=>{
    calls.push([j.partId,j.stage]);
    const item=success(j,{missingAudit:j.stage===stage});
    if (j.stage===stage) drafts.set(j.partId,item);
    return item;
  },audit_only:j=>j.partId==='bad'?{ok:false,code}:partReview(j,drafts.get(j.partId),[])}});
  must(await c.call(request('plan',plan({target:'material',proposedBom:{parts:[part('bad'),part('good')]}}))));
  const s=await c.wake({},{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingReasons,[code]);
  assert.equal(s.audits[s.bindings['bad:'+stage]],'failed');
  assert.equal(s.heads[s.bindings['bad:'+stage]].passed,false);
  assert.equal(s.heads[s.bindings['good:material']].passed,true);
  assert.equal(s.bindings['bad:coloring'],undefined);
  assert.equal(calls.filter(([id,k])=>id==='bad' && k===stage).length,1);
  assert.equal(s.published,null);
});

test('stage confirmation and manual workflows do not run past a view failure',async t=>{
  for (const policy of [{autoAdvance:true,confirmEachStage:true},{}]) {
    const c=await fixture(t,{policy});
    must(await c.call(request('plan',plan({target:'clay',proposedBom:{parts:[part('p'),part('q')]}}))));
    const approve=async()=>{
      const s=await c.state(),g=s.userGate;
      if (!g) return;
      await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{option:'approve',scope:g.kind,
        gateId:g.gateId,decisionId:g.decisionId,authorizationId:uuid(),evidenceDigest:g.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'}));
    };
    for (const stage of ['part_design','part_views']) {
      await approve();
      const op=must(await c.call(advance(await c.state()))).operation.operationId;
      const [a,b]=[await c.claimJob(op),await c.claimJob(op)];
      assert.equal(a.stage,stage);
      await c.settleJob(a,stage==='part_design'?success(a):{ok:false,code:'QUALITY_FAILED'});
      await c.settleJob(b,success(b));
    }
    const s=await c.wake({},{maxTurns:0});
    assert.equal(s.state,policy.autoAdvance?'PAUSED':'DECISION');
    assert.equal(s.branches['p:part_views'].heldView,undefined);
    assert.equal(s.meter.used.attempts['q:clay'],undefined);
  }
});

test('automatic part views require remaining capacity for another render and audit, manual review stays manual',async t=>{
  for (const mode of ['limited','jobs','manual','shrink']) {
    const cap={...budget,...(mode==='limited'?{maxAttemptsPerStage:2}:mode==='jobs'?{maxJobs:4}:{})};
    const roles=[['front','right','left'],['right','left'],[]];
    let draft,round=0;
    const c=await fixture(t,{track:'cli',budget:cap,policy:{autoAdvance:mode!=='manual'},checkDispatch(){},
      beforeClaim(s,j) {
        if (j.kind!=='produce' || !draft) return;
        j.reuseViews={id:draft.head.id,digest:draft.head.digest};
        j.viewEdit={redrawViews:s.details[draft.head.id].quality.repairViews};
        j.auditRedraw=true;
      },executors:{produce:j=>j.stage==='part_design'?success(j):(draft=success(j,{missingAudit:true})),
        audit_only:j=>partReview(j,draft,mode==='manual'?['left']:roles[round++])}});
    must(await c.call(request('plan',plan({target:'part_views',budget:cap}))));
    if (mode==='manual') {
      for (let i=0;i<7;i++) await runBatch(c);
      const s=await c.state();
      assert.equal(s.state,'DECISION');
      assert.equal(s.progress['left:part_views'].best.blockedViews,undefined);
      continue;
    }
    const s=await c.wake({},{maxTurns:0});
    if (mode==='shrink') {
      assert.equal(round,3);
      assert.equal(s.audits[draft.head.id],'passed');
      assert.equal(s.meter.used.jobs,7);
    } else {
      assert.equal(round,mode==='jobs'?1:2);
      assert.equal(s.state,'PAUSED');
      const st=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
      assert.equal(st.resumeGate,null);
      assert.equal(st.budgetIssue,mode==='jobs'?'task':'stage');
      assert.equal(st.decision.kind,'BATCH_EXCEPTION');
      assert.equal(s.audits[draft.head.id],'failed');
    }
  }
});

for (const mode of ['broken-sheet','veto','repair']) test('independent parts advance before a deferred '+mode+' while mirrors respect their source',async t=>{
  const calls=[],drafts=new Map(),failed='hinge',ok='panel',mirror='mate';
  const c=await fixture(t,{continuous:true,policy:{autoAdvance:true},
    settings:{concurrency:1,hardSurfaceColoring:'blender'},checkDispatch(){},beforeClaim(){},
    executors:{produce:j=>{
      calls.push([j.partId,j.stage]);
      if (j.stage==='part_views') {
        if (j.partId===failed && mode==='broken-sheet') return {ok:false,code:'QUALITY_FAILED'};
        const result=success(j,{missingAudit:true});
        drafts.set(j.partId,result);
        return result;
      }
      return success(j);
    },audit_only:j=>{
      const pass=j.partId!==failed || mode==='repair' && calls.filter(([id,k])=>id===failed && k==='part_views').length===2;
      return partReview(j,drafts.get(j.partId),pass?[]:['front']);
    },mirror:j=>{
      calls.push([j.partId,j.stage]);
      return success(j,{mirroredFrom:j.sourceId});
    }}});
  must(await c.call(request('plan',plan({target:'final',proposedBom:{parts:[
    part(failed),{...part(mirror),mirrorOf:failed,mirrorAxis:'x'},part(ok)]}}))));
  // Stop after the first rejection to ensure holds are durable, even when
  // the failed lane finished before the next independent worker was claimed.
  let s=await c.state();
  for (let i=0;i<8 && !s.branches[failed+':part_views']?.heldView;i++) {
    await runBatch(c);
    s=await c.state();
  }
  assert.ok(s.branches[failed+':part_views'].heldView);
  assert.equal(s.state,'READY');
  const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
  assert.deepEqual(status.blockedStages,[{partId:failed,stage:'part_views',code:'QUALITY_FAILED'}]);
  const restored=createMasterController(c.options);
  const reloaded=await restored.recover();
  assert.deepEqual(reloaded.branches[failed+':part_views'].heldView,s.branches[failed+':part_views'].heldView);
  const result=await restored.wake({},{maxTurns:0});
  const independent=calls.filter(([id])=>id===ok).map(([,stage])=>stage);
  assert.deepEqual(independent,['part_design','part_views','clay','coloring','material']);
  const blockedCalls=calls.filter(([id,stage])=>id===failed && stage==='part_views');
  assert.equal(blockedCalls.length,mode==='broken-sheet'?1:mode==='repair'?2:3);
  assert.equal(result.audits[result.bindings[ok+':part_views']],'passed');
  if (mode==='repair') {
    assert.equal(result.audits[result.bindings[failed+':part_views']],'passed');
    assert.ok(calls.findIndex(([id,k])=>id===ok && k==='clay')<calls.findIndex(([id,k])=>id===failed && k==='clay'));
    assert.ok(calls.some(([id,k])=>id===mirror && k==='clay'));
  } else {
    assert.equal(result.state,'PAUSED');
    assert.ok(result.pendingDecision.affected.includes(failed));
    assert.equal(result.bindings[failed+':clay'],undefined);
    assert.equal(result.bindings[mirror+':clay'],undefined);
    assert.equal(result.bindings[mirror+':part_views'],undefined);
    assert.equal(result.bindings['root:assembly'],undefined);
    assert.equal(result.published,null);
    assert.equal((await restored.wake({},{maxTurns:0})).lastSeq,result.lastSeq);
    if (mode==='veto') {
      assert.deepEqual(result.pendingReasons,['NO_PROGRESS']);
      assert.equal(result.meter.used.attempts[failed+':part_views:audit'],3);
    } else {
      assert.deepEqual(result.pendingReasons,['QUALITY_FAILED']);
      assert.equal(result.pendingDecision.evidence.viewFailures.length,1);
    }
  }
  assert.deepEqual(result.reservations,{});
});

test('a pending part edit is cleared on BOM and input changes, including after ledger replay',async t=>{
  for (const kind of ['bom','inputs']) {
    const c=await fixture(t,{executors:{produce:j=>success(j)}});
    must(await c.call(request('plan',plan({target:'part_views'}))));
    await runBatch(c);
    await runBatch(c);
    const s=await c.state(),key='left:part_views';
    must(await c.call(request('revise',{kind:'strategy',stage:'part_views',partIds:['left'],
      baseId:s.bindings[key],viewEdit:{redrawViews:['left'],redrawBoxes:{left:[[.1,.2,.3,.5]]}},
      brief:'Adjust the hinge.',reason:'Requested edit'},s.revision)));
    const pending=await c.state();
    assert.ok(pending.stageEdits[key].viewEdit.redrawBoxes.left);
    if (kind==='bom') {
      must(await c.call(request('revise',{kind,parts:[{...part(),name:'Revised'}],
        baseId:pending.activeBomId,reason:'Update the part'},pending.revision)));
    } else {
      await c.deliverTrustedEvent(ui(),event('InputChangeObserved',pending.revision,{observedDigest:hash}));
      const drift=await c.state(),g=drift.userGate;
      await c.deliverTrustedEvent(ui(drift.epoch),event('UserDecision',drift.revision,{option:'approve',scope:'input',
        gateId:g.gateId,decisionId:null,authorizationId:uuid(),evidenceDigest:g.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'}));
      const changed=await c.state();
      must(await c.call(request('revise',{kind,inputDigest:hash,reason:'New source'},changed.revision),ctx({epoch:changed.epoch})));
    }
    const replay=await createMasterLedger(c.options).state();
    assert.deepEqual(replay.stageEdits,{});
    assert.equal(replay.bindings[key],undefined);
  }
});

test('an unusable part sheet pauses automatic work without another image until resume and a corrected brief',async t=>{
  for (const mode of ['automatic','manual','other']) {
    let calls=0,draft;
    const stage=mode==='other'?'part_design':'part_views';
    const c=await fixture(t,{continuous:true,track:'cli',policy:{autoAdvance:mode!=='manual'},executors:{
      produce:j=>{
        if (j.stage!==stage) return success(j);
        if (++calls===1) return {ok:false,code:'QUALITY_FAILED'};
        return draft=success(j,{missingAudit:true});
      },audit_only:j=>partReview(j,draft,[])
    }});
    must(await c.call(request('plan',plan({target:'part_views'}))));
    if (mode==='manual') {
      await runBatch(c);
      await runBatch(c);
    }
    const s=await c.wake({},{maxTurns:0});
    assert.equal(calls,1);
    assert.equal(s.state,mode==='automatic'?'PAUSED':'DECISION');
    assert.deepEqual(s.pendingReasons,['QUALITY_FAILED']);
    assert.equal(s.bindings['left:'+stage],undefined);
    if (mode!=='automatic') continue;
    const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
    assert.deepEqual(status.blockedStages,[{stage,partId:'left',code:'QUALITY_FAILED'}]);
    assert.ok(status.resumeGate);
    const paused=await c.wake(createMockAgentRuntime([],{track:'cli'}));
    assert.equal(paused.state,'PAUSED');
    assert.equal(calls,1);
    await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{scope:'resume',option:'resume',
      gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
    const rt=createMockAgentRuntime([async function* (turn,responses) {
      yield start;
      const fix=tool('revise',argsOf(request('revise',{kind:'strategy',stage,partIds:['left'],
        reason:'Invalid split',brief:'Leave clear gutters in the four-view sheet.'},(await c.state()).revision)));
      yield fix;
      must(responses.at(-1).result);
      yield ack(fix);
      yield end;
    }],{track:'cli'});
    const accepted=await c.wake(rt,{maxTurns:1});
    assert.equal(calls,2);
    assert.equal(accepted.audits[draft.head.id],'passed');
    assert.equal(accepted.meter.used.attempts['left:part_views:audit'],1);
  }
});

test('fresh view pixels do not hide repeated unscored review vetoes and resume requires an explicit decision',async t=>{
  let draft,round=0;
  const failures=[['top','back'],['top','back','top'],['top','left','back']];
  const c=await fixture(t,{policy:{autoAdvance:true},executors:{
    produce:async job=>(draft=success(job,{missingAudit:true})),
    audit_only:async job=>{
      const roles=failures[round++],passed=!roles.length;
      return {ok:true,head:{...draft.head,passed},views:job.roles.map(role=>({role})),
        score:null,hardVeto:!passed,auditRef:digest(job.jobId),repairs:roles.map(role=>({role,area:'orientation'}))};
    },
  }});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  for (const expected of [0,1,2]) {
    await runBatch(c);
    await runBatch(c);
    const s=await c.state(),g=s.progress['root:whole_views'];
    assert.equal(g.stale,expected);
    assert.equal(g.best.blockedViews,2);
    assert.equal(g.seen.length,round);
    assert.equal(s.audits[draft.head.id],'failed');
    if (expected<2) assert.equal(s.state,'DECISION');
    else {
      assert.equal(s.state,'PAUSED');
      assert.equal(s.pendingDecision.kind,'STALE');
      assert.equal(s.pendingDecision.evidence.wholeViewStall,true);
      assert.deepEqual(s.pendingReasons,['NO_PROGRESS']);
      assert.ok(s.pauseGateId);
    }
  }
  const done=await c.state();
  assert.equal(done.state,'PAUSED');
  assert.equal(done.audits[draft.head.id],'failed');
  assert.equal(done.progress['root:whole_views'].blocked,true);
  assert.equal(done.meter.used.attempts['root:whole_views'],3);
});

test('one pinned projection correction runs without a scheduler loop and still needs a new review',async t=>{
  for (const result of ['pass','veto','unscoped']) {
    let draft,generated=0,reviewed=0;
    const c=await fixture(t,{track:'cli',workerTrack:'cli',checkDispatch(){},beforeClaim(s,j) {
      if (generated && j.kind==='produce') j.reuseViews={id:draft.head.id,digest:draft.head.digest};
    },policy:{autoAdvance:true},executors:{produce:async job=>{
      if (++generated===2) assert.equal(job.reuseViews.id,draft.head.id);
      draft=success(job,{missingAudit:true});
      return draft;
    },audit_only:async job=>{
      assert.equal(job.sourceId,draft.head.id);
      const pass=++reviewed===2 && result==='pass';
      return {ok:true,head:{...draft.head,passed:pass},views:job.roles.map(role=>({role})),
        auditRef:digest(job.jobId),hardVeto:!pass,detail:{quality:{hardVeto:!pass,issues:['alignment'],
          ...(result!=='unscoped' && {repairViews:['top']})}}};
    }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
    const s=await c.wake({},{maxTurns:0});
    assert.equal(generated,result==='unscoped'?1:2);
    assert.equal(reviewed,generated);
    assert.equal(s.pendingDecision.kind,result==='pass'?'WHOLE_VIEWS_READY':'BATCH_EXCEPTION');
    assert.deepEqual(s.reservations,{});
  }
});

test('whole views automatically follow the next verified direction, respecting manual locks and the job cap',async t=>{
  for (const mode of ['ice','shrink','repeated','different','locked','budget']) {
    const cap={...budget,maxJobs:mode==='budget'?5:10};
    const first=['left','top','right'],second=mode==='repeated'?first:mode==='different'?['back']:['right'];
    const scopes=mode==='ice'?[['top'],['top'],['left'],[]]:[first,second,[]];
    let draft,reviewed=0;
    const generated=[];
    const c=await fixture(t,{track:'cli',workerTrack:'cli',continuous:mode==='ice',budget:cap,policy:{autoAdvance:true},
      checkDispatch(){},beforeClaim(s,j){
        if (j.kind!=='produce' || !draft) return;
        assert.equal(s.audits[draft.head.id],'failed');
        j.reuseViews={id:draft.head.id,digest:draft.head.digest};
        j.viewEdit={redrawViews:s.details[draft.head.id].quality.repairViews};
        if (mode!=='locked') j.auditRedraw=true;
      },executors:{produce:async j=>{
        assert.equal(j.stage,'whole_views');
        generated.push(j.viewEdit?.redrawViews??[]);
        return draft=success(j,{missingAudit:true});
      },audit_only:async j=>{
        assert.equal(j.sourceId,draft.head.id);
        const repairViews=scopes[reviewed++],passed=!repairViews.length;
        const repairs=mode==='ice' && repairViews.map(role=>({
          role,area:'orientation',issue:'['+role+'] [problem '+['mast-elevation','wing-angle','wing-angle'][reviewed-1]+'] Wrong alignment'
        }));
        return {ok:true,head:{...draft.head,passed},views:j.roles.map(role=>({role})),...(repairs && {repairs}),
          hardVeto:!passed,auditRef:digest(j.jobId),detail:{quality:{hardVeto:!passed,repairViews}}};
      }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:cap}))));
    const state=await c.wake({},{maxTurns:0});
    const passed=['ice','shrink','repeated','different'].includes(mode);
    assert.deepEqual(generated,mode==='ice'?[[],['top'],['top'],['left']]:passed?[[],first,second]:[[],first],mode);
    assert.equal(reviewed,generated.length);
    assert.equal(state.audits[draft.head.id],passed?'passed':'failed');
    assert.equal(state.pendingDecision.kind,passed?'WHOLE_VIEWS_READY':'BATCH_EXCEPTION');
    assert.deepEqual(state.reservations,{});
    if(mode==='budget') {
      assert.equal(state.state,'PAUSED');
      assert.equal(state.meter.used.jobs,4);
      assert.equal(state.pauseRequiredJobs,2);
    }
  }
});

test('an old five-attempt pause resumes from its pinned review without changing budgets or calling the planner',async t=>{
  const cap={...budget,maxAttemptsPerStage:5};
  let draft,rendered=0;
  const c=await fixture(t,{track:'cli',workerTrack:'cli',budget:cap,settings:{maxIterations:5},
    policy:{autoAdvance:true},stageLimit:()=>5,checkDispatch(){},
    beforeClaim(s,j){
      if (j.kind!=='produce' || !draft) return;
      assert.equal(s.audits[draft.head.id],'failed');
      j.reuseViews={id:draft.head.id,digest:draft.head.digest};
      j.viewEdit={redrawViews:s.details[draft.head.id].quality.repairViews};
      j.auditRedraw=true;
    },executors:{produce:j=>{
      if (rendered++) assert.deepEqual(j.viewEdit.redrawViews,['top']);
      return draft=success(j,{missingAudit:true});
    },audit_only:j=>{
      const passed=rendered===2;
      return {ok:true,head:{...draft.head,passed},hardVeto:!passed,auditRef:digest(j.jobId),
        views:j.roles.map(role=>({role})),detail:{quality:{hardVeto:!passed,repairViews:passed?[]:['top']}}};
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:cap}))));
  await c.ledger.transaction(({s,commit})=>{
    s.meter.used.attempts['root:whole_views']=4;
    s.meter.tokenBudgetCheck=false;
    commit('JobSettled');
  });
  const stopped=await c.wake({},{maxTurns:0});
  assert.equal(stopped.state,'PAUSED');
  assert.equal(stopped.pauseStageBudget.used,5);
  assert.equal(rendered,1);
  const next=createMasterController({...c.options,stageLimit:undefined});
  const saved=await next.recover();
  const status=must(await next.handle(ctx(ui()),request('status',{})));
  const {gateId,decisionId,evidenceDigest,legacyViewLimit}=status.resumeGate;
  assert.equal(legacyViewLimit,true);
  assert.deepEqual(saved.meter,stopped.meter);
  const resume=event('UserDecision',saved.revision,{option:'resume',scope:'resume',gateId,
    decisionId,evidenceDigest,authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00.000Z'});
  await next.deliverTrustedEvent(ui(),resume);
  const ready=await next.ledger.state();
  assert.deepEqual(ready.bindings,stopped.bindings);
  assert.deepEqual(ready.progress,stopped.progress);
  assert.deepEqual(ready.meter,stopped.meter);
  await assert.rejects(next.deliverTrustedEvent(ui(),{...resume,eventId:uuid()}));
  const done=await next.wake({},{maxTurns:0});
  assert.equal(done.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.equal(rendered,2);
  assert.equal(done.meter.used.attempts['root:whole_views'],6);
  assert.equal(done.meter.used.attempts['root:whole_views:audit'],2);
  assert.equal(done.meter.tokenBudgetCheck,false);
  assert.ok(!done.meter.continuous);
  assert.deepEqual(done.meter.limit,stopped.meter.limit);
});

test('alternating top-view panel and mast vetoes pause on the third panel report without a sixth render',async t=>{
  const problems=['panel-angle','mast-elevation','panel-angle','mast-elevation','panel-angle'];
  let reviewed=0,draft;
  const c=await fixture(t,{track:'cli',workerTrack:'cli',continuous:true,policy:{autoAdvance:true},
    checkDispatch(){},beforeClaim(s,j){
      if (j.kind!=='produce' || !draft) return;
      j.reuseViews={id:draft.head.id,digest:draft.head.digest};
      j.viewEdit={redrawViews:s.details[draft.head.id].quality.repairViews};
      j.auditRedraw=true;
    },executors:{produce:j=>draft=success(j,{missingAudit:true}),audit_only:j=>{
      const problem=problems[reviewed++];
      assert.ok(problem);
      return {ok:true,head:{...draft.head,passed:false},hardVeto:true,auditRef:digest(j.jobId),
        repairs:[{role:'top',area:'orientation',issue:'[top] [problem '+problem+'] Wrong angle.'}],
        detail:{quality:{hardVeto:true,repairViews:['top']}}};
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  const state=await c.wake({},{maxTurns:0});
  assert.equal(state.state,'PAUSED');
  assert.deepEqual(state.pendingReasons,['NO_PROGRESS']);
  assert.equal(state.pendingDecision.evidence.wholeViewStall,true);
  assert.equal(reviewed,5);
  assert.equal(state.meter.used.attempts['root:whole_views'],5);
  assert.equal(state.meter.used.attempts['root:whole_views:audit'],5);
  assert.deepEqual(Object.values(state.progress['root:whole_views'].issueCounts).sort(),[2,3]);
});

test('a finite automatic run can pass five renders and audits before a third matching rejection',async t=>{
  const problems=['panel-angle','mast-elevation','panel-angle','entry-offset','mast-elevation','panel-angle'];
  const cap={...budget,maxAttemptsPerStage:5};
  let reviewed=0,draft;
  const c=await fixture(t,{track:'cli',workerTrack:'cli',budget:cap,policy:{autoAdvance:true},
    checkDispatch(){},beforeClaim(s,j){
      if (j.kind!=='produce' || !draft) return;
      j.reuseViews={id:draft.head.id,digest:draft.head.digest};
      j.viewEdit={redrawViews:['top']};
      j.auditRedraw=true;
    },executors:{produce:j=>draft=success(j,{missingAudit:true}),audit_only:j=>{
      const problem=problems[reviewed++];
      assert.ok(problem);
      return {ok:true,head:{...draft.head,passed:false},hardVeto:true,auditRef:digest(j.jobId),
        repairs:[{role:'top',area:'orientation',issue:'[top] [problem '+problem+'] Wrong angle.'}],
        detail:{quality:{hardVeto:true,repairViews:['top']}}};
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:cap}))));
  const s=await c.wake({},{maxTurns:0});
  assert.equal(s.state,'PAUSED');
  assert.deepEqual(s.pendingReasons,['NO_PROGRESS']);
  assert.deepEqual(Object.values(s.progress['root:whole_views'].issueCounts).sort(),[1,2,3]);
  assert.equal(s.meter.used.attempts['root:whole_views'],6);
  assert.equal(s.meter.used.attempts['root:whole_views:audit'],6);
  assert.equal(s.meter.used.jobs,12);
});

test('a text-only whole-view failure pauses on CLI and API, survives reload and resumes only by explicit decision',async t=>{
  for (const track of ['cli','api']) {
    let submitted=0;
    const c=await fixture(t,{track,policy:{autoAdvance:true},executors:{produce:async()=>{
      submitted++;
      return {ok:false,code:'QUALITY_FAILED'};
    }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
    const rt=createMockAgentRuntime([[start,end]],{track});
    const s=await c.wake(rt,{maxTurns:1});
    assert.equal(s.state,'PAUSED',track);
    assert.equal(s.pendingDecision.kind,'BATCH_EXCEPTION');
    assert.deepEqual(s.pendingReasons,['QUALITY_FAILED']);
    assert.ok(s.pauseGateId);
    assert.ok(s.wakeQueue.every(w=>w.status==='consumed'));
    const reload=await createMasterController(c.options).recover();
    assert.equal(reload.state,'PAUSED');
    assert.equal(reload.pendingDecision.decisionId,s.pendingDecision.decisionId);
    await c.deliverTrustedEvent(ui(s.epoch),event('UserDecision',s.revision,{option:'resume',scope:'resume',
      gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
    const resumed=await c.wake(rt,{maxTurns:0});
    assert.equal(resumed.wakeQueue.filter(w=>w.status==='pending').length,1);
    assert.equal(submitted,1);
  }
});

test('legacy consumed whole-view failure reconciles to a resumable pause without restarting generation',async t=>{
  let generated=0;
  const c=await fixture(t,{track:'cli',executors:{produce:async()=>{
    generated++;
    return {ok:false,code:'QUALITY_FAILED'};
  }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  await runBatch(c);
  const legacy=await c.wake(createMockAgentRuntime([[start,end]],{track:'cli'}),{maxTurns:1});
  assert.equal(legacy.state,'DECISION');
  assert.ok(legacy.wakeQueue.every(w=>w.status==='consumed'));
  const controller=createMasterController({...c.options,policy:{autoAdvance:true}});
  const restored=await controller.recover();
  assert.equal(restored.state,'PAUSED');
  assert.ok(restored.pauseGateId);
  assert.equal(restored.pendingDecision.decisionId,legacy.pendingDecision.decisionId);
  assert.equal((await controller.recover()).lastSeq,restored.lastSeq);
  assert.equal(generated,1);
});

test('a revised whole-view strategy can continue after reply and stops at the requested five views',async t=>{
  let generated=0;
  const c=await fixture(t,{track:'cli',policy:{autoAdvance:true},executors:{produce:j=>{
    assert.equal(j.stage,'whole_views');
    const result=success(j,{views:j.roles.map(role=>({role}))});
    if (++generated===1) Object.assign(result.head,{passed:false,hardVeto:true});
    return result;
  }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  const before=await c.wake({},{maxTurns:0});
  const rt=createMockAgentRuntime([async function* (turn,responses) {
    yield start;
    const revise=tool('revise',{kind:'strategy',stage:'whole_views',brief:'Correct the radar tilt.',
      reason:'Opposing views disagree.',expectedRevision:before.revision,idempotencyKey:uuid()});
    yield revise;
    must(responses.at(-1).result);
    yield ack(revise);
    yield end;
  }],{track:'cli'});
  const after=await c.wake(rt,{maxTurns:1});
  assert.equal(generated,2);
  assert.equal(after.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.equal(after.activeOperationId,null);
});

test('two failed route chains stop before another whole set, and a successful fallback does not mask the last error',async t=>{
  const c=await fixture(t,{continuous:true,track:'cli',workerTrack:'cli',policy:{autoAdvance:true},
    estimateJob:()=>({images:3,modelRequests:3}),executors:{produce:async (job,{effect})=>{
      for (const [step,view,reason] of [[1,'top','failed'],[2,'left','429'],[3,'left',null]]) {
        await effect('image_cli-'+step,{images:1,modelRequests:1},async()=>({value:{generated:!reason,reason}}),
          {imageRoute:step===3?'antigravity':'codex',imageView:view});
      }
      return {ok:false,code:'PROVIDER_UNAVAILABLE'};
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  for (const state of ['DECISION','PAUSED']) {
    await runBatch(c);
    const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
    assert.equal(status.state,state);
    assert.equal(status.blockedStages[0].imageFailure,'no_image');
  }
});

test('a host-selected full-face edit retries geometry only inside its pinned scope',async t=>{
  for (const role of ['top','right']) {
    let draft,produced=0;
    const cap={...budget,maxAttemptsPerStage:5};
    const c=await fixture(t,{policy:{autoAdvance:true},budget:cap,checkDispatch(){},beforeClaim(s,j){
      if (j.kind!=='produce' || !draft) return;
      j.auditRedraw=true;
      j.reuseViews={id:draft.head.id,digest:draft.head.digest};
      j.viewEdit={redrawViews:['top']};
    },executors:{produce:async(job,{effect})=>{
      if (!produced++) return draft=success(job,{missingAudit:true});
      assert.equal(job.reuseViews.id,draft.head.id);
      assert.deepEqual(job.viewEdit.redrawViews,['top']);
      const issue='['+role+'] [problem entry-offset] drift '+produced+'%';
      await effect('view-geometry',{},async()=>({value:{sourceId:job.sourceId,role,passed:false,
        defects:[{role,area:'alignment',issue}]}}));
      return {ok:false,code:'QUALITY_FAILED'};
    },audit_only:j=>({ok:true,head:{...draft.head,passed:false},hardVeto:true,auditRef:digest(j.jobId),
      detail:{quality:{hardVeto:true,repairViews:['top']}}})}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:cap}))));
    const s=await c.wake({},{maxTurns:0});
    assert.equal(s.bindings['root:whole_views'],draft.head.id);
    assert.equal(s.audits[draft.head.id],'failed');
    assert.equal(produced,role==='top'?4:2);
    if (role==='top') {
      assert.equal(s.state,'PAUSED');
      assert.equal(s.pendingDecision.evidence.draftStall.attempts,3);
    }
  }
});

test('an automatic edit stalls only on the same geometry problem and direction, without publishing the raw draft',async t=>{
  const defects=[['right','tower-angle'],['right','wing-angle'],['left','wing-angle'],
    ['left','tower-angle'],['left','wing-angle'],['left','turret-angle'],['left','wing-angle']];
  let round=0;
  const c=await fixture(t,{continuous:true,policy:{autoAdvance:true},beforeClaim(s,j){
    j.auditRedraw=true;
    j.viewEdit={redrawViews:[defects[round][0]]};
  },executors:{produce:async(job,{effect})=>{
    const [role,problem]=defects[round++];
    const issue='['+role+'] [problem '+problem+'] offset by '+round+'%';
    await effect('view-geometry',{},async()=>({value:{sourceId:job.sourceId,role,passed:false,
      defects:[{role,area:'alignment',issue}]}}));
    return {ok:false,code:'QUALITY_FAILED'};
  }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
  for (const i of [1,1,1,1,2,1,3]) {
    await runBatch(c);
    const s=await c.state();
    assert.equal(s.state,i===3?'PAUSED':'DECISION');
    assert.equal(s.bindings['root:whole_views'],undefined);
    assert.equal(s.branches['root:whole_views'].draftRejections.attempts,i);
    if (i===3) assert.equal(s.pendingDecision.evidence.draftStall.view,'left');
  }
});

test('a partial CLI view set retries one confirmed 503 only with no paid route or uncertain outcomes',async t=>{
  const stops=['permission','image_tool','reference_limit'];
  for (const mode of ['recover','again','no_draft','paid','quota','no_image',...stops]) {
    let calls=0;
    const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,checkDispatch(){},beforeClaim(){},
      imageApiLimitMicros:mode==='paid'?500000:0,policy:{autoAdvance:true},
      estimateJob:()=>({modelRequests:3,images:3}),executors:{produce:async (job,{effect})=>{
        if (++calls===2 && mode==='recover') return success(job,{views:job.roles.map(role=>({role}))});
        await effect('image_cli-1',{images:1,modelRequests:1},async()=>({value:{generated:false,
          reason:stops.includes(mode)||mode==='quota'?mode:mode==='no_image'?'failed':'503'}}));
        if (mode!=='no_draft') await effect('draft-views',{},async()=>({value:{
          sourceId:job.sourceId,images:{front:'raw-front.png'}}}));
        return {ok:false,code:'PROVIDER_UNAVAILABLE'};
      }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
    const s=await c.wake({},{maxTurns:0});
    assert.equal(calls,['recover','again'].includes(mode)?2:1,mode);
    assert.equal(s.pendingDecision.kind,mode==='recover'?'WHOLE_VIEWS_READY':'BATCH_EXCEPTION',mode);
    const paused=mode==='again'||stops.includes(mode);
    assert.equal(s.state,paused?'PAUSED':'DECISION',mode);
    assert.deepEqual(s.reservations,{});
    assert.equal(s.meter.imageApi.usedMicros,0);
    if (mode!=='recover') {
      const status=must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'})));
      assert.equal(status.blockedStages[0]?.imageFailure,[...stops,'quota','no_image'].includes(mode)?mode:'503');
      if (paused) assert.equal(status.resumeGate?.kind,'resume',mode);
    }
  }
});

test('a refused CLI part image can resume directly, without replaying accepted design or paid and uncertain attempts',async t=>{
  for (const mode of ['503','reference_limit','paid','partial','no_image']) {
    const calls=[],sources=[];
    const stage=mode==='reference_limit'?'part_design':'part_views';
    const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,beforeClaim(){},checkDispatch(){},
      imageApiLimitMicros:mode==='paid'?500000:0,policy:{autoAdvance:true},
      estimateJob:()=>({modelRequests:3,images:4}),executors:{produce:async (job,{effect})=>{
        calls.push(job.stage);
        if (job.stage!==stage) return success(job);
        sources.push(job.sourceId);
        if (sources.length>(mode==='503'?2:1)) return success(job);
        if (mode==='partial') await effect('image_cli-1',{images:1,modelRequests:1},async()=>({value:{generated:true}}));
        await effect('image_cli-2',{images:1,modelRequests:1},async()=>({value:{generated:false,
          reason:mode==='reference_limit'?mode:mode==='no_image'?'failed':'503'}}));
        return {ok:false,code:'PROVIDER_UNAVAILABLE'};
      }}});
    must(await c.call(request('plan',plan({target:'part_views'}))));
    let s=await c.wake({},{maxTurns:0});
    assert.equal(sources.length,mode==='503'?2:1,mode);
    if (!['503','reference_limit'].includes(mode)) {
      assert.equal(s.state,'DECISION',mode);
      continue;
    }
    assert.equal(s.state,'PAUSED',mode);
    await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{option:'resume',scope:'resume',
      gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
      authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
    s=await c.wake({},{maxTurns:0});
    assert.equal(sources.length,mode==='503'?3:2,mode);
    assert.equal(new Set(sources).size,1);
    assert.deepEqual(calls,mode==='503'?['part_design','part_views','part_views','part_views']:
      ['part_design','part_design','part_views']);
    assert.ok(s.heads[s.bindings['left:part_views']].passed);
    assert.equal(s.meter.imageApi.usedMicros,0);
    assert.deepEqual(s.reservations,{});
  }
});

test('a native view audit timeout retries only the pinned checkpoint once, then waits for explicit resume',async t=>{
  for (const failures of [1,2]) {
    let draft,generated=0,reviewed=0;
    const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,beforeClaim(){},checkDispatch(){},
      policy:{autoAdvance:true},estimateJob:()=>({modelRequests:2,images:5,tokens:400,toolCalls:1}),
      executors:{produce:async job=>{
        generated++;
        draft=success(job,{missingAudit:true});
        return draft;
      },audit_only:async (job,{effect})=>{
        assert.equal(job.sourceId,draft.head.id);
        await effect('review-1',{modelRequests:1,images:2,tokens:200},async()=>{
          if (++reviewed<=failures) throw Object.assign(Error('timeout'),{code:'TIMEOUT'});
          return {value:{passed:true},usage:{modelRequests:1,images:2,tokens:11}};
        });
        return {ok:true,head:draft.head,views:job.roles.map(role=>({role}))};
      }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
    let s=await c.wake({},{maxTurns:0});
    assert.equal(reviewed,2);
    if (failures===2) {
      assert.equal(s.state,'PAUSED');
      assert.equal(s.audits[draft.head.id],'missing');
      assert.equal(s.heads[draft.head.id].passed,false);
      assert.equal(s.branches['root:whole_views'].headId,draft.head.id);
      assert.deepEqual(s.reservations,{});
      await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{option:'resume',scope:'resume',
        gateId:s.pauseGateId,decisionId:s.pendingDecision.decisionId,evidenceDigest:s.pendingDecision.evidenceDigest,
        authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
      s=await c.wake({},{maxTurns:0});
    }
    assert.equal(generated,1);
    assert.equal(reviewed,failures+1);
    assert.equal(s.audits[draft.head.id],'passed');
    assert.equal(s.pendingDecision.kind,'WHOLE_VIEWS_READY');
    assert.equal(s.meter.used.tokens,200*failures+11);
    assert.deepEqual(s.reservations,{});
  }
});

test('CLI review timeout spends its reservation and a legacy unknown review recovers without resubmitting',async t=>{
  for (const failure of ['timeout','legacy','image']) {
    let attempts=0;
    const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,checkDispatch:()=>{},
      policy:{autoAdvance:true},estimateJob:()=>({modelRequests:4,images:5,tokens:400,toolCalls:1}),
      executors:{produce:async (job,{effect})=>{
        if (++attempts===1) await effect(failure==='image'?'image_cli-1':'review-1',
          {modelRequests:1,images:2,tokens:200},async()=>{
            throw Object.assign(Error('lost'),{code:failure==='legacy'?'OUTCOME_UNKNOWN':'TIMEOUT'});
          });
        return success(job,{views:job.roles.map(role=>({role}))});
      }}});
    must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required'}))));
    const failed=await c.wake({},{maxTurns:0});
    if (failure==='timeout') {
      assert.equal(failed.state,'DECISION');
      assert.deepEqual(failed.pendingReasons,['PROVIDER_UNAVAILABLE']);
      assert.equal(failed.meter.used.tokens,200);
      assert.deepEqual(failed.reservations,{});
      continue;
    }
    assert.equal(failed.state,'RECOVERING');
    const recovered=await c.recover();
    assert.equal(attempts,1);
    assert.equal((await c.recover()).lastSeq,recovered.lastSeq);
    if (failure==='image') {
      assert.equal(recovered.state,'RECOVERING');
      assert.deepEqual(recovered.reservations,failed.reservations);
      continue;
    }
    assert.equal(recovered.state,'PAUSED');
    assert.equal(recovered.meter.used.tokens,400);
    assert.equal(recovered.meter.used.images,2);
    assert.deepEqual(recovered.reservations,{});
    assert.equal(Object.values(recovered.externalEffects)[0].status,'failed');
    await c.deliverTrustedEvent(ui(),event('UserDecision',recovered.revision,{option:'resume',scope:'resume',
      gateId:recovered.pauseGateId,decisionId:recovered.pendingDecision.decisionId,
      evidenceDigest:recovered.pendingDecision.evidenceDigest,authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
    const ready=await c.wake({},{maxTurns:0});
    assert.equal(ready.pendingDecision.kind,'WHOLE_VIEWS_READY');
    assert.equal(attempts,2);
  }
});

test('API-only image preflight requires a fee decision before dispatch and rechecks remaining funds per image',async t=>{
  const limit={...budget,maxCostMicros:500000};
  const dispatch=[],generation=[];
  const c=await fixture(t,{track:'cli',workerTrack:'cli',accountApi:true,budget:limit,
    policy:{autoAdvance:true,feeAuthorized:false},estimateJob:()=>({images:1,modelRequests:1}),
    checkDispatch:(jobs,policy)=>{
      dispatch.push(policy);
      if (policy.requireFeeApproval) throw Object.assign(Error('APPROVAL_REQUIRED'),{code:'APPROVAL_REQUIRED'});
    },
    executors:{produce:async (job,{imagePolicy,effect})=>{
      generation.push(await imagePolicy());
      await effect('image-1',{images:1,modelRequests:1},async()=>({value:{generated:true}}));
      generation.push(await imagePolicy());
      return success(job,{views:job.roles.map(role=>({role}))});
    }}});
  must(await c.call(request('plan',plan({target:'whole_views',wholeViews:'required',budget:limit}))));
  const waiting=await c.wake({},{maxTurns:0});
  assert.equal(waiting.state,'WAITING_USER');
  assert.equal(waiting.userGate.kind,'fee');
  assert.equal(waiting.userGate.forImages,true);
  assert.ok(waiting.wakeQueue.every(w=>w.status==='consumed'));
  assert.equal(waiting.meter.used.jobs,0);
  assert.deepEqual(waiting.operations,{});
  assert.deepEqual(generation,[]);
  const {gateId,decisionId,evidenceDigest}=waiting.userGate;
  await c.deliverTrustedEvent(ui(),event('UserDecision',waiting.revision,{option:'approve',scope:'fee',
    gateId,decisionId,evidenceDigest,maxCostMicros:limit.maxCostMicros,authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'}));
  const ready=await c.wake({},{maxTurns:0});
  assert.equal(ready.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.deepEqual(dispatch,[{requireFeeApproval:true},{}]);
  assert.deepEqual(generation,[{},{cliOnly:true}]);
  assert.equal(ready.meter.used.jobs,1);
  assert.equal(ready.meter.used.costMicros,limit.maxCostMicros);
  assert.equal(ready.meter.reserved.costMicros,0);
});

test('P0-13 whole views, mirror dependency, Tripo block and limited handoff',async t=>{
  const routes=[];
  const c=await fixture(t,{policy:{feeAuthorized:true},executors:{
    produce:j=>{
      routes.push(j.stage);
      if (j.stage==='whole_views') return success(j,{views:['front','left','top','back','right'].map(role=>({role}))});
      if (j.stage==='tripo_mesh') return {ok:false,code:'TRIPO_AUTH_REQUIRED',tripo:{login:'required'}};
      return success(j);
    },
    mirror:j=>{routes.push('mirror');return success(j,{mirroredFrom:j.sourceId});},
  }});
  must(await c.call(request('plan',plan({wholeViews:'required',proposedBom:{parts},target:'final'}))));
  await runBatch(c,{until:'next_milestone'});
  assert.equal((await c.state()).pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.deepEqual(routes,['whole_views']);
  await runBatch(c,{partIds:['left','right'],until:'next_milestone'});
  assert.ok(routes.indexOf('mirror')>routes.indexOf('clay'));
  await runBatch(c,{partIds:['body'],until:'next_milestone'});
  const s=await c.state();
  assert.equal(s.pendingDecision.kind,'TRIPO_BLOCKED');
  assert.equal(s.state,'WAITING_USER');
});

test('stage review waits for every audit and mirror before advancing mixed part routes',async t=>{
  const drafts=new Map(),jobs=[];
  function build(j) {
    jobs.push([j.stage,j.kind,j.partId]);
    const result=success(j,{missingAudit:true});
    drafts.set(result.head.id,result.head);
    return result;
  }
  const c=await fixture(t,{policy:{feeAuthorized:true,confirmEachStage:true},executors:{
    produce:build,
    mirror:j=>({...build(j),mirroredFrom:j.sourceId}),
    audit_only:j=>{
      jobs.push([j.stage,j.kind,j.partId]);
      return {ok:true,head:drafts.get(j.sourceId)};
    },
  }});
  must(await c.call(request('plan',plan({proposedBom:{parts},target:'final'}))));
  async function approve() {
    const s=await c.state(),g=s.userGate;
    assert.equal(s.state,'WAITING_USER');
    assert.equal(g.decisionId,s.pendingDecision.decisionId);
    failure(await c.call(advance(s,{until:'next_milestone'})),'APPROVAL_REQUIRED');
    await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{option:'approve',scope:g.kind,gateId:g.gateId,
      decisionId:g.decisionId,authorizationId:uuid(),evidenceDigest:g.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'}));
  }
  for (const [stage,ids] of [
    ['part_design',['left','body']],['part_views',['left','body']],
    ['clay',['left','right']],['coloring',['left','right']],['material',['left','right']],
    ['tripo_mesh',['body']],
  ]) {
    await approve();
    const mirror=ids.includes('right');
    for (const kind of mirror?['produce','audit_only','mirror','audit_only']:['produce','audit_only']) {
      const count=jobs.length;
      await runBatch(c,{until:'next_milestone'});
      assert.equal(jobs.length-count,mirror?1:ids.length);
      assert.ok(jobs.slice(count).every(([k,role])=>k===stage && role===kind));
      if (kind!=='audit_only' || mirror && jobs.at(-1)[2]==='left') {
        assert.equal((await c.state()).pendingDecision,null);
      }
    }
    const {evidence}=(await c.state()).pendingDecision;
    if (stage==='tripo_mesh') {
      assert.equal(evidence.kind,'DELIVERY_READY');
      assert.equal(evidence.phase,'join');
    } else {
      assert.equal(evidence.kind,'STAGE_READY');
      assert.equal(evidence.stage,stage);
      assert.deepEqual(evidence.affected,ids);
      assert.deepEqual(evidence.heads.map(h=>h.partId),ids);
      assert.ok(evidence.heads.every(h=>h.passed && h.stage===stage));
    }
  }
});

test('draining an audit preserves its stage gate and never repeats reviewed assembly or final jobs',async t=>{
  const drafts=new Map(),builds=[];
  const c=await fixture(t,{settings:{concurrency:1,hardSurfaceColoring:'blender'},
    policy:{autoAdvance:true,confirmEachStage:true},commitPublication:()=>({digest:hash}),
    executors:{
      produce:j=>{
        builds.push(j.stage);
        const result=success(j,{missingAudit:true});
        drafts.set(result.head.id,result.head);
        return result;
      },
      audit_only:async j=>{
        if (j.stage==='part_design' && j.partId==='b' || ['assembly','final'].includes(j.stage)) {
          const state=await c.state();
          must(await c.call(request('pause',{mode:'drain',reason:'stop after audit'},state.revision)));
        }
        return {ok:true,head:drafts.get(j.sourceId)};
      },
    }});
  const wake=()=>c.wake({},{maxTurns:0});
  async function decide(s,option) {
    const resume=option==='resume';
    await c.deliverTrustedEvent(ui(),event('UserDecision',s.revision,{option,scope:resume?'resume':s.userGate.kind,
      gateId:resume?s.pauseGateId:s.userGate.gateId,decisionId:s.pendingDecision.decisionId,
      authorizationId:uuid(),evidenceDigest:s.pendingDecision.evidenceDigest,expiresAt:'2030-01-01T00:00:00Z'}));
    return wake();
  }
  must(await c.call(request('plan',plan({target:'final',proposedBom:{parts:[part('a'),part('b')]}}))));
  let s=await c.state();
  for (const step of ['part_design','part_views','clay','coloring','join','final','publish']) {
    s=await decide(s,'approve');
    if (['part_design','final','publish'].includes(step)) {
      assert.equal(s.state,'PAUSED');
      assert.equal(s.activeOperationId,null);
      assert.equal(s.userGate?.kind,step==='publish'?'delivery':'stage');
      const {gateId}=s.userGate,used=s.meter.used.jobs;
      assert.equal((await wake()).state,'PAUSED');
      s=await decide(s,'resume');
      assert.equal(s.userGate.gateId,gateId);
      assert.equal(s.meter.used.jobs,used);
    }
    assert.equal(s.state,'WAITING_USER');
    const {stage,phase}=s.pendingDecision.evidence;
    assert.equal(stage || phase,step);
  }
  s=await decide(s,'approve');
  assert.equal(s.state,'COMPLETED');
  assert.equal(s.meter.used.jobs,24);
  assert.deepEqual(builds.slice(-2),['assembly','final']);
});

test('automatic work cannot enqueue another stage while draining or accept late cancelled results',async t=>{
  for (const mode of ['drain','cancel']) {
    const c=await fixture(t,{policy:{autoAdvance:true,deliveryAuthorized:true}});
    must(await c.call(request('plan',plan())));
    const {operation}=must(await c.call(advance(await c.state(),{until:'next_milestone'})));
    const job=await c.claimJob(operation.operationId);
    must(await c.call(request('pause',{mode,reason:'stop'},(await c.state()).revision)));
    if (mode==='cancel') await assert.rejects(c.settleJob(job,success(job)),{code:'STALE_EPOCH'});
    else await c.settleJob(job,success(job));
    const s=await c.wake({},{maxTurns:0});
    assert.equal(s.state,'PAUSED');
    assert.equal(s.activeOperationId,null);
    assert.equal(s.pendingDecision,null);
    assert.equal(s.operations[operation.operationId].jobs.length,1);
  }
});

test('P0-12 P0-13 delivery join/final/publish boundaries, fork and one post-delivery proposal',async t=>{
  const stages=[];
  const c=await fixture(t,{policy:{deliveryAuthorized:true},executors:{produce:j=>{stages.push(j.stage);return success(j);}},
    commitPublication:()=>({digest:hash}),validateHead:()=>true});
  must(await c.call(request('plan',plan({target:'final',proposedBom:{parts:[part('a'),part('b')]}}))));
  for (const phase of ['join','final','publish']) {
    await runBatch(c,{until:'next_milestone'});
    const d=(await c.state()).pendingDecision;
    assert.equal(d.kind,'DELIVERY_READY');
    assert.equal(d.evidence.phase,phase);
  }
  assert.deepEqual(stages.slice(-2),['assembly','final']);
  const s=await c.state(),d=s.pendingDecision;
  must(await c.call(request('verify',{scope:'delivery',checkpointId:d.evidence.candidate.id,evidenceDigest:d.evidenceDigest},s.revision)));
  const done=await c.state();
  assert.equal(done.state,'COMPLETED');
  const fork=await c.deliverTrustedEvent(ui(),event('TaskForked',done.revision,
    {partIds:['a'],sequence:['clay'],deliveryDigest:hash,budget}));
  const child=await createMasterLedger({...c.options,taskId:fork.taskId}).state();
  assert.equal(child.historyRef.parent,taskId);
  assert.deepEqual(child.idempotency,{});
  assert.equal(child.published,null);
  await c.deliverTrustedEvent(ui(),event('PostDeliveryRequested',done.revision,{deliveryDigest:hash,authorized:true}));
  const call=tool('skill',argsOf(request('skill',{op:'propose',stage:'final',title:'复盘',content:'建议',evidenceIds:[d.evidence.candidate.id]},done.revision)));
  const rt=createMockAgentRuntime([[start,call,ack(call),end]]);
  await c.runDecisionTurn(rt,ctx({wakeOnly:true}));
  assert.equal(Object.keys((await c.state()).proposals).length,1);
  assert.equal((await c.state()).revision,done.revision);
  assert.equal(await c.claimWake(),null);
});

test('P0-13 strict stream frames, duplicate calls, four roles, cancellation and worker allowlist',async ()=>{
  const turn={...ctx(),role:'scheduler',tools:buildProviderToolSchemas(),messages:[]};
  const call=tool('status',{});
  async function run(events,extra={},signal) {
    const runtime=createMockAgentRuntime([events]);
    const received=[];
    for await (const e of runtime.run({...turn,...extra},signal)) {
      if (e.type==='tool_call') await runtime.respond(turn.turnId,e.callId,{ok:true},[]);
      received.push(e);
    }
    await runtime.close();
    return received;
  }
  const valid=await run([start,call,ack(call),call,ack(call),end]);
  assert.equal(valid.filter(e=>e.type==='tool_call').length,1);
  for (const events of [[start],[end],[start,end,end],[start,{...end,epoch:5}],[start,{...end,turnId:uuid()}],
    [start,{...end,index:3}],[start,{...end,result:{...end.result,extra:1}}],[start,ack(call),end],
    [start,call,ack(call),{...call,args:{limit:2}},end]]) await assert.rejects(run(events));
  for (const role of ['audit','blind_audit']) {
    const result={role,summary:'ok',defects:[],...(role==='audit'?{recommendation:'review'}:{proof:'ok',rubric:{shape:1}})};
    await run([start,{...end,result}],{role,tools:[]});
    await assert.rejects(run([start,call,end],{role,tools:[]}));
  }
  const job={jobId:uuid(),epoch:0,stage:'clay',baseDigest:hash};
  await run([start,{...end,result:{role:'builder',jobId:job.jobId,outcome:'blocked',reason:'blocked'}}],{role:'builder',job,tools:[]});
  assert.throws(()=>validateWorkerCall(job,'worker_generate_views',{}));
  assert.throws(()=>validateWorkerCall(job,'worker_run_clay_script',{script:'中'.repeat(100000)}));
  assert.throws(()=>validateWorkerCall(job,'worker_get_context',{path:'x'}));
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(run([start,end],{},abort.signal));
});

test('runtime emits one terminal event on deadline, lease loss or external abort and rejects explicit user cancel',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  for (const reason of ['deadline','lease_lost','external','user']) {
    const external=new AbortController();
    const turn={...ctx(),tools:[],messages:[],deadlineAt:new Date(Date.now()+1000).toISOString()};
    const rt=createMockAgentRuntime([[start,end]]);
    const stream=rt.run(turn,external.signal);
    assert.equal((await stream.next()).value.type,'start');
    if (reason==='deadline') t.mock.timers.tick(1000);
    else if (reason==='external') external.abort();
    else await rt.cancel(turn.turnId,reason);
    if (reason==='user') await assert.rejects(Array.fromAsync(stream),{code:'CANCELLED'});
    else assert.deepEqual(await Array.fromAsync(stream),[
      {turnId:turn.turnId,epoch:turn.epoch,index:1,type:'end',reason:reason==='deadline'?'timeout':'cancelled'}
    ]);
    await rt.close();
  }
});

test('P2-05 64 full Chinese parts, flattened requests, scale bounds and legacy raw verification',async t=>{
  const full=Array.from({length:64},(_,i)=>({...part('p'+i),name:'名'.repeat(120),description:'件'.repeat(500),
    mountBase:'装'.repeat(240),size:1,dimensions:[1,1,1],relativeSize:1.5,
    placement:{position:[-10000,1,10000],rotation:[-3600,0,3600],scale:1000},
    ...(i && {mirrorOf:'p0',mirrorAxis:'x'})}));
  const initial=request('plan',plan({proposedBom:{parts:full,summary:'图'.repeat(2000),dimensions:[2,2,2]}}));
  const revised=request('revise',{kind:'bom',baseId:uuid(),parts:full,reason:'改'.repeat(2000),dimensions:[2,2,2]});
  for (const req of [initial,revised]) {
    const raw=argsOf(req);
    for (const [k,v] of Object.entries(raw)) if (typeof v==='object') {
      raw[k+'Json']=JSON.stringify(v);delete raw[k];
    }
    const sizes=[req,raw].map(x=>Buffer.byteLength(JSON.stringify(x),'utf8'));
    assert.ok(sizes.every(size=>size<512*1024));
    t.diagnostic(req.action+' canonical / flat bytes '+sizes.join(' / '));
    assert.ok(validateCanonicalRequest(req));
    assert.deepEqual(normalizeAdapterEnvelope({...ctx(),action:req.action},JSON.stringify(raw)),req);
  }
  assert.throws(()=>parseFrame(' '.repeat(512*1024-2)+'{}'));
  assert.equal(validateCanonicalRequest(request('plan',plan({proposedBom:{parts:[...full,part('65')]}}))),false);
  for (const scale of [0,-1,1001,null,[1,1,1],[1,2,1]]) {
    const p={...part(),placement:{position:[1,2,3],scale}};
    assert.equal(validateCanonicalRequest(request('plan',plan({proposedBom:{parts:[p]}}))),false);
  }
  const c=await fixture(t);
  const r=must(await c.call(initial));
  revised.args.baseId=r.activeBomId;
  revised.expectedRevision=1;
  assert.notEqual(must(await c.call(revised)).bomId,r.activeBomId);
  const dir=c.options.projectDir;
  const placement={position:[0,0,0],scale:[2,2,2]};
  const manifest={stage:'bom',parts:[{...part(),placement}]};
  const preallocatedId=uuid();
  const rec=await recordArtifact(dir,'fixture',manifest,{preallocatedId});
  assert.equal(rec.id,preallocatedId);
  assert.equal(rec.parts[0].placement.scale,2);
  const file=path.join(dir,rec.id,'receipt.json');
  for (const scale of [[2,2,2],[1,2,1]]) {
    const {sha256,...raw}=structuredClone(rec);
    raw.parts[0].placement.scale=scale;
    const {stage,partId,partName,parts,resources}=raw;
    raw.fingerprint=sha256Hex(JSON.stringify({stage,partId,partName,parts,resources}));
    raw.sha256=sha256Hex(JSON.stringify(raw));
    const bytes=JSON.stringify(raw);
    await fs.writeFile(file,bytes);
    if (scale[0]===2) {
      const result=await artifactCheckpoint(dir,rec.id);
      assert.equal(result.sha256,raw.sha256);
      assert.equal(result.parts[0].placement.scale,2);
    } else await assert.rejects(artifactCheckpoint(dir,rec.id),/scale/);
    assert.equal(await fs.readFile(file,'utf8'),bytes);
  }
  for (const scale of [[1,2,1],0,-1,1001,null]) {
    placement.scale=scale;
    await assert.rejects(recordArtifact(dir,'fixture',manifest),/scale/);
    assert.throws(()=>mirrorPlacement(placement),/scale/);
    await fs.writeFile(path.join(dir,'placement.json'),JSON.stringify(placement));
    await assert.rejects(readDraftPlacement(dir),/scale/);
  }
});

test('P2-05 concurrent reservations stay within the executor cap and host pool',async t=>{
  let peak=0,live=0;
  const c=await fixture(t,{settings:{concurrency:16},availableSlots:()=>12,executors:{produce:async job=>{
    peak=Math.max(peak,++live);
    await new Promise(resolve=>setTimeout(resolve,80));
    live--;
    return success(job);
  }}});
  const many=Array.from({length:12},(_,i)=>part('instance'+i));
  must(await c.call(request('plan',plan({proposedBom:{parts:many}}))));
  await runBatch(c);
  assert.ok(peak>1 && peak<=8);
  const s=await c.state();
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.meter.used.jobs,12);
  t.diagnostic('peak parallel jobs '+peak);
});

test('P0-04 attempt ceiling and exhausted decision turns remain closed across reattachment',async t=>{
  const c=await fixture(t,{executors:{produce:()=>({ok:false,code:'WORKER_FAILED'})}});
  must(await c.call(request('plan',plan({budget:{...budget,maxAttemptsPerStage:1,maxDecisionTurns:1}}))));
  await runBatch(c);
  const wake=await c.claimWake();
  await c.consumeWake(wake.wakeId,wake.turnId);
  await runBatch(c);
  const s=await createMasterLedger(c.options).state();
  assert.equal(s.meter.used.attempts['left:part_design'],1);
  assert.equal(s.meter.used.jobs,1);
  assert.deepEqual(s.pendingDecision.reasons,['BUDGET_EXHAUSTED']);
  assert.equal(await c.claimWake(),null);
  assert.equal((await c.state()).meter.used.decisionTurns,1);
});

test('P0-11 each trusted confirmation condition holds even with auto requested',async t=>{
  for (const [policy,extra] of [[{confirmBeforeProduction:true},{}],[{}, {intent:'analysis_only'}],
    [{},{bomConfirmation:'required'}],[{unresolvedAmbiguity:true},{}],[{paidSteps:true},{}]]) {
    const c=await fixture(t,{policy});
    assert.equal(must(await c.call(request('plan',plan(extra)))).requiresConfirmation,true);
    const s=await c.state();
    assert.equal(s.state,'WAITING_USER');
    assert.equal(s.pendingDecision.evidenceDigest,s.userGate.evidenceDigest);
    failure(await c.call(advance(s)),'APPROVAL_REQUIRED');
  }
});

for (const drain of [false,true]) test('input drift at claim stops automatic handoffs after siblings drain: '+drain,async t=>{
  const claims=[];
  const c=await fixture(t,{policy:{autoAdvance:true},beforeClaim:async (s,j)=>{
    claims.push(j.partId);
    if (j.partId==='b') throw Object.assign(Error('selection changed'),{code:'INPUT_CHANGED'});
  }});
  must(await c.call(request('plan',plan({proposedBom:{parts:['a','b','c'].map(id=>part(id))}}))));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  const first=await c.claimJob(op);
  assert.equal(await c.claimJob(op),null);
  assert.equal((await c.state()).state,'RUNNING');
  if (drain) must(await c.call(request('pause',{mode:'drain',reason:'user pause'},(await c.state()).revision)));
  const prior=await c.state();
  const completed=success(first);
  await c.settleJob(first,completed);
  const paused=await createMasterLedger(c.options).state();
  assert.equal(paused.state,'PAUSED');
  assert.equal(paused.pauseMode,'drain');
  assert.ok(paused.pauseGateId);
  if (drain) assert.equal(paused.pauseGateId,prior.pauseGateId);
  assert.deepEqual(paused.pendingReasons,['INPUT_CHANGED']);
  assert.equal(paused.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.deepEqual(paused.pendingDecision.evidence.failed,['b']);
  assert.deepEqual(paused.pendingDecision.evidence.unstarted,['c']);
  assert.deepEqual(paused.pendingDecision.evidence.reusable,['a']);
  assert.equal(paused.bindings['a:part_design'],completed.head.id);
  assert.equal(paused.meter.used.jobs,1);
  assert.equal(paused.meter.used.parallel,0);
  assert.ok(paused.wakeQueue.every(w=>w.status==='consumed'));
  const reopened=createMasterController(c.options);
  await reopened.recover();
  const rt=createMockAgentRuntime([[start,end]]);
  const idle=await reopened.wake(rt);
  assert.equal(rt.turns.length,0);
  assert.equal(idle.pauseGateId,paused.pauseGateId);
  assert.deepEqual(idle.pendingDecision,paused.pendingDecision);
  assert.deepEqual(claims,['a','b']);
});

test('active limit before model start retains the decision and consumes the claimed wake once',async t=>{
  let clock=0;
  const c=await fixture(t,{policy:{autoAdvance:true},monotonic:()=>clock});
  must(await c.call(request('plan',plan())));
  const op=must(await c.call(advance(await c.state()))).operation.operationId;
  const job=await c.claimJob(op);
  clock=budget.maxActiveMs;
  await c.settleJob(job,{ok:false,code:'WORKER_FAILED'});
  const prior=await c.state();
  assert.equal(prior.state,'DECISION');
  const rt=createMockAgentRuntime([[start,end]]);
  await assert.rejects(c.runDecisionTurn(rt,ctx({wakeOnly:true})),{code:'BUDGET_EXHAUSTED'});
  clock+=1000;
  const paused=await createMasterLedger(c.options).state();
  assert.equal(paused.state,'PAUSED');
  assert.ok(paused.pauseGateId);
  assert.deepEqual(paused.pendingDecision,prior.pendingDecision);
  assert.deepEqual(paused.pendingReasons,['WORKER_FAILED','BUDGET_EXHAUSTED']);
  assert.equal(paused.meter.used.activeMs,budget.maxActiveMs);
  assert.equal(paused.meter.used.modelRequests,prior.meter.used.modelRequests);
  assert.deepEqual(paused.reservations,prior.reservations);
  assert.deepEqual(paused.activity.running,[]);
  assert.equal(paused.wakeQueue.at(-1).status,'consumed');
  assert.equal(paused.wakeQueue.at(-1).reason,'BUDGET_EXHAUSTED');
  assert.equal(paused.lastSeq,prior.lastSeq+2);
  assert.equal(must(await c.call(request('status',{}),ctx({trusted:true,source:'ui'}))).budgetIssue,'task');
  await assert.rejects(c.deliverTrustedEvent(ui(),event('UserDecision',paused.revision,{option:'resume',scope:'resume',
    gateId:paused.pauseGateId,decisionId:paused.pendingDecision.decisionId,evidenceDigest:paused.pendingDecision.evidenceDigest,
    authorizationId:uuid(),expiresAt:'2030-01-01T00:00:00Z'})),{code:'BUDGET_EXHAUSTED'});
  assert.equal((await c.wake(rt)).lastSeq,paused.lastSeq);
  assert.equal(rt.turns.length,0);
});

test('input drift on the first automatic claim spends no job and cannot retry on status or wake',async t=>{
  let checks=0;
  const c=await fixture(t,{policy:{autoAdvance:true},beforeClaim:async ()=>{
    checks++;
    throw Object.assign(Error('stale inputs'),{code:'INPUT_CHANGED'});
  }});
  must(await c.call(request('plan',plan({target:'final',wholeViews:'required'}))));
  const rt=createMockAgentRuntime([[start,end]]);
  const stopped=await c.wake(rt,{maxTurns:1});
  assert.equal(stopped.state,'PAUSED');
  assert.equal(stopped.meter.used.jobs,0);
  assert.equal(stopped.meter.used.decisionTurns,0);
  assert.deepEqual(stopped.pendingReasons,['INPUT_CHANGED']);
  assert.ok(stopped.pauseGateId);
  assert.equal(must(await c.call(request('status',{}))).state,'PAUSED');
  const afterStatus=await c.state();
  assert.equal((await c.wake(rt)).lastSeq,afterStatus.lastSeq);
  assert.equal(afterStatus.pauseGateId,stopped.pauseGateId);
  assert.equal(checks,1);
  assert.equal(rt.turns.length,0);
});
