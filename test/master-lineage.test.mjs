import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID as uuid} from 'node:crypto';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {legacyMasterProposal} from '../server/server-agy-cli.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {verifyJoin,verifyAssemblyMirrorConsistency} from '../scripts/agent-route.mjs';
import {walkMeshLineage,checkHybridSource} from '../server/server-blender-agent.mjs';
import {requiredAudits,writeStageAudit,stageAuditStatus} from '../scripts/agent-quality.mjs';
import {stageRubric,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {runIsolatedBlindCritic} from '../scripts/agent-studio-workers.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
const budget={maxDecisionTurns:12,maxModelRequests:64,maxToolCalls:128,maxJobs:60,maxParallel:1,maxAttemptsPerStage:6,
  maxTokens:5000,maxImages:50,maxTripoCalls:4,maxCostMicros:0,maxActiveMs:60000};
const part=id=>({id,name:'Body',surfaceType:'hard_surface'});
const plan={intent:'production',goal:'Build',wholeViews:'skip',target:'clay',bomConfirmation:'auto',
  proposedBom:{parts:[part('body')]},budget};
const png=encodeRgbaPng(2,2,new Uint8Array(16).fill(255));
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'p0c-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
const head=j=>({id:uuid(),stage:j.stage,partId:j.partId,digest:digest(j.jobId),passed:true});
async function setup(t,options={}) {
  const ctx={projectId:'project',taskId:uuid(),epoch:0},projectDir=await temp(t);
  const c=createMasterController({...ctx,projectDir,budget,settings:{hardSurfaceColoring:'blender'},...options});
  const state=c.ledger.state;
  async function call(action,args) {
    return c.handle({...ctx,turnId:uuid(),role:'scheduler'},{v:1,projectId:ctx.projectId,taskId:ctx.taskId,
      action,args,idempotencyKey:uuid(),expectedRevision:(await state()).revision});
  }
  async function advance() {
    const s=await state(),answer=await call('advance',{planId:s.planId,maxJobs:20,until:'next_milestone',
      ...(s.pendingDecision&&{decisionId:s.pendingDecision.decisionId})});
    assert.ok(answer.ok,answer.error?.code);
    await c.runOperation(answer.data.operation.operationId);
    return state();
  }
  return {c,state,call,advance,ctx};
}
const start={type:'start'},end={type:'end',reason:'stop',result:{role:'scheduler',disposition:'reply',text:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}};
function toolTurn(action,args) {
  const callId=uuid();
  return [start,{type:'tool_call',callId,name:'master_'+action,args},{type:'tool_result',callId,ok:true},end];
}

test('P0-03 P0-10 wake consumer handles each decision once and legacy text grants no lease',async t=>{
  const calls=[];
  const {ctx,c,state}=await setup(t,{executors:{produce:j=>{calls.push(j);return {ok:true,head:head(j)};}}});
  const runtime=createMockAgentRuntime([toolTurn('plan',{...plan,expectedRevision:0,idempotencyKey:uuid()}),[start,end]]);
  const e={type:'UserMessageReceived',eventId:uuid(),text:'hello',expectedRevision:0};
  await c.deliverTrustedEvent({...ctx,trusted:true,source:'ui'},e);
  await Promise.all([c.wake(runtime),c.wake(runtime)]);
  const s=await state();
  assert.equal(s.pendingDecision.kind,'BOM_READY');
  assert.equal(runtime.turns.length,2);
  assert.equal(s.state,'DECISION');
  assert.equal(s.published,null);
  assert.equal(calls.length,0);
  assert.equal(legacyMasterProposal('<!-- MORPHOGEM_DISPATCH -->',s),null);
  assert.throws(()=>legacyMasterProposal('<!-- MORPHOGEM_DISPATCH --><!-- MORPHOGEM_WAITING_USER -->',s,{enabled:true}));
  assert.equal(legacyMasterProposal('<!-- MORPHOGEM_DISPATCH -->',s,{enabled:true}).action,'advance');
});

test('P0-16 P0-10 single local and Tripo heads use final or publish, partial closure never joins',async t=>{
  for (const variant of ['local','tripo','partial','required']) {
    const stages=[];
    const {call,advance}=await setup(t,{requireFinal:variant==='required',policy:{feeAuthorized:true},executors:{
      produce:j=>{stages.push(j.stage);return {ok:true,head:head(j)};}}});
    const args=structuredClone(plan);
    if (variant==='tripo') {
      args.proposedBom.parts[0].surfaceType='organic';
      args.target='final';
    }
    if (variant==='partial') {args.proposedBom.parts.push(part('leg'));args.partIds=['body'];}
    assert.equal((await call('plan',args)).ok,true);
    let s=await advance();
    if (['required','tripo'].includes(variant)) {
      assert.equal(s.pendingDecision.evidence.phase,'final');
      s=await advance();
    }
    const d=s.pendingDecision;
    assert.equal(d.evidence.phase,'publish');
    assert.equal(d.evidence.scope,variant==='partial'?'partial':'single');
    assert.equal(s.userGate.kind,'delivery');
    assert.ok(!stages.includes('assembly'));
    assert.equal((await call('verify',{scope:'delivery',checkpointId:d.evidence.candidate.id,evidenceDigest:d.evidenceDigest})).error.code,'APPROVAL_REQUIRED');
  }
});

test('P0-13 P0-16 audit_only rechecks existing digest, hard veto and pending stages never publish',async t=>{
  const calls=[];
  let original;
  const {call,advance}=await setup(t,{executors:{
    produce:j=>{
      calls.push(j.stage);
      const h=head(j);
      if (j.stage==='part_design') {original=h;return {ok:true,head:h,missingAudit:true};}
      return {ok:true,head:h,hardVeto:true,missingAudit:true,pendingStages:['clay']};
    },
    audit_only:j=>{assert.equal(j.sourceId,original.id);assert.match(j.auditKey,/^[a-f0-9]{64}$/);return {ok:true,head:original};},
  }});
  await call('plan',plan);
  await advance();
  const repaired=await advance();
  assert.deepEqual(calls,['part_design']);
  assert.equal(repaired.meter.used.attempts['body:part_design'],1);
  const failed=await advance();
  assert.equal(failed.pendingDecision.kind,'BATCH_EXCEPTION');
  assert.equal(failed.audits[failed.bindings['body:part_views']],'failed');
  assert.equal(failed.published,null);
});

test('P0-06 clean blind requests replace the board and session once, wrong proof blocks acceptance',async t=>{
  const dir=await temp(t),boards=[],folders=[];
  const marker='MEMORY_SKILL_BRIEF_SCORE_SENTINEL';
  const verdict=await runIsolatedBlindCritic({dir,asset:{id:uuid(),stage:'assembly',summary:marker},
    verifiedFiles:['render_iso.png'],cpDir:dir,assertCurrent(){},memory:marker,skills:[marker],convId:marker,
    async renderBoard({out,proofCode}) {
      assert.match(proofCode,/^\d{6}$/);
      boards.push(proofCode);
      await fs.writeFile(out,png);
    },
    async invoke(request) {
      assert.equal(request.role,'blind_audit');
      assert.equal(request.convId,'');
      assert.deepEqual(request.tools,[]);
      assert.deepEqual(await fs.readdir(request.folder),['critic_sheet.png']);
      folders.push(request.folder);
      for (const secret of [marker,...boards]) assert.ok(!JSON.stringify(request).includes(secret));
      return {response:JSON.stringify({proof:'000000',rubric:{fit:10,clearance:10,completeness:10},defects:[]})};
    }});
  assert.equal(verdict.blindProofFailed,true);
  assert.equal(new Set(boards).size,2);
  assert.equal(new Set(folders).size,2);
  for (const folder of folders) await assert.rejects(fs.stat(folder),{code:'ENOENT'});
});

test('a failed material review exposes only verified component scores and no free-form blind notes',async t=>{
  const dir=await temp(t),policyDigest=digest({});
  for (const severity of ['minor','major']) {
    const id=uuid(),r={id,stage:'material',score:75};
    await fs.mkdir(path.join(dir,id));
    await fs.writeFile(path.join(dir,id,'receipt.json'),JSON.stringify(r));
    const rubric={response:8,relief:7,clean:9};
    const verdict=evaluateBlindCriticResponse('material','012345',{proof:'012345',rubric,
      defects:[{severity,area:'response',issue:'untrusted review',fix:'untrusted instruction'}]});
    const review={board:png,model:'mock',track:'cli',verdict};
    const result=await writeStageAudit(dir,r,{}, {policyDigest,reviews:{blind_audit:review}});
    assert.equal(result.passed,false);
    assert.equal(result.hardVeto,severity==='major');
    assert.ok(result.auditRef);
    assert.deepEqual(result.scores,{target:90,scriptScore:75,agentScore:verdict.agentScore,rubric});
    assert.doesNotMatch(JSON.stringify(result),/untrusted/);
    assert.deepEqual(await stageAuditStatus(dir,r,{},policyDigest,null,result.auditRef),result);
    const stale=await stageAuditStatus(dir,r,{},digest('changed'));
    assert.equal(stale.scores,undefined);
    assert.equal(stale.passed,false);
  }
});

test('P0-06 P0-16 all stage snapshots pin board, policy and receipt, mirror veto cannot be sampled away',async t=>{
  const dir=await temp(t),policyDigest=digest({});
  assert.deepEqual(requiredAudits({stage:'bom'}),[]);
  for (const stage of ['whole_views','part_design','part_views','clay','coloring','material','tripo_mesh','tripo_retexture','assembly','final','lowpoly']) {
    const id=uuid(),r={id,stage,score:100};
    const roles=requiredAudits(r);
    const blind=!['whole_views','part_design','part_views','lowpoly'].includes(stage);
    assert.deepEqual(roles,[blind?'blind_audit':'audit']);
    assert.ok((await stageAuditStatus(dir,r,{},policyDigest)).missingAudit);
    await fs.mkdir(path.join(dir,id));
    await fs.writeFile(path.join(dir,id,'receipt.json'),JSON.stringify(r));
    const review={board:png,model:'mock',track:'api',passed:true};
    if (blind) review.verdict=evaluateBlindCriticResponse(stage,'012345',{proof:'012345',
      rubric:Object.fromEntries(stageRubric(stage).keys.map(k=>[k,10])),defects:[]});
    const opts={policyDigest,reviews:{[roles[0]]:review}};
    const accepted=await writeStageAudit(dir,r,{},opts);
    assert.equal(accepted.passed,true,stage);
    await assert.rejects(writeStageAudit(dir,r,{},opts),{code:'AUDIT_INVALID'});
    await assert.rejects(stageAuditStatus(dir,{...r,score:90},{},policyDigest),{code:'AUDIT_INVALID'});
    const record=JSON.parse(await fs.readFile(path.join(dir,'audit-'+id+'.json')));
    const board=path.join(dir,'review-'+record.boards[roles[0]]+'.png');
    await fs.writeFile(board,'replaced');
    await assert.rejects(stageAuditStatus(dir,r,{},policyDigest),{code:'AUDIT_INVALID'});
    await fs.writeFile(board,png);
  }
  const veto={id:uuid(),stage:'clay',mirroredFrom:uuid(),score:100,hardVeto:true,needsReview:true};
  assert.deepEqual(requiredAudits(veto),['blind_audit','audit']);
  await assert.rejects(writeStageAudit(dir,veto,{}, {policyDigest,reviews:{}}),{code:'AUDIT_INVALID'});
});

test('P0-09 on-disk edges reject parent swaps, mirror substitutions, rollbacks and DAG depth overflow in either order',async t=>{
  const dir=await temp(t),mesh=Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400,23);
  const hash=b=>createHash('sha256').update(b).digest('hex');
  async function save(stage,partId,parent,extra={}) {
    const id=uuid(),folder=path.join(dir,id);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder,'model.fbx'),mesh);
    await fs.writeFile(path.join(folder,'build.py'),'# draft');
    const r={id,stage,partId,parent,score:98,faces:6,sha256:hash(mesh),resources:{'build.py':hash('# draft')},...extra};
    await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(r));
    return r;
  }
  const left=await save('clay','left',null);
  const wrong=await save('coloring','right',left.id);
  assert.ok(!(await walkMeshLineage(dir,wrong.id)).ok);
  const cyclic=await save('clay','left',left.id);
  cyclic.parent=cyclic.id;
  await fs.writeFile(path.join(dir,cyclic.id,'receipt.json'),JSON.stringify(cyclic));
  assert.ok(!(await walkMeshLineage(dir,cyclic.id)).ok);
  const swapped=await save('clay','right',null,{mirroredFrom:wrong.id,mirrorAxis:'x'});
  assert.ok(!(await walkMeshLineage(dir,swapped.id)).ok);
  const view=await save('clay','left',null,{viewId:wrong.id});
  assert.ok(!(await walkMeshLineage(dir,view.id)).ok);
  let primary=left;
  for (let i=1;i<255;i++) primary=await save('clay','left',primary.id);
  const mirror=await save('clay','right',null,{mirroredFrom:primary.id,mirrorAxis:'x'});
  assert.equal((await walkMeshLineage(dir,mirror.id)).maxDepth,256);
  const components=[primary,mirror].map(({id,partId})=>({id,partId}));
  for (const order of [components,[...components].reverse()]) {
    const root=await save('assembly','',primary.id,{components:order});
    assert.equal((await walkMeshLineage(dir,root.id)).ok,false);
  }
  await fs.mkdir(path.join(dir,'.rolled-back'));
  await fs.writeFile(path.join(dir,'.rolled-back',left.id),'withdrawn');
  assert.equal((await walkMeshLineage(dir,left.id)).ok,false);
});

