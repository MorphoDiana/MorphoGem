import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {createNode,registerGraphDocument} from '../public/node-graph.mjs';
import {wholeViewOrder,productionDefaults,productionBudget} from '../public/production-budget.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {digest,sha256Hex,matchesDefinition} from '../scripts/master-schema.mjs';
import {readReceipt} from '../scripts/agent-route.mjs';
import {compileJobs} from '../scripts/agent-parallel.mjs';
import {estimateWorkerJob} from '../scripts/agent-studio-workers.mjs';
import {writeStageAudit} from '../scripts/agent-quality.mjs';
import {stageRubric,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {automaticInstructions,createMasterController} from '../server/server-master-controller.mjs';
import {createMockAgentRuntime,createPreviewStore} from '../server/server-agent-runtime.mjs';
import {startMorphoGemServer} from '../server.mjs';
import {agentWorkspace,createMasterBackend,readBoundCheckpoint} from '../server/server-blender-agent.mjs';
import {coversReview,editFromReview,stageEdit,queueStageEdit,patchMaterial} from '../server/server-stage-edits.mjs';

const four=['front','left','right','back'],part={id:'body',name:'Body',surfaceType:'hard_surface'};
const viewEdit={redrawViews:['left'],redrawBoxes:{left:[[.1,.2,.6,.7]]}};
test('automatic repairs cannot lock a rejected camera or crop out a second verified defect',()=>{
  const rows=[{role:'front'},{role:'left',box:[.2,.3,.4,.5]}];
  assert.equal(coversReview(viewEdit,rows),false);
  const both={...viewEdit,redrawViews:['front','left']};
  assert.equal(coversReview(both,rows),true);
  assert.equal(coversReview(both,[...rows,{role:'left',box:[.5,.2,.9,.6]}]),false);
  assert.equal(coversReview(both,[{role:'left'}]),false);
  assert.equal(coversReview(editFromReview(rows,wholeViewOrder),rows),true);
});
const png=encodeRgbaPng(8,8,Buffer.alloc(256,255));
const defect={area:'alignment',issue:'[left] [box 0.1,0.2,0.6,0.7] Offset hinge',fix:'Center the hinge.'};
const revision={kind:'strategy',stage:'part_views',partIds:['body'],brief:'Center hinge',reason:'Hinge offset'};

async function fixtureViews(dir,job,missingGate) {
  const {stage,partId}=job,whole=stage==='whole_views';
  const roles=whole?wholeViewOrder:stage==='part_views'?four:['design'];
  const images=Object.fromEntries(roles.map(k=>[k,'image.png']));
  const r=await recordArtifact(dir,job.jobId,{stage,images,...(whole?{wholeViewProtocol:1}:{partId,partName:'Body'})},
    {parent:job.sourceId});
  if (stage!=='part_design' && missingGate!==stage) {
    const folder=path.join(dir,'view-gates',r.id);
    await fs.mkdir(folder,{recursive:true});
    const views={},rows=[];
    for (const k of Object.keys(r.images).sort()) {
      views[k]={geometry:'trusted',projection:'trusted',aligned_path:path.join(dir,r.id,r.images[k])};
      rows.push([k,'trusted','trusted',sha256Hex(png)]);
    }
    await fs.writeFile(path.join(folder,'view_gate.json'),JSON.stringify({views,whole_views:whole,
      needs_view_repair:false,closure_verified:true,closure_error_pct:0,trusted_geometry_views:roles,
      trusted_projection_views:roles,trusted_hash:sha256Hex(JSON.stringify(rows)),gate_revision:1}));
  }
  return {ok:true,head:{id:r.id}};
}

async function fixture(t,{veto,missingGate,frontStop,policy={requiredWholeRoles:wholeViewOrder}}={}) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-edits-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:4}));
  const projectPath=path.join(projectDir,'test.mgem');
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const {dir,projectId,inputVersion,inputDigest,workspaceKey,settings}=await agentWorkspace(projectPath,{initialize:true});
  const taskId=uuid(),budget=productionBudget(productionDefaults),jobs=[];
  await fs.writeFile(path.join(dir,'image.png'),png);
  const backend=createMasterBackend({projectPath,executors:{async produce(job,{effect}) {
    jobs.push(job);
    if (frontStop && jobs.length===2) {
      await effect('review-1',{},async()=>({value:{sourceId:job.sourceId,role:'front',passed:false,
        defects:[{role:'front',area:'alignment'}]}}));
      return {ok:false,code:'QUALITY_FAILED'};
    }
    if (job.stage==='clay') {
      const id=uuid(),folder=path.join(dir,id),mesh=Buffer.alloc(88);
      mesh.write('Kaydara FBX Binary  \0');
      mesh.writeUInt32LE(7400,23);
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder,'model.fbx'),mesh);
      await fs.writeFile(path.join(folder,'build.py'),'# clay');
      await fs.writeFile(path.join(folder,'render_front.png'),png);
      await fs.writeFile(path.join(folder,'render_iso.png'),png);
      const receipt={id,stage:'clay',partId:job.partId,parent:job.sourceId,viewId:job.sourceId,
        createdBy:job.jobId,score:94,faces:6,preview:true,sha256:sha256Hex(mesh),resources:{
          'build.py':sha256Hex('# clay'),'render_front.png':sha256Hex(png),'render_iso.png':sha256Hex(png)}};
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt));
      return {ok:true,head:{id}};
    }
    return fixtureViews(dir,job,missingGate);
  }}});
  backend.executors.audit_only=async job=>{
    const r=await readReceipt(dir,job.sourceId);
    if (r.stage==='clay') {
      const keys=stageRubric(r.stage).keys,rubric=Object.fromEntries(keys.map(k=>[k,8]));
      const verdict=evaluateBlindCriticResponse(r.stage,'012345',{proof:'012345',rubric,
        defects:[{severity:'major',area:keys[0],issue:'wrong shape',fix:'align shape'}]});
      await writeStageAudit(dir,r,settings,{policyDigest:job.policyDigest,gateDigest:job.gateDigest,
        reviews:{blind_audit:{model:'fixture',track:'cli',board:png,verdict}}});
      return {ok:true,head:{id:r.id}};
    }
    const passed=r.stage!==veto || jobs.filter(j=>j.stage===veto).length>1;
    await writeStageAudit(dir,r,settings,{policyDigest:job.policyDigest,gateDigest:job.gateDigest,
      reviews:{audit:{passed,model:'fixture',track:'cli',board:png,issues:passed?[]:['alignment'],defects:passed?[]:[defect]}}});
    return {ok:true,head:{id:r.id}};
  };
  const c=createMasterController({...backend,projectId,taskId,projectDir,inputVersion,inputDigest,workspaceKey,
    ...(frontStop && {track:'cli',checkDispatch(){},async beforeClaim(...args){
      await backend.beforeClaim(...args);
      if (jobs.length===1 && frontStop==='legacy') delete args[1].auditRedraw;
    }}),
    settings,policy,budget,wholeRoles:policy.requiredWholeRoles});
  const state=c.ledger.state;
  async function call(action,args,expected) {
    const {epoch,revision}=await state();
    const result=await c.handle({projectId,taskId,epoch,turnId:uuid(),role:'scheduler'},
      {v:1,projectId,taskId,action,args,expectedRevision:revision,idempotencyKey:uuid()});
    assert.equal(result.error?.code,expected,JSON.stringify(result.error));
    return result.data;
  }
  const plan={goal:'Body',target:'part_views',wholeViews:'required',bomConfirmation:'auto',intent:'production',
    proposedBom:{parts:[part]},budget};
  async function advance(n=1) {
    for(let i=0;i<n;i++) {
      const {pendingDecision,planId}=await state();
      const {operation}=await call('advance',{planId,maxJobs:1,until:'one_stage',
        ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
      await c.runOperation(operation.operationId);
    }
    return state();
  }
  return {jobs,call,plan,advance,state,dir,c,taskId,projectId,backend};
}

test('the host can show a pinned veto for repair without admitting it as a production dependency',async t=>{
  const {call,plan,advance,backend,dir}=await fixture(t);
  await call('plan',{...plan,target:'clay'});
  const s=await advance(8),h=s.heads[s.bindings['body:clay']];
  assert.ok(h?.hardVeto && !h.passed,JSON.stringify(s.pendingReasons));
  const store=createPreviewStore(),scope={taskId:s.taskId,turnId:uuid(),role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion};
  const previews=await backend.checkpointPreviews(s,h,store,scope);
  assert.equal(previews.length,2);
  assert.equal(store.resolve(scope,h.id,previews[0]).type,'image');
  await assert.rejects(backend.verifyBinding(s,h),{code:'LINEAGE_INVALID'});
  const stale=structuredClone(s);
  delete stale.bindings['body:clay'];
  await assert.rejects(backend.checkpointPreviews(stale,h,store,scope),{code:'LINEAGE_INVALID'});
  const invalidParent=structuredClone(s);
  invalidParent.audits[s.bindings['body:part_views']]='failed';
  await assert.rejects(backend.checkpointPreviews(invalidParent,h,store,scope),{code:'LINEAGE_INVALID'});
  await fs.writeFile(path.join(dir,'audit-'+h.id+'.json'),'{}');
  await assert.rejects(backend.checkpointPreviews(s,h,store,scope),{code:'AUDIT_INVALID'});
});

test('studio HTTP run continues through three reviewed image stages into clay after an acknowledged CLI advance exits',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-handoff-'));
  const stages=[],started=Promise.withResolvers(),release=Promise.withResolvers();
  const runtime=createMockAgentRuntime([async function* (turn,responses) {
    yield {type:'start'};
    const meta=JSON.parse(turn.messages.at(-1).content[0].text);
    const plan={goal:'Make a cube',target:'final',wholeViews:'required',bomConfirmation:'auto',intent:'production',
      proposedBom:{parts:[{...part,dimensions:[1,1,1]}],dimensions:[1,1,1]},budget:meta.budget.limit};
    const first=uuid(),next=uuid();
    yield {type:'tool_call',callId:first,name:'master_plan',args:{...plan,expectedRevision:meta.revision,idempotencyKey:uuid()}};
    const result=responses.at(-1).result;
    assert.equal(result.ok,true,JSON.stringify(result.error));
    yield {type:'tool_result',callId:first,ok:true};
    yield {type:'tool_call',callId:next,name:'master_advance',args:{planId:result.data.planId,
      decisionId:result.data.decision.decisionId,until:'next_milestone',maxJobs:12,
      expectedRevision:result.revision,idempotencyKey:uuid()}};
    assert.equal(responses.at(-1).result.ok,true);
    yield {type:'tool_result',callId:next,ok:true};
    throw Object.assign(Error('native process exited'),{code:'RUNTIME_INCOMPATIBLE'});
  }],{track:'cli'});
  const review={capabilities:await runtime.capabilities(),async invoke({role,blocks}) {
    stages.push(role);
    assert.ok(blocks.length>=2);
    return {response:JSON.stringify({role:'audit',summary:'Fixture',recommendation:'accept',defects:[]})};
  }};
  const app=await startMorphoGemServer({port:0,sessionOptions:{directory,stateFile:path.join(directory,'session.json')},
    masterOptions:{runtime,review,executors:({projectDir})=>({async produce(job) {
      stages.push(job.stage);
      if (job.stage==='clay') {
        started.resolve(job);
        await release.promise;
        return {ok:false,code:'WORKER_FAILED'}; // Stop this fixture at the handoff, without fabricating a mesh.
      }
      const dir=path.join(projectDir,'work','blender-agent',job.workspaceKey);
      await fs.writeFile(path.join(dir,'image.png'),png);
      return fixtureViews(dir,job);
    }})}});
  t.after(async()=>{
    release.resolve();
    await app.agyMgr.close();
    app.sessionMgr.close();
    app.server.closeAllConnections();
    app.server.close();
    await fs.rm(directory,{recursive:true,force:true,maxRetries:4});
  });
  const project=createNewProject(),files=new Map(),main=createNode('source_image'),settings=createNode('agent_settings');
  settings.params.parts=1;
  project.nodeGraph.nodes=[main,settings];
  project.nodeGraph.edges=[];
  main.data.image=await registerGraphDocument(project,files,'main.png',png,'test');
  const request=async (endpoint,body)=>{
    const file=body instanceof Uint8Array;
    const res=await fetch(app.url+'/api/'+endpoint,{headers:{origin:app.url,
      'content-type':file?'application/octet-stream':'application/json'},
      ...(body && {method:'POST',body:file?body:JSON.stringify(body)})});
    const data=await res.json();
    assert.equal(res.status,200,JSON.stringify(data.error));
    return data;
  };
  const {active}=await request('session/open',(await packProject(project,files)).bytes);
  const run=request('agy/master/run',{userMessage:'Build',blenderAgent:true,goalMode:true,maxGoalRounds:1,
    autoProduction:{projectId:active.id,usd:0,tripo:0,jobs:20,minutes:30,imageApiAuthorized:false,imageUsd:0}});
  const clay=await Promise.race([started.promise,run.then(r=>assert.fail(JSON.stringify({stages,status:r.goalStatus})))]);
  assert.ok(clay.clayInputs.viewHash && clay.clayInputs.gate);
  const status=await request('master/status');
  assert.equal(status.data.state,'RUNNING');
  assert.deepEqual(status.data.productionProgress.stages,[{stage:'clay',kind:'produce',partId:'body'}]);
  assert.deepEqual(stages,['whole_views','audit','part_design','audit','part_views','audit','clay']);
  release.resolve();
  const reply=await run;
  assert.equal(reply.ok,true);
  assert.equal(runtime.turns.length,1);
  const stopped=await request('master/status');
  assert.equal(stopped.data.state,'DECISION');
  assert.deepEqual(stopped.data.pendingReasons,['WORKER_FAILED']);
  assert.equal(stopped.data.budget.used.jobs,7);
  assert.equal(stopped.data.budget.used.parallel,0);
});

