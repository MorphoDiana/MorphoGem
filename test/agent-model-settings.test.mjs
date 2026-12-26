import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {createNode,cloneNodesInGraph,instantiateGraphFromTemplate,serializeGraphAsTemplate} from '../public/node-graph.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {highModels,isQuadTopology,modelSettings,projectSettings,QUAD_MIN_PCT,topologies} from '../public/agent-model-settings.mjs';
import {autoLowPoly,deliveryIssue,planPrompt} from '../scripts/agent-model-plan.mjs';
import {agentCommand,buildLowPoly,checkpoint,readSelection} from '../scripts/blender-agent.mjs';
import {readAgentTrace} from '../server/server-agent-trace.mjs';
import {createBlenderRun,agentWorkspaceKey} from '../server/server-blender-agent.mjs';
import {startMorphoGemServer} from '../server.mjs';

const gateDefaults={clayThreshold:90,coloringThreshold:90,materialThreshold:90,maxIterations:5};
const hybridDefaults={hardSurfaceColoring:'tripo',tripoQuality:'high',tripoTextureSize:4096,
  tripoSmartUv:true,tripoPbr:true,tripoRemoveLighting:false};

// These fixtures explicitly add an agent_settings node to a legacy graph.
const legacyProject=()=>createNewProject({preset:'standard_split'});

test('stage gates default for new and legacy projects and reject invalid inputs before saving',async()=>{
  const p=legacyProject();
  const node=createNode('agent_settings');
  p.nodeGraph.nodes.push(node);
  for (const [key,value] of Object.entries(gateDefaults)) {
    assert.equal(node.params[key],value);
    delete node.params[key];
    const max=key==='maxIterations'?20:100;
    for (const n of [1,max]) assert.equal(modelSettings({[key]:n})[key],n);
    for (const n of [0,max+1,1.5,'5','',null,true,NaN,Infinity]) {
      assert.throws(()=>modelSettings({[key]:n}),new RegExp(`${key}: .*1–${max}`));
    }
  }
  const reopened=(await unpackProject((await packProject(p)).bytes)).project;
  const settings=projectSettings(reopened.nodeGraph);
  for (const [key,value] of Object.entries(gateDefaults)) assert.equal(settings[key],value);
  node.params.maxIterations=21;
  await assert.rejects(packProject(p),/maxIterations/);
});

test('parallel parts default to four for old projects and accept only integers from one to eight',async()=>{
  const p=legacyProject();
  const node=createNode('agent_settings');
  assert.equal(node.params.concurrency,4);
  delete node.params.concurrency;
  p.nodeGraph.nodes.push(node);
  const reopened=(await unpackProject((await packProject(p)).bytes)).project;
  assert.equal(projectSettings(reopened.nodeGraph).concurrency,4);
  for (const concurrency of [1,8]) assert.equal(modelSettings({concurrency}).concurrency,concurrency);
  for (const concurrency of [0,9,1.5,'4',null,true,NaN]) {
    assert.throws(()=>modelSettings({concurrency}),/concurrency: .*1–8/);
  }
});

test('project settings are opt-in, unique, portable and do not fork the image workspace',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-config-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const p=legacyProject(), file=path.join(dir,'p.mgem');
  const save=async()=>fs.writeFile(file,(await packProject(p)).bytes);
  await save();
  const key=await agentWorkspaceKey(file);
  assert.deepEqual(projectSettings(p.nodeGraph),{parts:null,concurrency:4,faces:null,lowFaces:null,lowPoly:false,automatic:false,...gateDefaults,...hybridDefaults});
  const gates={clayThreshold:81,coloringThreshold:92,materialThreshold:97,maxIterations:3};
  const node=createNode('agent_settings',0,0,{parts:8,concurrency:1,faces:60000,automatic:true,...gates});
  assert.equal(node.params.automatic,false);
  p.nodeGraph.nodes.push(node);
  assert.deepEqual(cloneNodesInGraph(p.nodeGraph,[node.id]),[]);
  await save();
  assert.equal(await agentWorkspaceKey(file),key);
  const saved=projectSettings((await unpackProject(await fs.readFile(file))).project.nodeGraph);
  assert.equal(saved.faces,60000);
  assert.equal(saved.concurrency,1);
  for (const [key,value] of Object.entries(gates)) assert.equal(saved[key],value);
  const run=await createBlenderRun({projectPath:file,projectDir:dir,appRoot:process.cwd(),assertCurrent(){}});
  assert.match(run.prompt(1,2),/Exactly 8 logical parts/);
  assert.match(run.prompt(1,2),/60000 high-model polygons/);
  Object.assign(node.params,{lowPoly:true,automatic:true});
  const template=instantiateGraphFromTemplate(serializeGraphAsTemplate(p.nodeGraph));
  assert.deepEqual(projectSettings(template),{parts:8,concurrency:1,faces:60000,lowFaces:null,lowPoly:false,automatic:false,...gates,...hybridDefaults});
  p.nodeGraph.nodes.push(createNode('agent_settings'));
  await assert.rejects(save(),/Only one/);
  for (const bad of [{parts:0},{parts:65},{faces:12.5},{lowFaces:-1},{lowPoly:true,faces:500,lowFaces:501}]) assert.throws(()=>modelSettings(bad));
});