test('P0-09 hybrid exceptions reject mismatches, duplicate components and corrupt or cyclic paths',async t=>{
  const dir=await temp(t);
  const a=uuid(),b=uuid(),c=uuid(),expected=[{partId:'a',headId:a},{partId:'b',headId:b}];
  const comps=[{partId:'a',id:a},{partId:'b',id:b}];
  verifyJoin(expected,comps);
  for (const invalid of [[comps[0]],[comps[0],comps[0]]]) assert.throws(()=>verifyJoin(expected,invalid));
  const receipts={[a]:{id:a,stage:'clay',partId:'a'},[b]:{id:b,stage:'clay',partId:'b',mirroredFrom:c,mirrorAxis:'x'}};
  assert.equal((await verifyAssemblyMirrorConsistency(comps,id=>receipts[id])).ok,false);
  assert.equal(await checkHybridSource(dir,{stage:'final',id:a,tripoModelId:'x'}, {},'invalid_final_source'),undefined);
  assert.equal((await walkMeshLineage(dir,b)).ok,false);
});

test('P0-03 P0-10 trusted HTTP, preview scope, event replay and gap-free SSE pages',async t=>{
  const dir=await temp(t);
  const runtime=createMockAgentRuntime([toolTurn('plan',{...plan,expectedRevision:0,idempotencyKey:uuid()}),[start,end],[start,end]]);
  let kills=0;
  const {server,url,sessionMgr,agyMgr}=await startMorphoGemServer({port:0,
    sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')},
    masterOptions:{runtime,killTree:()=>kills++}});
  const abort=new AbortController();
  t.after(async()=>{abort.abort();await agyMgr.close();server.closeAllConnections();server.close();});
  const project=createNewProject();
  project.nodeGraph.proportionSpec={enabled:true,headRatio:7.2,shoulderWidth:2.1,waistWidth:1.2,hipWidth:1.6};
  await sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
  const request=async(op,body,headers={},status=200)=>{
    const response=await fetch(url+'/api/master/'+op,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
      headers:{'Content-Type':'application/json',Origin:url,...headers}});
    const json=await response.json();
    assert.equal(response.status,status,JSON.stringify(json.error));
    return json;
  };
  assert.equal((await request('status')).taskId,null);
  assert.equal((await request('status',null,{Origin:'https://example.org'},403)).error.code,'FORBIDDEN');
  assert.equal((await request('status',null,{'sec-fetch-site':'cross-site'},403)).error.code,'FORBIDDEN');
  const feed=await fetch(url+'/api/agy/events',{signal:abort.signal});
  const reader=feed.body.getReader();
  await reader.read();
  const msg={type:'UserMessageReceived',message:'Inspect first',eventId:uuid(),confirmBeforeProduction:true,budget};
  const {taskId}=await request('event',msg);
  assert.ok((await request('event',msg)).replayed);
  const packet=Buffer.from((await reader.read()).value).toString();
  assert.match(packet,/"event":"master-event"/);
  assert.ok(!packet.includes(dir));
  let status;
  for (let n=0;n<60;n++) {
    status=await request('status?limit=2');
    if (status.data.userGate) break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(status.runtimeSummary.visionTested,true);
  assert.equal(status.data.state,'WAITING_USER',JSON.stringify(status.runtimeSummary));
  assert.equal(status.data.events.length,2);
  assert.ok(status.data.hasMore);
  const page=await request('status?afterSeq='+status.data.nextSeq);
  assert.equal(page.data.events[0].seq,3);
  const sse=await fetch(url+'/api/master/events?taskId='+taskId+'&afterSeq=2',{signal:abort.signal});
  const frames=Buffer.from((await sse.body.getReader().read()).value).toString();
  assert.match(frames,/id: 3\n/);
  assert.doesNotMatch(frames,/secret|stack|proof|[a-z]:\\\\/i);
  const inspect=args=>request('action',{taskId,action:'inspect',args});
  const {userGate:g,decision:d}=status.data;
  assert.equal((await inspect({kind:'milestone',decisionId:d.decisionId})).data.decision.kind,'BOM_READY');
  const {preview}= (await inspect({kind:'input',inputId:status.data.inputs[0].inputId})).data;
  const previewUrl=url+'/api/master/preview/'+preview.blobId+'?taskId=';
  const image=await fetch(previewUrl+taskId);
  assert.equal(image.headers.get('content-type'),'image/png');
  await image.arrayBuffer();
  assert.equal((await fetch(previewUrl+uuid())).status,404);
  await request('action',{action:'advance',taskId,args:{}},{},403);
  const decision={type:'UserDecision',taskId,gateId:g.gateId,decisionId:g.decisionId,
    revision:status.revision,evidenceDigest:g.evidenceDigest,option:'approve'};
  assert.equal((await request('event',{...decision,evidenceDigest:digest('bad')},{},409)).error.code,'STALE_DECISION');
  const revision=await request('event',{...decision,option:'revise',patch:{
    kind:'bom',baseId:d.evidence.bomId,parts:[part('body'),part('arm')],reason:'add arm'}});
  const revised=await request('status');
  assert.equal(revised.data.state,'WAITING_USER');
  assert.equal(revised.data.decision.evidence.parts.length,2);
  assert.notEqual(revised.data.decision.evidenceDigest,decision.evidenceDigest);
  assert.equal(revised.revision,revision.revision);
  await request('event',decision,{},409);
  const next=revised.data.userGate;
  const approval={...decision,eventId:uuid(),gateId:next.gateId,decisionId:next.decisionId,
    evidenceDigest:next.evidenceDigest,revision:revision.revision};
  await request('event',approval);
  assert.ok((await request('event',approval)).replayed);
  const paused=await request('action',{taskId,action:'pause',emergency:true});
  assert.equal(paused.data.state,'PAUSED');
  assert.equal(kills,1);
  assert.equal((await fetch(previewUrl+taskId)).status,403);
  const current=await request('status');
  const resume={type:'UserDecision',option:'resume',taskId,revision:current.revision,
    gateId:current.data.resumeGate.gateId,decisionId:next.decisionId,evidenceDigest:next.evidenceDigest};
  await request('event',{...resume,gateId:uuid()},{},409);
  await request('event',resume);
  assert.equal((await request('status')).data.state,'DECISION');
  await request('event',{type:'PostDeliveryRequested',taskId},{},409);
  await request('event',{type:'TaskForked',parentTaskId:taskId,partIds:['arm']},{},409);
});