test('a fresh delegated 3D plan requires whole views and a pinned gate for every part view',async t=>{
  const {call,plan,advance}=await fixture(t,{missingGate:'part_views'});
  await call('plan',{...plan,target:'clay',wholeViews:'skip'},'ROUTE_INVALID');
  await call('plan',plan);
  const s=await advance(5);
  assert.ok(s.pendingReasons.includes('QUALITY_FAILED'));
  assert.ok(s.bindings['body:part_design']);
  assert.equal(s.bindings['body:part_views'],undefined);
});

test('a missing underside cannot start the independent audit for a six-view task',async t=>{
  const {call,plan,advance}=await fixture(t,{policy:{requiredWholeRoles:[...wholeViewOrder,'bottom']}});
  await call('plan',plan);
  const s=await advance();
  assert.ok(s.pendingReasons.includes('QUALITY_FAILED'));
  assert.equal(s.bindings['root:whole_views'],undefined);
});

test('a legacy four-view checkpoint without a gate remains readable only for its original policy',async t=>{
  const {call,plan,advance,dir}=await fixture(t,{missingGate:'part_views',policy:{}});
  await call('plan',plan);
  const s=await advance(6),h=s.heads[s.bindings['body:part_views']];
  assert.ok((await readBoundCheckpoint(s,h,{dir})).q.passed);
  await assert.rejects(readBoundCheckpoint({...s,policy:{requiredWholeRoles:wholeViewOrder}},h,{dir}),{code:'QUALITY_FAILED'});
});

