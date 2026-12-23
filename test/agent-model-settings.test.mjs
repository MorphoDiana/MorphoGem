import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createNode,cloneNodesInGraph,instantiateGraphFromTemplate,serializeGraphAsTemplate} from '../public/node-graph.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {highModels,modelSettings,projectSettings} from '../public/agent-model-settings.mjs';
import {autoLowPoly,deliveryIssue} from '../scripts/agent-model-plan.mjs';
import {agentCommand,checkpoint,readSelection} from '../scripts/blender-agent.mjs';
import {createBlenderRun,agentWorkspaceKey} from '../server-blender-agent.mjs';
import {startMorphoGemServer} from '../server.mjs';

const gateDefaults={clayThreshold:90,coloringThreshold:90,materialThreshold:90,maxIterations:5};

test('stage gates default for new and legacy projects and reject invalid inputs before saving',async()=>{
  const p=createNewProject();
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
  const p=createNewProject();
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
  const p=createNewProject(), file=path.join(dir,'p.mgem');
  const save=async()=>fs.writeFile(file,(await packProject(p)).bytes);
  await save();
  const key=await agentWorkspaceKey(file);
  assert.deepEqual(projectSettings(p.nodeGraph),{parts:null,concurrency:4,faces:null,lowFaces:null,lowPoly:false,automatic:false,...gateDefaults});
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
  assert.deepEqual(projectSettings(template),{parts:8,concurrency:1,faces:60000,lowFaces:null,lowPoly:false,automatic:false,...gates});
  p.nodeGraph.nodes.push(createNode('agent_settings'));
  await assert.rejects(save(),/Only one/);
  for (const bad of [{parts:0},{parts:65},{faces:12.5},{lowFaces:-1},{lowPoly:true,faces:500,lowFaces:501}]) assert.throws(()=>modelSettings(bad));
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

for (const automatic of [false,true]) test(`real Blender: ${automatic?'automatic Goal':'manual HTTP'} derives an independent low model`,
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-topology-'));
    const app=await startMorphoGemServer({port:0,sessionOptions:{directory:root,stateFile:path.join(root,'session.json')}});
    t.after(async()=>{
      app.agyMgr.close();
      await new Promise(r=>{app.server.close(r);app.server.closeAllConnections();});
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    });
    const project=createNewProject();
    project.nodeGraph.nodes.push(createNode('agent_settings',0,0,{parts:1,faces:1152,lowPoly:true,automatic,lowFaces:automatic?null:700}));
    const {active}=await app.sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
    const get=async()=> (await unpackProject(await fs.readFile(active.path))).project.nodeGraph;
    const direct=await createBlenderRun({projectPath:active.path,projectDir:active.directory,appRoot:process.cwd(),assertCurrent(){}});
    const dir=direct.env.MORPHOGEM_AGENT_DIR;
    await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24)');
    await agentCommand(dir,direct.run,'build','clay');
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
    assert.equal(low.parentCheckpointId,high.id);
    assert.ok(low.faces>0 && low.faces<high.faces);
    assert.notEqual(low.sha256,high.sha256);
    assert.equal((await checkpoint(dir,high.id)).sha256,high.sha256);
    assert.equal((await readSelection(dir)).id,high.id);
    await assert.rejects(agentCommand(dir,direct.run,'select',low.checkpointId),/read-only/);
  });