import {resolveActiveBinding,resolveEffectiveBom,resolveEffectiveViews,collectProtectedCheckpoints,partStageSequence} from '../scripts/agent-route.mjs';
import {compileJobs} from '../scripts/agent-parallel.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {readAgentTrace} from '../server/server-agent-trace.mjs';
import {bindingContext,registerWorkspace,withProjectTransaction} from '../server/server-project-tx.mjs';

async function revisedPlan(t,parts) {
  const jobs=[],bad=new Set();
  const execute=j=>{
    jobs.push(j);
    return {ok:true,head:head(j),mirroredFrom:j.mirrorOf?j.sourceId:null};
  };
  const f=await setup(t,{policy:{feeAuthorized:true,deliveryAuthorized:true},
    executors:{produce:execute,mirror:execute},
    verifyBinding:async(s,h)=>({head:h,production:!bad.has(h.id)})});
  const call=async(action,args)=>{
    const r=await f.call(action,args);
    assert.ok(r.ok,JSON.stringify(r.error));
    return r.data;
  };
  await call('plan',{...plan,target:'final',proposedBom:{parts}});
  await f.advance();
  jobs.length=0;
  const revise=async parts=>call('revise',{kind:'bom',baseId:(await f.state()).activeBomId,parts,reason:'edit'});
  return {...f,jobs,call,revise,bad};
}