test('quad topology is opt-in, strict and preserved through project serialization',async()=>{
  assert.deepEqual(topologies,['auto','quad']);
  assert.equal(QUAD_MIN_PCT,95);
  for (const topology of [undefined,null,'auto']) {
    const settings=modelSettings({topology});
    assert.deepEqual(settings,modelSettings());
    assert.equal(isQuadTopology(settings),false);
    assert.doesNotMatch(planPrompt(settings,false),/quad|final command/);
  }
  for (const topology of ['','QUAD','tri',0,false,{},['quad']]) {
    assert.throws(()=>modelSettings({topology}),{message:'topology: 仅支持 auto 或 quad / Expected auto or quad'});
  }
  await assert.rejects(buildLowPoly(null,null,null,null,'tri'),/Expected auto or quad/);
  const project=legacyProject();
  project.nodeGraph.nodes.push(createNode('agent_settings',0,0,{topology:'quad'}));
  const saved=projectSettings((await unpackProject((await packProject(project)).bytes)).project.nodeGraph);
  assert.deepEqual(saved,{...modelSettings(),topology:'quad'});
  assert.ok(isQuadTopology(saved));
  const plan=planPrompt(saved,false);
  for (const token of ['95%','0 N-gons','even','bevel','Boolean','ao.cap_ring_quads','quad_caps=True',
    'ao.add_quad_sphere','ao.quadrangulate_bmesh','receipt.json','geometry/scene_bounds.json','final command']) {
    assert.ok(plan.includes(token),token);
  }
  assert.doesNotMatch(planPrompt(saved,true),/final command/);
  assert.match(planPrompt({...saved,lowPoly:true},false),/quad low-poly generation/);
});

test('quad delivery validates all polygon counts and uses exact ratios even when display rounds to 95%',()=>{
  const settings=modelSettings({topology:'quad'});
  const stats={faces:100,quadFaces:95,triFaces:5,ngonFaces:0,quadPct:95};
  const final={stage:'final',faces:100,topologyStats:stats};
  const check=asset=>deliveryIssue(asset,settings,false);
  assert.equal(check(final),'');
  assert.match(check({...final,partId:'ball'}),/whole model/);
  assert.match(check({...final,topologyStats:{...stats,triFaces:3,ngonFaces:2}}),/2 N-gons/);
  for (const topologyStats of [undefined,null,{}, {...stats,faces:0,quadFaces:0,triFaces:0},
    {...stats,faces:100.5,quadFaces:95.5},{...stats,triFaces:-1,quadFaces:101},
    {...stats,triFaces:4.5,quadFaces:95.5},{...stats,quadFaces:'95'},{...stats,ngonFaces:-1,triFaces:6},
    {...stats,triFaces:undefined},{...stats,triFaces:4},{...stats,faces:99,triFaces:4}]) {
    assert.match(check({...final,topologyStats}),/topologyStats/);
  }
  const rounded={...final,faces:100000,topologyStats:{...stats,faces:100000,quadFaces:94999,triFaces:5001}};
  assert.match(check(rounded),/94\.99.*95%/);
  assert.equal(check({...rounded,stage:'clay'}),'');
  assert.equal(deliveryIssue(rounded,settings,true),'');
  assert.equal(deliveryIssue(rounded,modelSettings(),false),'');
});