for (const stage of ['whole_views','part_views']) test('a pinned '+stage+' veto repairs the selected region and still needs a new audit',async t=>{
  const {call,plan,advance,jobs,backend}=await fixture(t,{veto:stage});
  await call('plan',plan);
  const s=await advance(stage==='part_views'?6:2);
  const key=stage==='part_views'?'body:part_views':'root:whole_views',id=s.bindings[key];
  assert.equal(s.audits[id],'failed');
  const store=createPreviewStore(),scope={taskId:s.taskId,turnId:uuid(),role:'scheduler',epoch:s.epoch,inputVersion:s.inputVersion};
  const previews=await backend.checkpointPreviews(s,s.heads[id],store,scope);
  assert.equal(previews.length,stage==='part_views'?4:wholeViewOrder.length);
  await assert.rejects(backend.verifyBinding(s,s.heads[id]),{code:'LINEAGE_INVALID'});
  await call('revise',{...revision,stage,...(stage==='whole_views'?{partIds:['body']}:{})});
  const next=await advance(),draft=next.bindings[key];
  await assert.rejects(backend.checkpointPreviews(next,s.heads[id],store,scope),{code:'LINEAGE_INVALID'});
  assert.equal(jobs.at(-1).reuseViews?.id,id);
  assert.deepEqual(jobs.at(-1).viewEdit,viewEdit);
  assert.equal(next.audits[draft],'missing');
  const done=await advance();
  assert.equal(done.audits[draft],'passed');
  assert.equal(done.audits[id],'failed');
  assert.equal(done.activeBomId,s.activeBomId);
});

