import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {registerGraphDocument} from '../public/node-graph.mjs';
import {buildDeliveryArchive,createBlenderRun} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {fileState} from '../server/server-project-tx.mjs';
import {agentCommand,readSelection} from '../scripts/blender-agent.mjs';
import {refinementSpec,refinementProgress} from '../scripts/agent-refinement.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cube = 'bpy.ops.mesh.primitive_cube_add(size=1)';
const stages = ['clay','coloring','material'];

// Legacy fixtures supply a finished model, without P0c worker or audit jobs.
// Stub those jobs only. Exercise the actual gate, verification, archive builder
// and transaction, including the selection projection for a historical branch.
export async function observeDelivery(run,projectPath) {
  const selection=path.join(run.env.MORPHOGEM_AGENT_DIR,'selected.json');
  const before=fileState(projectPath),selected=fileState(selection);
  const unchanged=()=>{
    assert.deepEqual(fileState(projectPath),before,'archive changed before delivery verification');
    assert.deepEqual(fileState(selection),selected,'main selection changed before delivery verification');
  };
  const result=await run.finishTurn();
  unchanged();
  async function publish() {
    assert.equal(result.deliverable,true,result.feedback);
    assert.equal(result.needsReview,false);
    assert.deepEqual(result.pendingStages,[]);
    const {asset}=result,target=asset.stage;
    const {project}=await unpackProject(before.bytes);
    const projectId=project.id,taskId=randomUUID(),ctx={projectId,taskId,epoch:0};
    const budget={maxDecisionTurns:12,maxModelRequests:60,maxToolCalls:60,maxJobs:60,maxParallel:2,
      maxAttemptsPerStage:5,maxTokens:10000,maxImages:20,maxTripoCalls:0,maxCostMicros:0,maxActiveMs:60000};
    const controller=createMasterController({...ctx,projectDir:path.dirname(projectPath),budget,
      workspaceKey:run.workspaceKey,inputVersion:run.inputVersion,projectDigest:before.hash,
      settings:{hardSurfaceColoring:'blender'},requireUserDelivery:true,
      executors:{produce:job=>({ok:true,head:{stage:job.stage,partId:job.partId,passed:true,
        id:job.stage===target?asset.id:randomUUID(),digest:job.stage===target?asset.sha256:hash(job.jobId)}})},
      deliveryEvidence(_s,e) { if (e.phase==='publish') e.selectionDigest=selected.hash; },
      buildPublication(s,decision,{operationId}) {
        const e=decision.evidence;
        assert.equal(s.deliveryApproval,decision.evidenceDigest);
        assert.equal(e.candidate.id,asset.id);
        assert.equal(e.candidate.digest,asset.sha256);
        return buildDeliveryArchive(projectPath,{workspaceKey:s.workspaceKey,asset,components:asset.components??[],
          taskId,operationId,projectDigest:e.projectDigest,selectionDigest:e.selectionDigest});
      },
    });
    const state=controller.ledger.state;
    async function call(action,args) {
      const reply=await controller.handle({...ctx,role:'scheduler',turnId:randomUUID()},
        {v:1,projectId,taskId,action,args,idempotencyKey:randomUUID(),expectedRevision:(await state()).revision});
      assert.ok(reply.ok,JSON.stringify(reply.error));
      return reply.data;
    }
    await call('plan',{goal:'Publish verified legacy model',intent:'production',target,
      wholeViews:'skip',bomConfirmation:'auto',budget,
      proposedBom:{parts:[{id:'model',name:'Model',surfaceType:'hard_surface'}]}});
    for (const phase of target==='final'?['final','publish']:['publish']) {
      const {planId,pendingDecision}=await state();
      const {operation}=await call('advance',{planId,decisionId:pendingDecision.decisionId,until:'next_milestone',maxJobs:10});
      await controller.runOperation(operation.operationId);
      assert.equal((await state()).pendingDecision?.evidence.phase,phase);
      unchanged();
    }
    const {revision,userGate:g}=await state();
    assert.equal(g.kind,'delivery');
    await controller.deliverTrustedEvent({...ctx,trusted:true,source:'ui'},{type:'UserDecision',eventId:randomUUID(),
      expectedRevision:revision,authorizationId:randomUUID(),expiresAt:new Date(Date.now()+60000).toISOString(),
      scope:g.kind,gateId:g.gateId,decisionId:g.decisionId,evidenceDigest:g.evidenceDigest,option:'approve'});
    unchanged();
    const verified=await call('verify',{scope:'delivery',checkpointId:asset.id,evidenceDigest:g.evidenceDigest});
    assert.equal(verified.published,true);
    assert.equal(fileState(projectPath).hash,(await state()).published.digest);
    assert.equal((await readSelection(run.env.MORPHOGEM_AGENT_DIR)).id,asset.id);
  }
  return {result,publish};
}

