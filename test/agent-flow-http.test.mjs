import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {createStudioWorkers} from '../scripts/agent-studio-workers.mjs';
import {agentCommand,readSelection} from '../scripts/blender-agent.mjs';
import {observeDelivery} from './agent-refinement.test.mjs?fixture';
import {setTimeout as delay} from 'node:timers/promises';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject,packProject,unpackProject,unzip} from '../public/mgem-project.mjs';
import {agentWorkspace,createBlenderRun} from '../server/server-blender-agent.mjs';

async function buildVersion(dir,run,parent,stage,score=95) {
  const fs=await import('node:fs/promises'), path=await import('node:path');
  const {randomUUID,createHash}=await import('node:crypto');
  const hash=b=>createHash('sha256').update(b).digest('hex');
  const id=randomUUID(), folder=path.join(dir,id), script=`# ${id}`;
  const fbx=Buffer.alloc(88); fbx.write('Kaydara FBX Binary  \0'); fbx.writeUInt32LE(7400,23); fbx.write(id,32);
  await fs.mkdir(folder,{recursive:true});
  await fs.writeFile(path.join(folder,'model.fbx'),fbx);
  await fs.writeFile(path.join(folder,'build.py'),script);
  await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({id,parent,createdBy:run,stage,faces:6,score,
    warnings:[],resources:{'build.py':hash(script)},sha256:hash(fbx),fingerprint:hash(id),createdAt:new Date().toISOString()}));
  return id;
}

// Use the worker boundary directly for historical checkpoints. An unprobed
// CLI cannot act as the scheduler, issue decisions or approve publication.
async function refineBranch({active,workspace,refinement,prior,bytes}) {
  const userMessage='make fins thinner';
  const branch=await createBlenderRun({projectPath:active.path,projectDir:active.directory,
    appRoot:process.cwd(),locale:'en',assertCurrent(){},userMessage,refinement});
  const {run,env}=branch, folder=path.join(workspace,'refine-'+run);
  const stages=['clay','clay','clay','clay','coloring','material'];
  const scores=[42,40,42,95,95,95];
  let attempt=0, first, audits=0;
  const workers=createStudioWorkers({dir:workspace,assertCurrent(){},locale:'en',log(){},
    async invoke({prompt,convId,env}) {
      if (env.MORPHOGEM_AGENT_ROLE==='audit') {
        assert.equal(convId,'');
        assert.match(prompt,/Independent read-only/);
        assert.doesNotMatch(prompt,/make fins thinner/);
        audits++;
        return {response:'Check the side fins.'};
      }
      assert.equal(env.MORPHOGEM_AGENT_ROLE,'builder');
      assert.match(prompt,/Antenna/);
      assert.match(prompt,/make fins thinner/);
      assert.equal(convId,['','first','first','','fresh','fresh'][attempt]);
      if (attempt) assert.match(prompt,/Check the side fins/);
      if (attempt===1) assert.match(prompt,/Quality threshold not met/);
      if (attempt===3) assert.match(prompt,/Change strategy/);
      const {current}=await agentCommand(workspace,run,'status');
      if ([2,3].includes(attempt)) {
        assert.equal(current.id,first);
        assert.equal(await fs.readFile(path.join(folder,'build.py'),'utf8'),'# '+first);
      }
      const id=await buildVersion(workspace,run,current.id,stages[attempt],scores[attempt]);
      first??=id;
      await agentCommand(workspace,run,'select',id);
      return {conversationId:attempt<3?'first':'fresh',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'};
    }});
  assert.deepEqual((await branch.finishTurn()).pendingStages,['clay','coloring','material']);
  await assert.rejects(agentCommand(workspace,run,'select',prior),/outside refinement/);
  for (;attempt<stages.length;attempt++) {
    const job=await workers.work({folder,prompt:branch.prompt(attempt+1,6),env});
    assert.equal(job.rolledBack,attempt===1 || attempt===2);
    assert.equal(job.rotate,attempt===2);
    const {result,publish}=await observeDelivery(branch,active.path);
    // The first three clay attempts are below threshold. Rollback keeps
    // the best draft for repair, so clay remains a required stage.
    const completed=Math.max(0,attempt-2);
    assert.deepEqual(result.pendingStages,['clay','coloring','material'].slice(completed),result.feedback);
    assert.equal(result.deliverable,attempt===5,result.feedback);
    assert.equal((await readSelection(workspace)).id,prior);
    assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));
    if (attempt===5) await publish();
  }
  assert.equal(audits,6);
  assert.equal(workers.audited.size,6);
  return {first,attempts:[...workers.audited]};
}