for (const frontStop of ['legacy','current','manual'])
test('resuming an unchanged rejected front respects the pinned repair scope: '+frontStop,async t=>{
  const {plan,call,advance,jobs,c,projectId,taskId}=await fixture(t,{veto:'whole_views',frontStop,
    policy:{requiredWholeRoles:wholeViewOrder,autoAdvance:true}});
  await call('plan',plan);
  const s=await advance(2),id=s.bindings['root:whole_views'];
  if (frontStop==='manual') await call('revise',{kind:'strategy',stage:'whole_views',baseId:id,viewEdit,
    brief:'Center the hinge',reason:'Offset hinge'});
  const failed=await advance();
  assert.equal(failed.pendingReasons[0],'QUALITY_FAILED');
  assert.deepEqual(jobs[1].viewEdit,viewEdit);
  await call('advance',{planId:s.planId,decisionId:failed.pendingDecision.decisionId,maxJobs:1,until:'one_stage'},
    frontStop==='manual'?'INVALID_STATE':'CONSTRAINT_CONFLICT');
  await call('pause',{mode:'drain',reason:'Inspect locked front'});
  const {data}=await c.handle({projectId,taskId,epoch:failed.epoch,turnId:uuid(),role:'scheduler',trusted:true,source:'ui'},
    {v:1,projectId,taskId,action:'status',args:{}});
  const {gateId,decisionId,evidenceDigest}=data.resumeGate;
  await c.deliverTrustedEvent({projectId,taskId,epoch:failed.epoch,trusted:true,source:'ui'},{type:'UserDecision',eventId:uuid(),
    expectedRevision:(await c.ledger.state()).revision,option:'resume',scope:'resume',gateId,decisionId,evidenceDigest,
    authorizationId:uuid(),expiresAt:'2099-01-01T00:00:00Z'});
  const after=await c.wake({},{maxTurns:0});
  assert.equal(after.meter.used.attempts['root:whole_views'],frontStop==='legacy'?3:2);
  assert.equal(after.audits[id],'failed');
  if (frontStop==='legacy') {
    const wakes=after.wakeQueue.filter(w=>w.decisionId===decisionId);
    assert.equal(wakes.length,2);
    assert.ok(wakes.every(w=>w.status==='consumed'));
    assert.equal(jobs[2].reuseViews.id,id);
    assert.equal(jobs[2].auditRedraw,true);
    assert.deepEqual(jobs[2].viewEdit,viewEdit);
    assert.equal(after.audits[after.bindings['root:whole_views']],'passed');
  } else assert.equal(jobs.length,2);
});