// Mock only the Blender output. The CLI still validates receipts, scripts and FBX hashes.
async function snapshot(dir,createdBy,parent,stage,{id=randomUUID(),script=cube,score=95}={}) {
  const folder = path.join(dir,id);
  await fs.mkdir(folder);
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400,23);
  mesh.write(id,32);
  const record = {id,parent,createdBy,stage,faces:6,sha256:hash(mesh),fingerprint:hash(id),
    resources:{'build.py':hash(script)},score,missing:null,warnings:[],createdAt:new Date().toISOString()};
  await fs.writeFile(path.join(folder,'model.fbx'),mesh);
  await fs.writeFile(path.join(folder,'build.py'),script);
  await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(record));
  return id;
}

async function fixture(t,{seed=true}={}) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(),'agent refinement '));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const projectPath = path.join(projectDir,'synthetic.mgem');
  const project = createNewProject({preset:'blender_mcp_auto_pipeline'}), files = new Map();
  const source = project.nodeGraph.nodes.find(n=>n.type === 'source_image');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  source.data.image = await registerGraphDocument(project,files,'source.png',png,source.id);
  await fs.writeFile(projectPath,(await packProject(project,files)).bytes);
  const bytes = ()=>fs.readFile(projectPath);
  const candidates = async ()=> (await unpackProject(await bytes())).project.nodeGraph.nodes
    .find(n=>n.data?.agentAsset)?.data.candidates || [];
  const start = (refinement,file=projectPath)=>createBlenderRun({projectPath:file,projectDir,appRoot:process.cwd(),
    userMessage:'fix the antenna',locale:'en',assertCurrent(){},refinement});
  const ordinary = await start(), dir = ordinary.env.MORPHOGEM_AGENT_DIR;
  if (!seed) return {dir,ordinary,bytes,candidates,projectPath};
  const base = await snapshot(dir,ordinary.run,null,'clay');
  const coloring = await snapshot(dir,ordinary.run,base,'coloring');
  const latest = await snapshot(dir,ordinary.run,coloring,'material',{script:'# not the requested version'});
  await agentCommand(dir,ordinary.run,'select',latest);
  await fs.writeFile(path.join(dir,'build.py'),'# main draft');
  const spec = {key:ordinary.key,checkpointId:base,part:'Antenna',fromStage:'clay',throughStage:'material'};
  return {dir,base,latest,ordinary,spec,start,bytes,candidates,projectPath};
}

// agent-quality imports just the shared delivery fixture.
if (!new URL(import.meta.url).searchParams.has('fixture')) registerRefinementTests();