test('legacy checkpoint remains readable and inconsistent topology receipts fail closed',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-legacy-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const id=randomUUID(), folder=path.join(root,id);
  await fs.mkdir(folder);
  const mesh=Buffer.alloc(64);
  mesh.write('Kaydara FBX Binary  \0');
  await fs.writeFile(path.join(folder,'model.fbx'),mesh);
  await fs.writeFile(path.join(folder,'build.py'),'');
  const digest=data=>createHash('sha256').update(data).digest('hex');
  const write=topologyStats=>fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({
    id,stage:'final',faces:6,sha256:digest(mesh),resources:{'build.py':digest('')},topologyStats,
  }));
  await write();
  assert.equal((await checkpoint(root,id)).topologyStats,undefined);
  const valid={faces:6,quadFaces:6,triFaces:0,ngonFaces:0,quadPct:100};
  await write(valid);
  assert.deepEqual((await checkpoint(root,id)).topologyStats,valid);
  for (const bad of [null,{...valid,faces:7,quadFaces:7},{...valid,triFaces:1},{...valid,quadFaces:5.5,triFaces:.5}]) {
    await write(bad);
    await assert.rejects(checkpoint(root,id),/topologyStats/);
  }
});

test('whole-model delivery checks actual assemblies, not mesh count or partial stages',()=>{
  const config=modelSettings({parts:2,faces:10000,lowPoly:true,automatic:true});
  const final={stage:'final',faces:10000,components:[{},{}],createdBy:'run'};
  assert.equal(deliveryIssue(final,config,false),'');
  assert.match(deliveryIssue({...final,components:undefined},config,false),/assembled/);
  assert.match(deliveryIssue({...final,faces:8000},config,false),/polygons/);
  assert.match(deliveryIssue({...final,faces:12000},config,false),/polygons/);
  assert.equal(deliveryIssue({...final,stage:'clay',faces:300},config,false),'');
  assert.equal(autoLowPoly(config,final,'run','completed'),true);
  for (const status of ['waiting_user','single_turn','stalled','max_rounds','aborted']) assert.equal(autoLowPoly(config,final,'run',status),false);
  assert.equal(autoLowPoly(config,final,'other','completed'),false);
  assert.equal(autoLowPoly({...config,automatic:false},final,'run','completed'),false);
  assert.equal(autoLowPoly(config,{...final,stage:'material'},'run','completed'),false);
});

// These synthetic spheres have no reference image or live critic. Supply just the
// two quality inputs in the temporary workspace. Mesh, evidence and topology stay real.
async function fixtureClayReview(dir,{id}) {
  const file=path.join(dir,id,'receipt.json');
  const receipt=JSON.parse(await fs.readFile(file,'utf8'));
  assert.equal(receipt.stage,'clay');
  assert.equal(receipt.score,null);
  await fs.writeFile(file,JSON.stringify({...receipt,score:95}));
  await fs.writeFile(path.join(dir,`audit-${id}.json`),JSON.stringify({
    id,qualityProtocol:receipt.qualityProtocol,proofVerified:true,agentScore:90,
    rubric:{shape:9,volume:9,clean:9},
  }));
}

for (const automatic of [false,true]) test(`real Blender: ${automatic?'automatic Goal':'manual HTTP'} derives an independent low model`,
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-topology-'));
    const app=await startMorphoGemServer({port:0,sessionOptions:{directory:root,stateFile:path.join(root,'session.json')}});
    t.after(async()=>{
      app.agyMgr.close();
      await new Promise(r=>{app.server.close(r);app.server.closeAllConnections();});
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    });
    const project=legacyProject();
    project.nodeGraph.nodes.push(createNode('agent_settings',0,0,{parts:1,faces:1152,lowPoly:true,automatic,lowFaces:automatic?null:700}));
    const {active}=await app.sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
    const get=async()=> (await unpackProject(await fs.readFile(active.path))).project.nodeGraph;
    const direct=await createBlenderRun({projectPath:active.path,projectDir:active.directory,appRoot:process.cwd(),assertCurrent(){}});
    const dir=direct.env.MORPHOGEM_AGENT_DIR;
    await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24)');
    await fixtureClayReview(dir,await agentCommand(dir,direct.run,'build','clay'));
    assert.equal((await direct.finishTurn()).deliverable,false);
    assert.equal(highModels(await get()).length,0);
    const high=await agentCommand(dir,direct.run,'final');
    const observation=await direct.finishTurn();
    assert.equal(observation.deliverable,true,observation.feedback);
    const [{candidate}]=highModels(await get());
    const request={projectId:project.id,candidateId:candidate.id,checkpointId:high.id,sha256:high.sha256};
    const send=payload=>fetch(app.url+'/api/agy/low-poly',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const original=await fs.readFile(active.path);
    assert.equal(await direct.afterGoal(high,'waiting_user'),null);
    assert.equal((await send({...request,projectId:'wrong'})).status,409);
    assert.equal((await send({...request,sha256:'wrong'})).ok,false);
    assert.deepEqual(await fs.readFile(active.path),original);
    const auto=await direct.afterGoal(high,'completed');
    if (!automatic) {
      assert.equal(auto,null);
      const result=await send(request);
      assert.equal(result.status,200,await result.text());
    } else {
      assert.ok(auto.faces<high.faces);
      assert.equal((await direct.afterGoal(high,'completed')).candidateId,auto.candidateId);
    }
    const graph=await get();
    assert.equal(highModels(graph).length,1);
    const candidates=graph.nodes.find(n=>n.data.agentAsset?.stage==='lowpoly').data.candidates;
    assert.equal(candidates.length,1);
    const [low]=candidates;
    assert.equal(low.topology,'auto');
    assert.equal(low.topologyStats.faces,low.faces);
    assert.deepEqual(candidate.topologyStats,high.topologyStats);
    assert.equal(low.parentCheckpointId,high.id);
    assert.ok(low.faces>0 && low.faces<high.faces);
    assert.notEqual(low.sha256,high.sha256);
    assert.equal((await checkpoint(dir,high.id)).sha256,high.sha256);
    assert.equal((await readSelection(dir)).id,high.id);
    await assert.rejects(agentCommand(dir,direct.run,'select',low.checkpointId),/read-only/);
  });