test('explicit rectangles apply only to the chosen receipt, preserve upstream approval and survive reload',async t=>{
  const {plan,call,advance,jobs,state}=await fixture(t);
  await call('plan',plan);
  const before=await advance(6),key='body:part_views',baseId=before.bindings[key];
  const args={...revision,baseId,viewEdit};
  await call('revise',{...args,baseId:uuid()},'STALE_DECISION');
  await call('revise',{...args,viewEdit:{redrawViews:['top']}},'INVALID_REQUEST');
  await call('revise',{...args,viewEdit:{redrawViews:['left'],redrawBoxes:{left:[[1,0,0,1]]}}},'INVALID_REQUEST');
  assert.equal((await state()).bindings[key],baseId);
  assert.deepEqual((await call('revise',args)).invalidated,[baseId]);
  const edited=await state();
  assert.deepEqual(edited.stageEdits[key].viewEdit,viewEdit);
  assert.equal(edited.bindings['body:part_design'],before.bindings['body:part_design']);
  assert.deepEqual(edited.meter.limit,before.meter.limit);
  assert.deepEqual(edited.meter.used,{...before.meter.used,toolCalls:before.meter.used.toolCalls+4});
  const next=await advance(2);
  assert.deepEqual(jobs.at(-1).viewEdit,viewEdit);
  assert.deepEqual(jobs.at(-1).reuseViews,{id:baseId,digest:before.heads[baseId].digest});
  assert.equal(next.stageEdits[key],undefined);
  assert.equal(next.audits[baseId],'passed');
  assert.equal(next.audits[next.bindings[key]],'passed');
  assert.notEqual(next.bindings[key],baseId);
});