function registerRefinementTests() {
test('ordinary selection publishes only after delivery verification, without a refinement folder',async t=>{
  const {ordinary,latest,dir,candidates,projectPath} = await fixture(t);
  assert.doesNotMatch(ordinary.prompt(1,3),/EXPLICIT USER REFINEMENT/);
  assert.equal((await readSelection(dir)).id,latest);
  const {result,publish} = await observeDelivery(ordinary,projectPath);
  assert.deepEqual(result.pendingStages,[]);
  assert.equal(result.asset.id,latest);
  assert.deepEqual(await candidates(),[]);
  await publish();
  assert.equal((await candidates())[0].sha256,result.asset.sha256);
  assert.equal((await fs.readdir(dir)).some(name=>name.startsWith('refine-')),false);
});

for (const score of [42,null]) {
  test(`clay score ${score} is selectable but cannot advance or publish until repaired to the default 90`,async t=>{
    const {dir,ordinary,bytes,candidates,projectPath} = await fixture(t,{seed:false});
    const {run} = ordinary, before = await bytes();
    const id = await snapshot(dir,run,null,'clay',{score});
    await agentCommand(dir,run,'select',id);
    assert.equal((await readSelection(dir)).id,id);
    const blocked = await ordinary.finishTurn();
    assert.equal(blocked.deliverable,false);
    assert.match(blocked.feedback,/\b90\b/);
    assert.deepEqual(await bytes(),before);
    for (const args of [['coloring'],['build','coloring'],['final']]) {
      await assert.rejects(agentCommand(dir,run,...args),/quality|threshold/i);
    }
    assert.equal((await readSelection(dir)).id,id);
    const repaired = await snapshot(dir,run,id,'clay',{score:90});
    await agentCommand(dir,run,'select',repaired);
    const {result,publish} = await observeDelivery(ordinary,projectPath);
    assert.equal(result.deliverable,true,result.feedback);
    assert.deepEqual(await bytes(),before);
    await publish();
    assert.deepEqual((await candidates()).map(c=>c.checkpointId),[repaired]);
  });
}

test('five improving but subthreshold clay attempts pause the run and block another rebuild',async t=>{
  const {dir,ordinary,bytes} = await fixture(t,{seed:false});
  const {run} = ordinary, before = await bytes();
  let parent = null;
  for (let attempt=1;attempt<=5;attempt++) {
    parent = await snapshot(dir,run,parent,'clay',{score:40+attempt});
    await agentCommand(dir,run,'select',parent);
    const result = await ordinary.finishTurn();
    assert.equal(result.deliverable,false);
    assert.equal(result.action === 'pause',attempt === 5,`attempt ${attempt}: ${result.feedback}`);
  }
  await assert.rejects(agentCommand(dir,run,'build','clay'),/quality|threshold/i);
  assert.deepEqual(await bytes(),before);
});

test('historical branch isolates drafts, requires each new stage and publishes only the completed path',async t=>{
  const {dir,base,latest,start,spec,bytes,candidates,projectPath} = await fixture(t);
  const before = await bytes(), selection = await readSelection(dir);
  const direct = await start(spec), {run} = direct, branch = path.join(dir,`refine-${run}`);
  const prompt = direct.prompt(1,6);
  assert.ok(prompt.includes(base) && prompt.includes('Antenna') && prompt.includes(`refine-${run}`));
  assert.equal(await fs.readFile(path.join(branch,'build.py'),'utf8'),cube);
  assert.equal((await agentCommand(dir,run,'status')).current.id,base);
  assert.deepEqual((await direct.finishTurn()).pendingStages,stages);
  await assert.rejects(agentCommand(dir,run,'build','coloring'),/Next required stage: clay/);
  await assert.rejects(agentCommand(dir,run,'select',latest),/outside refinement/);
  let parent = base;
  for (const [index,stage] of stages.entries()) {
    const id = await snapshot(dir,run,parent,stage);
    await agentCommand(dir,run,'select',id);
    assert.deepEqual(await readSelection(dir),selection);
    assert.deepEqual(await bytes(),before);
    const {result,publish} = await observeDelivery(direct,projectPath);
    assert.equal(result.asset.id,id);
    assert.deepEqual(result.pendingStages,stages.slice(index+1));
    if (index === 0) await assert.rejects(agentCommand(dir,run,'build','material'),/Next required stage: coloring/);
    if (result.pendingStages.length) {
      assert.deepEqual(await readSelection(dir),selection);
      assert.deepEqual(await bytes(),before);
    } else {
      assert.deepEqual(await readSelection(dir),selection);
      assert.deepEqual(await bytes(),before);
      await publish();
      const [candidate] = await candidates();
      assert.equal(candidate.sha256,result.asset.sha256);
      assert.equal(candidate.checkpointId,id);
      assert.equal(candidate.parentCheckpointId,parent);
    }
    parent = id;
  }
  assert.equal((await readSelection(dir)).id,parent);
  assert.equal(await fs.readFile(path.join(dir,'build.py'),'utf8'),'# main draft');
  const committed=await bytes();
  await direct.finishTurn();
  assert.deepEqual(await bytes(),committed);
  assert.deepEqual((await candidates()).map(c=>c.stage),['material']);
});

test('rejects requests for a different project, invalid range, inspection and wrong source stage',async t=>{
  const {dir,projectPath,bytes,spec,start} = await fixture(t);
  const other = path.join(path.dirname(projectPath),'other.mgem');
  await fs.writeFile(other,await bytes());
  await assert.rejects(start(spec,other),/Stale checkpoint/);
  for (const overrides of [{checkpointId:'inspection-abcdef'},{fromStage:'inspect'},
    {fromStage:'material',throughStage:'clay'},{part:'bad\npart'}]) {
    await assert.rejects(start({...spec,...overrides}),/invalid refinement range/);
  }
  await assert.rejects(start({...spec,fromStage:'coloring'}),/stage mismatch/);
  assert.equal((await fs.readdir(dir)).some(name=>name.startsWith('refine-')),false);
});

test('both CLI selection and server publication reject forged, skipped and cyclic ancestry',async t=>{
  const {dir,base,spec,start,bytes} = await fixture(t);
  const direct = await start(spec), {run} = direct, draft = path.join(dir,`refine-${run}`);
  const before = await bytes(), selection = await readSelection(dir);
  const cycle = randomUUID(), alien = await snapshot(dir,randomUUID(),base,'clay');
  const bad = [
    [await snapshot(dir,run,alien,'coloring'),/outside refinement/],
    [await snapshot(dir,run,base,'material'),/Skipped a required stage/],
    [await snapshot(dir,run,cycle,'clay',{id:cycle}),/Invalid refinement lineage/],
    [await snapshot(dir,run,null,'clay'),/Invalid refinement lineage/],
  ];
  for (const [id,reason] of bad) {
    await assert.rejects(agentCommand(dir,run,'select',id),reason);
    await fs.writeFile(path.join(draft,'selected.json'),JSON.stringify({id,run}));
    await assert.rejects(direct.finishTurn(),reason);
  }
  assert.deepEqual(await readSelection(dir),selection);
  assert.deepEqual(await bytes(),before);
});

test('an earlier-stage revision invalidates its entire downstream tail',async ()=>{
  const run = randomUUID(), checkpointId = randomUUID();
  const spec = refinementSpec({key:'key',checkpointId,fromStage:'clay',throughStage:'material'},'key');
  const assets = new Map();
  let parent = checkpointId;
  for (const stage of [...stages,'clay']) {
    const id = randomUUID();
    assets.set(id,{id,parent,stage,createdBy:run});
    parent = id;
  }
  const progress = await refinementProgress(spec,run,{id:parent},id=>assets.get(id));
  assert.deepEqual(progress.remaining,['coloring','material']);
});

test('real Blender: historical draft builds without matching views stay unscored and cannot advance',
  {skip:process.env.MG_AGENT_REAL !== '1'},async t=>{
    const {dir,base,spec,start,bytes,candidates} = await fixture(t);
    const direct = await start({...spec,throughStage:'coloring'}), {run} = direct;
    const draft = path.join(dir,`refine-${run}`,'build.py');
    const revision = `${cube}\nbpy.context.object.name = 'Antenna'`;
    await fs.writeFile(draft,revision);
    const before = await bytes(), selection = await readSelection(dir);
    const clay = await agentCommand(dir,run,'build','clay');
    assert.equal(clay.parent,base);
    assert.equal(clay.faces,6);
    assert.equal(await fs.readFile(clay.scriptPath,'utf8'),revision);
    assert.equal(clay.score,null);
    const blocked = await direct.finishTurn();
    assert.equal(blocked.deliverable,false);
    assert.match(blocked.feedback,/\b90\b/);
    assert.equal((await agentCommand(dir,run,'status')).current.id,clay.id);
    await assert.rejects(agentCommand(dir,run,'build','coloring'),/quality|threshold/i);
    assert.deepEqual(await readSelection(dir),selection);
    assert.deepEqual(await bytes(),before);
    assert.deepEqual(await candidates(),[]);
    assert.equal(await fs.readFile(path.join(dir,'build.py'),'utf8'),'# main draft');
    assert.equal(await fs.readFile(path.join(dir,base,'build.py'),'utf8'),cube);
  });
}