test('P1-02 BOM closures match dispatched jobs, including mount neighbours and reverse mirror edges',async t=>{
  const a={...part('a'),description:'frame'},b=part('b'),c=part('c');
  const m={...part('m'),mirrorOf:'b'};
  for(const [parts,expected] of [
    [[a,b,m,part('d')],['d']],
    [[{...a,name:'display only'},b,c,m],[]],
    [[{...a,dimensions:[1,2,3]},b,c,m],['a']],
    [[{...a,mountBase:'b'},b,c,m],['a','b','m']],
    [[a,b,c,{...m,mirrorOf:'a',mirrorAxis:'z'}],['m']],
    [[{...a,placement:{position:[2,0,0]}},b,c,m],[]],
  ]) {
    const f=await revisedPlan(t,[a,b,c,m]);
    const before=await f.state(), result=await f.revise(parts);
    assert.deepEqual(result.pendingParts,expected);
    const invalidated=Object.values(before.bindings).filter(id=>[...expected,...(parts.some(p=>p.id==='c')?[]:['c'])].includes(before.heads[id].partId));
    assert.deepEqual(result.invalidated.sort(),invalidated.sort());
    const after=await f.advance();
    assert.deepEqual([...new Set(f.jobs.map(j=>j.partId))].sort(),expected);
    assert.ok(f.jobs.every(j=>j.partId!=='m'||j.kind==='mirror'));
    for(const id of result.reused) assert.deepEqual(after.heads[id],before.heads[id]);
  }
});