test('selecting a pending correction’s approved source restores its proof and drops the unused edit',async t=>{
  const {plan,call,advance,state}=await fixture(t);
  await call('plan',plan);
  const before=await advance(6),key='body:part_views',baseId=before.bindings[key];
  await call('revise',{...revision,baseId,viewEdit});
  const pending=await state();
  assert.equal(pending.stageEdits[key].baseId,baseId);
  await call('select',{scope:'part',partId:'body',checkpointId:baseId,reason:'Keep the approved version'});
  const restored=await state();
  assert.equal(restored.bindings[key],baseId);
  assert.equal(restored.selected.body,baseId);
  assert.equal(restored.stageEdits?.[key],undefined);
  assert.equal(restored.strategies[key]??'',before.strategies[key]??'');
  assert.deepEqual(restored.bindingProofs[baseId],before.bindingProofs[baseId]);
  assert.equal(restored.meter.used.jobs,pending.meter.used.jobs);
});

test('selecting an earlier approved stage clears downstream progress but preserves the rejected history',async t=>{
  const {plan,call,advance,state}=await fixture(t);
  await call('plan',{...plan,target:'clay'});
  const before=await advance(8),baseId=before.bindings['body:part_design'],rejected=before.bindings['body:clay'];
  assert.equal(before.audits[rejected],'failed');
  const result=await call('select',{scope:'part',partId:'body',checkpointId:baseId,reason:'Return to the approved design'});
  const selected=await state();
  assert.deepEqual(selected.bindings,{'root:whole_views':before.bindings['root:whole_views'],'body:part_design':baseId});
  assert.equal(selected.branches['body:clay'],undefined);
  assert.equal(selected.progress['body:clay'],undefined);
  assert.equal(selected.selected.body,baseId);
  assert.equal(selected.audits[rejected],'failed');
  assert.ok(result.invalidated.includes(rejected));
});

test('selecting the BOM clears the whole-view dependency before rebuilding part branches',async t=>{
  const {plan,call,advance,state,jobs}=await fixture(t);
  await call('plan',plan);
  const before=await advance(6),whole=before.bindings['root:whole_views'];
  assert.equal(before.selected.root,whole);
  const {invalidated}=await call('select',{scope:'root',checkpointId:before.activeBomId,reason:'Rebuild the full view set'});
  const selected=await state();
  assert.deepEqual(selected.bindings,{});
  assert.deepEqual(selected.selected,{root:before.activeBomId});
  assert.equal(selected.progress['root:whole_views'],undefined);
  assert.equal(selected.audits[whole],'passed');
  assert.ok(invalidated.includes(whole));
  assert.equal(selected.meter.used.jobs,before.meter.used.jobs);
  await advance();
  assert.equal(jobs.at(-1).stage,'whole_views');
});