test('real Blender: quad high and low survive publication and a triangle sphere blocks final delivery',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-quads-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
    const project=legacyProject(), projectPath=path.join(root,'quad.mgem');
    const settings=createNode('agent_settings',0,0,{topology:'quad'});
    project.nodeGraph.nodes.push(settings);
    const start=async()=>{
      await fs.writeFile(projectPath,(await packProject(project)).bytes);
      return createBlenderRun({projectPath,projectDir:root,appRoot:process.cwd(),assertCurrent(){}});
    };
    const first=await start();
    const dir=first.env.MORPHOGEM_AGENT_DIR;
    assert.match(first.prompt(1,2),/quad_faces.*ngon_faces.*quad_pct/);
    await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3)');
    const tri=await agentCommand(dir,first.run,'build','clay');
    assert.equal(tri.topologyStats.triFaces,tri.faces);
    assert.ok(tri.warnings.some(w=>w.includes('95%')));
    await fixtureClayReview(dir,tri);
    assert.equal((await first.finishTurn()).deliverable,false);
    await agentCommand(dir,first.run,'final');
    const blocked=await first.finishTurn();
    assert.equal(blocked.deliverable,false);
    assert.match(blocked.feedback,/95%/);
    const graph=async()=> (await unpackProject(await fs.readFile(projectPath))).project.nodeGraph;
    assert.equal(highModels(await graph()).length,0);

    Object.assign(settings.params,{lowPoly:true,automatic:true,lowFaces:700});
    const direct=await start();
    await fs.writeFile(path.join(dir,'build.py'),`bm = bmesh.new()
ao.add_quad_sphere(bm, radius=1, cuts=15)
mesh = bpy.data.meshes.new('QuadBall')
bm.to_mesh(mesh)
bm.free()
bpy.context.scene.collection.objects.link(bpy.data.objects.new('QuadBall', mesh))`);
    const clay=await agentCommand(dir,direct.run,'build','clay');
    const bounds=JSON.parse(await fs.readFile(path.join(dir,clay.id,'geometry','scene_bounds.json')));
    assert.equal(bounds.quad_faces,bounds.total_faces);
    assert.equal(clay.topologyStats.quadFaces,bounds.total_faces);
    await fixtureClayReview(dir,clay);
    const high=await agentCommand(dir,direct.run,'final');
    assert.deepEqual(high.topologyStats,clay.topologyStats);
    const result=await direct.finishTurn();
    assert.equal(result.deliverable,true,result.feedback);
    const low=await direct.afterGoal(high,'completed');
    assert.equal(low.topology,'quad');
    assert.equal(low.topologyStats.ngonFaces,0);
    assert.ok(low.topologyStats.quadFaces>=low.faces*.95 && Math.abs(low.faces-700)<=35);
    const g=await graph();
    assert.deepEqual(highModels(g)[0].candidate.topologyStats,high.topologyStats);
    const candidate=g.nodes.flatMap(n=>n.data?.candidates || []).find(c=>c.id===low.candidateId);
    assert.equal(candidate.topology,'quad');
    assert.deepEqual(candidate.topologyStats,low.topologyStats);
    assert.deepEqual((await checkpoint(dir,candidate.checkpointId)).topologyStats,low.topologyStats);
    const trace=(await readAgentTrace(dir)).steps.find(s=>s.id===candidate.checkpointId);
    assert.equal(trace.topology,'quad');
    assert.deepEqual(trace.topologyStats,low.topologyStats);
  });