test('P1-03 route switches branch at the qualified views or clay, fail back on stale evidence',async t=>{
  const a=part('a'),b=part('b');
  const f=await revisedPlan(t,[a,b]);
  const old=await f.state(),clay=old.bindings['a:clay'],views=old.bindings['a:part_views'];
  for (const mode of ['tripo','blender']) {
    f.jobs.length=0;
    await f.c.changeColoring(mode);
    const s=await f.advance();
    assert.deepEqual(s.plan.routes.a,partStageSequence(a,{hardSurfaceColoring:mode}));
    assert.equal(f.jobs[0].sourceId,clay);
    assert.equal(f.jobs[0].stage,mode==='tripo'?'tripo_retexture':'coloring');
  }
  for(const surfaceType of ['organic','hard_surface']) {
    f.jobs.length=0;
    await f.call('revise',{kind:'route',partIds:['a'],surfaceType,reason:'change'});
    await f.advance();
    assert.equal(f.jobs[0].sourceId,views);
    assert.equal(f.jobs[0].stage,surfaceType==='organic'?'tripo_mesh':'clay');
    assert.ok(f.jobs.every(j=>j.partId==='a'));
  }
  f.bad.add(views);
  await f.revise([a,b]);
  const s=await f.state();
  assert.equal(compileJobs(s,{partIds:['a'],operationId:uuid()})[0].stage,'part_views');
  s.bom.parts[0].surfaceType=undefined;
  assert.throws(()=>compileJobs(s,{partIds:['a']}),{code:'ROUTE_INVALID'});
});