test('select restores an approved historical view only after verifying its own receipt and dependencies',async t=>{
  const {plan,call,advance,state,dir}=await fixture(t);
  await call('plan',plan);
  const original=await advance(6),key='body:part_views',baseId=original.bindings[key];
  await call('revise',{...revision,baseId,viewEdit});
  const edited=await advance(2),replacement=edited.bindings[key];
  assert.notEqual(replacement,baseId);
  const select={scope:'part',partId:'body',checkpointId:baseId,reason:'Restore the approved version'};
  const receipt=path.join(dir,baseId,'receipt.json');
  const saved=await fs.readFile(receipt);
  await fs.writeFile(receipt,'{}');
  await call('select',select,'ARTIFACT_CORRUPT');
  assert.equal((await state()).bindings[key],replacement);
  await fs.writeFile(receipt,saved);
  assert.deepEqual((await call('select',select)).invalidated,[replacement]);
  assert.equal((await state()).bindings[key],baseId);
  await call('select',{...select,checkpointId:replacement});
  const reverted=await state();
  assert.equal(reverted.bindings[key],replacement);
  assert.equal(reverted.strategies[key],revision.brief);
});

test('a correction can update its bounds before the first replacement is recorded',async t=>{
  const {plan,call,advance,jobs}=await fixture(t);
  await call('plan',plan);
  const before=await advance(6),key='body:part_views',baseId=before.bindings[key];
  const args={...revision,baseId,viewEdit};
  await call('revise',args);
  const updated={redrawViews:['right'],redrawBoxes:{right:[[.2,.3,.7,.8]]}};
  await call('revise',{...args,brief:'Only the right hinge.',viewEdit:updated});
  const next=await advance();
  assert.deepEqual(jobs.at(-1).viewEdit,updated);
  assert.equal(jobs.at(-1).reuseViews.id,baseId);
  assert.equal(next.audits[next.bindings[key]],'missing');
});

test('material settings are bounded, pinned to the rejected head and retain the approved painted inputs',()=>{
  const stages=['part_design','part_views','clay','coloring','material'];
  const s={plan:{partIds:['body','mirror'],routes:{body:stages,mirror:stages.slice(2)}},
    bom:{parts:[part,{...part,id:'mirror',mirrorOf:'body'}]},
    bindings:{},heads:{},audits:{},selected:{},branches:{},progress:{}};
  for (const [partId,route] of Object.entries(s.plan.routes)) for (const stage of route) {
    const id=uuid(),passed=stage!=='material';
    s.bindings[partId+':'+stage]=id;
    s.heads[id]={id,partId,stage,passed,digest:digest(id)};
    s.audits[id]=passed?'passed':'failed';
  }
  const materialSettings={roughness:.85,specular:.2,metallic:0};
  const args={...revision,stage:'material',baseId:s.bindings['body:material'],materialSettings};
  const id=args.baseId;
  const scores={target:90,scriptScore:80,agentScore:70,rubric:{response:7,relief:7,clean:7}};
  const prompt=automaticInstructions({...s,wakeQueue:[],operations:{},auditRefs:{[id]:digest('pinned')},
    details:{[id]:{receipt:{materialSettings},quality:{scores}}},
    pendingDecision:{kind:'BATCH_EXCEPTION',allowed:['revise'],reasons:['QUALITY_FAILED'],evidence:{heads:[{id}]}}});
  assert.deepEqual(prompt.reviewIssues,[{id,stage:'material',partId:'body',scores}]);
  assert.deepEqual(prompt.material,[{partId:'body',baseId:id,previous:materialSettings}]);
  assert.deepEqual(patchMaterial(materialSettings,{roughness:.95}),{...materialSettings,roughness:.95});
  assert.throws(()=>patchMaterial(materialSettings,{metallic:0}),{code:'NO_PROGRESS'});
  assert.throws(()=>patchMaterial({untrusted:1},materialSettings),{code:'ARTIFACT_CORRUPT'});
  assert.ok(matchesDefinition('revise',args));
  for (const bad of [{},{specular:-.1},{roughness:1.2},{metallic:true},{script:'run'}]) {
    assert.equal(matchesDefinition('revise',{...args,materialSettings:bad}),false);
    assert.throws(()=>stageEdit(s,{...args,materialSettings:bad}),{code:'INVALID_REQUEST'});
  }
  assert.throws(()=>stageEdit(s,{...args,viewEdit}),{code:'INVALID_REQUEST'});
  assert.throws(()=>stageEdit(s,{...args,baseId:uuid()}),{code:'STALE_DECISION'});
  assert.throws(()=>stageEdit(s,{...args,stage:'clay'}),{code:'INVALID_REQUEST'});
  assert.throws(()=>stageEdit(s,{...args,partIds:['mirror']}),{code:'SCOPE_DENIED'});
  const dropped=queueStageEdit(s,stageEdit(s,args));
  assert.equal(dropped.length,2);
  assert.deepEqual(s.stageEdits['body:material'].materialSettings,materialSettings);
  assert.equal(s.selected.body,s.bindings['body:coloring']);
  assert.ok(s.bindings['body:clay'] && s.bindings['mirror:coloring']);
});