test('HTTP flow inspection is read-only, busy jobs reject edits, and refinement checks the full branch',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-flow-'));
  const old=process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(dir,'settings.json');
  const release=Promise.withResolvers();
  const runtime=createMockAgentRuntime([async function* () {
    yield {type:'start'};
    await release.promise;
    yield {type:'end',reason:'stop',result:{role:'scheduler',disposition:'reply',text:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}};
  }]);
  const app=await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'state.json')},masterOptions:{runtime}});
  t.after(async()=>{
    release.resolve();
    await app.agyMgr.close();
    await new Promise(r=>{app.server.close(r);app.server.closeAllConnections();});
    if(old===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE; else process.env.MORPHOGEM_SETTINGS_FILE=old;
    await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const project=createNewProject(), {bytes}=await packProject(project);
  const {active}=await app.sessionMgr.saveArchiveBytes(bytes);
  const {workspaceKey:key,dir:workspace}=await agentWorkspace(active.path,{initialize:true});
  const base=await buildVersion(workspace,randomUUID(),null,'clay');
  const coloring=await buildVersion(workspace,randomUUID(),base,'coloring');
  const prior=await buildVersion(workspace,randomUUID(),coloring,'material');
  await fs.writeFile(path.join(workspace,'selected.json'),JSON.stringify({id:prior}));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  await fs.writeFile(path.join(workspace,base,'render_front.png'),png);
  const url=app.url+'/api/agy/trace',q=`?projectId=${project.id}`,trace=async()=> (await fetch(url+q)).json();
  const img=url+'-image'+q+`&key=${key}&id=${base}&name=`;
  const history=await trace();
  assert.equal(history.steps.length,3);assert.equal(history.selectedId,prior);
  assert.equal((await fetch(url+'?projectId=wrong')).status,409);
  assert.equal((await fetch(url+q,{headers:{origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(img+'build.py')).status,404);
  assert.deepEqual(Buffer.from(await (await fetch(img+'render_front.png')).arrayBuffer()),png);
  const modelUrl=url+'-model'+q+`&key=${key}&id=${base}`;
  assert.equal((await fetch(modelUrl.replace(key,'stale'))).status,409);
  const model=await fetch(modelUrl);
  assert.equal(model.status,200);
  const entries=await unzip(await model.arrayBuffer());
  assert.deepEqual(Object.keys(entries),['model.fbx']);
  assert.deepEqual(Buffer.from(entries['model.fbx']),await fs.readFile(path.join(workspace,base,'model.fbx')));
  assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));
  const refinement={projectId:project.id,key,checkpointId:base,fromStage:'clay',throughStage:'material',part:'Antenna'};
  const start=(overrides={})=>fetch(app.url+'/api/agy/master/run',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({blenderAgent:true,goalMode:true,maxGoalRounds:4,userMessage:'make fins thinner',refinement,...overrides})});
  assert.equal((await start({blenderAgent:false})).status,409);
  const unbound=await start();
  assert.equal(unbound.status,400);
  assert.equal((await unbound.json()).code,'NOT_FOUND','legacy files alone cannot authorize a fork');
  assert.equal(runtime.turns.length,0);
  const result=start({refinement:null});
  for(let i=0;i<120 && !runtime.turns.length;i++) await delay(40);
  const live=await trace();
  assert.equal(live.busy,true);assert.equal(live.running,true);assert.equal(live.baseId,'');
  assert.ok(Number.isFinite(live.serverNow));
  assert.ok(Number.isFinite(Date.parse(live.startedAt)));
  assert.equal(live.activeNodes.length,1);
  const [node]=live.activeNodes;
  assert.equal(node.role,'scheduler');
  assert.equal(node.runId,live.runId);
  assert.equal(node.headId,'');
  assert.ok(Date.parse(live.startedAt)<=Date.parse(node.startedAt));
  assert.ok(Date.parse(node.startedAt)<=live.serverNow);
  assert.equal((await start()).status,409);
  release.resolve();
  const response=await result, data=await response.json();
  assert.equal(response.status,200,data.error);
  assert.equal(data.goalStatus,'stalled');
  assert.equal(data.goalRoundsRan,1);
  assert.deepEqual(data.dispatches,[]);
  assert.equal((await trace()).selectedId,prior);
  assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));

  const {first,attempts}=await refineBranch({active,workspace,refinement,prior,bytes});
  const after=await trace();
  // The delivery plan records its own BOM alongside the nine mesh receipts.
  assert.equal(after.steps.filter(s=>s.stage==='bom').length,1);
  const meshes=after.steps.filter(s=>s.stage!=='bom');
  assert.deepEqual(meshes.map(s=>s.id).sort(),[base,coloring,prior,...attempts].sort());
  assert.equal(after.running,false);
  assert.equal(after.startedAt,null);
  assert.deepEqual(after.activeNodes,[]);
  assert.equal(after.steps.filter(s=>s.audit?.rolledBack).length,2);
  const rotated=after.steps.find(s=>s.audit?.rotate);
  assert.equal(rotated.audit.bestId,first);
  assert.equal(rotated.audit.critique,'Check the side fins.');
  const chain=[];
  for(let id=after.selectedId;id!==base;){const step=after.steps.find(s=>s.id===id);chain.unshift(step.stage);id=step.parent;}
  assert.deepEqual(chain,['clay','clay','coloring','material']);
  const out=await unpackProject(await fs.readFile(active.path));
  const graph=out.project.nodeGraph;
  assert.deepEqual(graph.edges,project.nodeGraph.edges);
  assert.deepEqual(graph.nodes.slice(0,-1),project.nodeGraph.nodes);
  assert.equal(graph.nodes.at(-1).data.candidates[0].checkpointId,after.selectedId);
  assert.equal((await fs.readFile(path.join(workspace,prior,'build.py'),'utf8')),`# ${prior}`);
});