test('P2-06 P1-02 original signed design, audit snapshot, branch protection and workspace identity',async t=>{
  const projectDir=await temp(t),projectId='project',projectPath=path.join(projectDir,'p.mgem');
  const register=label=>withProjectTransaction({projectDir},tx=>registerWorkspace(tx,{projectId,projectPath,key:'a'.repeat(16),
    images:[{name:'a.png',data:png,label}],proportionSpec:{enabled:false}}));
  const first=await register('old'),second=await register('changed'),w=await register('old');
  assert.equal(new Set([first.dir,second.dir,w.dir]).size,3);
  const {dir}=w;
  const a={...part('a'),description:'same'};
  let old,review;
  const {readBoundCheckpoint}=await import('../server/server-blender-agent.mjs');
  const f=await setup(t,{...w,projectDir,policy:{deliveryAuthorized:true},
    verifyBinding:(state,h)=>resolveActiveBinding({state,dir},h.partId,h.stage),
    executors:{produce:async j=>{
      await fs.writeFile(path.join(dir,'design.png'),png);
      old=await recordArtifact(dir,j.jobId,{stage:'part_design',partId:'a',partName:'Body',images:{design:'design.png'}},{parent:j.sourceId});
      const state=await f.state(),h={id:old.id,partId:'a',stage:old.stage,digest:digest(old),passed:true};
      const {gate}=await readBoundCheckpoint(state,h,{dir,allowMissing:true});
      review=await writeStageAudit(dir,old,state.settings,{policyDigest:state.policyDigest,gateDigest:gate,
        reviews:{audit:{track:'api',model:'fixture',passed:true,board:png}},assertCurrent(){}});
      return {ok:true,head:h,...review};
    }}});
  await f.call('plan',{...plan,target:'part_design',proposedBom:{parts:[a]}});
  const before=await f.advance();
  assert.ok(old && review?.passed,JSON.stringify(before.pendingDecision));
  const audit=path.join(dir,'review-'+review.auditRef+'.json'),snapshot=await fs.readFile(audit);
  const r=await f.call('revise',{kind:'bom',parts:[{...a,name:'alias'}],baseId:before.activeBomId,reason:'label'});
  assert.deepEqual(r.data?.reused,[old.id],JSON.stringify(r.error));
  const state=await f.state();
  const ctx=await withProjectTransaction({projectDir},tx=>bindingContext(tx,state));
  assert.equal((await resolveEffectiveBom(ctx,old.id)).originalId,before.activeBomId);
  assert.equal((await resolveEffectiveViews(ctx,'a','part_views')).design.id,old.id);
  const trace=await readAgentTrace(dir,null,ctx);
  assert.ok(trace.steps.some(h=>h.id===old.id));
  const branch=structuredClone(state);
  branch.taskId=uuid();
  delete branch.bindings['a:part_design'];
  await assert.rejects(resolveActiveBinding({state:branch,dir},'a','part_design'));
  await assert.rejects(readAgentTrace(second.dir,null,ctx));
  const {checkWorkspaceVersion}=await import('../server/server-project-tx.mjs');
  await withProjectTransaction({projectDir},tx=>{
    assert.equal(checkWorkspaceVersion(tx,dir).inputVersion,state.inputVersion);
    assert.throws(()=>checkWorkspaceVersion(tx,second.dir,projectId,w.inputVersion),{code:'INPUT_CHANGED'});
  });
  const refs=await collectProtectedCheckpoints({dir,tasks:[state,branch],candidateIds:[old.id,before.activeBomId]});
  assert.ok(refs.reachable.has(old.id)&&refs.reachable.has(old.parent)&&refs.protectedPaths.has(audit));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,old.id,'receipt.json'))),old);
  assert.deepEqual(await fs.readFile(audit),snapshot);
  await fs.writeFile(audit,'{}');
  await assert.rejects(resolveActiveBinding({state,dir},'a','part_design'));
});

test('N04 a negative audit refreshes the binding proof for a traceable failed head',async t=>{
  const {assertBindingProof}=await import('../scripts/agent-route.mjs');
  let original;
  const {call,advance}=await setup(t,{executors:{
    produce:j=>({ok:true,head:original=head(j),missingAudit:true}),
    audit_only:()=>({ok:true,head:{...original,passed:false},auditRef:digest('low score')})
  }});
  await call('plan',plan);
  const before=await advance();
  const after=await advance();
  assert.equal(after.audits[original.id],'failed');
  assert.equal(after.auditRefs[original.id],digest('low score'));
  assert.notDeepEqual(before.bindingProofs[original.id],after.bindingProofs[original.id]);
  assertBindingProof(after,after.heads[original.id]);
});