test('operation changes invalidate only the edited mesh, its mirror and final assembly',()=>{
  const ids=['body','other','mirror'],stages=['part_design','part_views','clay','coloring'];
  const routes={body:stages,other:stages,mirror:stages.slice(2)};
  const s={inputVersion:uuid(),planId:uuid(),activeBomId:uuid(),plan:{routes,partIds:ids,wholeViews:'required'},
    bom:{parts:[part,{...part,id:'other'},{...part,id:'mirror',mirrorOf:'body'}]},
    heads:{},bindings:{},selected:{},audits:{},branches:{},progress:{}};
  for (const [p,keys] of Object.entries({...routes,root:['whole_views','assembly','final']})) for(const stage of keys) {
    const id=uuid();
    s.heads[id]={id,partId:p==='root'?null:p,stage,passed:true,digest:digest(id)};
    s.bindings[p+':'+stage]=id;
    s.audits[id]='passed';
  }
  const baseId=s.bindings['body:clay'],geometryEdits=[{operationId:'hinge',meshName:'Hinge',op:'rotate',params:{x:15}}];
  const a={...revision,stage:'clay',baseId,geometryEdits};
  assert.throws(()=>stageEdit(s,{...a,viewEdit}),{code:'INVALID_REQUEST'});
  assert.throws(()=>stageEdit(s,{...a,partIds:['mirror']}),{code:'SCOPE_DENIED'});
  assert.throws(()=>stageEdit(s,{...a,geometryEdits:[{...geometryEdits[0],params:{script:'oops'}}]}),{code:'INVALID_REQUEST'});
  const dropped=queueStageEdit(s,stageEdit(s,a));
  assert.equal(dropped.length,6);
  assert.deepEqual(s.stageEdits['body:clay'].geometryEdits,geometryEdits);
  assert.equal(s.selected.body,s.bindings['body:part_views']);
  assert.ok(s.bindings['other:coloring'] && s.bindings['root:whole_views']);
  assert.equal(s.bindings['mirror:clay'],undefined);
  const jobs=compileJobs(s,{partIds:ids,operationId:uuid()},{estimateJob:j=>estimateWorkerJob(j,{},'api')});
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].geometryEdit.baseId,baseId);
  assert.deepEqual(jobs[0].upperBound,{});
});

test('a camera defect overrides local box suggestions on that view only',()=>{
  const rows=[{role:'front',box:[.1,.2,.6,.7]},{role:'front',issue:'[camera] tilt'},
    {role:'left',box:[.1,.2,.6,.7],fix:'Keep the camera angle fixed.'}];
  assert.deepEqual(editFromReview(rows,wholeViewOrder),{...viewEdit,redrawViews:['front','left']});
});
