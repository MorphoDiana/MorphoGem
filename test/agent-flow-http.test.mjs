import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {activeAgent} from '../server-agent-config.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject,packProject,unpackProject,unzip} from '../public/mgem-project.mjs';
import {agentWorkspaceKey} from '../server-blender-agent.mjs';

// The subprocess pretends every turn is complete, even after clay. Only a
// verified path to the requested stage may satisfy the master's Goal guard.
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

async function mock(build,commands) {
  const fs=await import('node:fs/promises'), path=await import('node:path');
  const {agentCommand}=await import(commands);
  let input='';for await(const chunk of process.stdin.setEncoding('utf8'))input+=chunk;
  const text=JSON.parse(input).message.content;
  const dir=process.env.MORPHOGEM_AGENT_DIR,run=process.env.MORPHOGEM_AGENT_RUN;
  const resumed=process.argv.includes('--conversation') ? process.argv[process.argv.indexOf('--conversation')+1] : '';
  if(process.env.MORPHOGEM_AGENT_ROLE==='audit') {
    if(resumed || !text.includes('Independent read-only') || !process.argv.includes('--sandbox')) throw Error('Leaked auditor context');
    await fs.appendFile(path.join(dir,'audits'),'audit\n');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'audit-only',response:'Check the side fins.'}}));
    return;
  }
  if(process.env.MORPHOGEM_AGENT_ROLE!=='builder' || !text.includes('Antenna') || !text.includes('make fins thinner'))throw Error('Missing user feedback');
  const {current}=await agentCommand(dir,run,'status');
  const lines=await fs.readFile(path.join(dir,'calls'),'utf8').catch(()=>'');
  const attempt=lines.trim().split('\n').filter(Boolean).length;
  const stage=['clay','clay','clay','clay','coloring','material'][attempt];
  const expected=['','first','first','','fresh','fresh'][attempt];
  if(resumed!==expected) throw Error(`Wrong builder session ${attempt}: ${resumed}`);
  if(attempt && !text.includes('Check the side fins.')) throw Error('Missing audit');
  if([2,3].includes(attempt)) {
    const best=await fs.readFile(path.join(dir,'first-id'),'utf8');
    if(current.id!==best || await fs.readFile('build.py','utf8')!==`# ${best}`) throw Error('Rollback failed');
  }
  if(attempt===1 && !text.includes('Quality threshold not met')) throw Error('Missing host repair feedback');
  await fs.appendFile(path.join(dir,'calls'),stage+'\n');
  if(stage==='clay') {
    console.log(JSON.stringify({event:'step_update',step_update:{step_type:'tool',tool_name:'edit_file',state:'ACTIVE'}}));
    for(let i=0;i<100;i++) {
      if(await fs.stat(path.join(dir,'release')).catch(()=>null))break;
      await new Promise(resolve=>setTimeout(resolve,40));
    }
  }
  const id=await build(dir,run,current.id,stage,[42,40,42,95,95,95][attempt]);
  if(!attempt) await fs.writeFile(path.join(dir,'first-id'),id);
  console.log(JSON.stringify({event:'init',init:{conversation_id:attempt<3?'first':'fresh'}}));
  await agentCommand(dir,run,'select',id);
  console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}}));
}

test('HTTP flow inspection is read-only, busy jobs reject edits, and refinement checks the full branch',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-flow-'));
  const bin=path.join(dir,'mock-agy.mjs');
  const settings={MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),MORPHOGEM_AGY_CLI:bin};
  const old=Object.fromEntries(Object.keys(settings).map(k=>[k,process.env[k]]));
  Object.assign(process.env,settings);
  await fs.writeFile(bin,`await (${mock})(${buildVersion},${JSON.stringify(new URL('../scripts/blender-agent.mjs',import.meta.url).href)});`);
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',profiles:{antigravity:{path:bin}}}));
  assert.equal((await activeAgent(()=>assert.fail('Never fall back to installed CLI'))).bin,bin);
  const app=await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'state.json')}});
  t.after(async()=>{
    app.agyMgr.close();
    await new Promise(r=>{app.server.close(r);app.server.closeAllConnections();});
    for(const [key,v] of Object.entries(old)) { if(v===undefined)delete process.env[key];else process.env[key]=v; }
    await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const project=createNewProject(), {bytes}=await packProject(project);
  const {active}=await app.sessionMgr.saveArchiveBytes(bytes);
  const key=await agentWorkspaceKey(active.path),workspace=path.join(active.directory,'work','blender-agent',key);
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
  const result=start();
  let live;
  for(let i=0;i<60;i++){live=await trace();if(live.activity)break;await delay(40);}
  assert.equal(live.busy,true);assert.equal(live.running,true);assert.equal(live.baseId,base);
  assert.ok(Number.isFinite(live.serverNow));
  assert.ok(Number.isFinite(Date.parse(live.startedAt)));
  assert.equal(live.activeNodes.length,1);
  const [node]=live.activeNodes;
  assert.equal(node.role,'builder');
  assert.equal(node.branchStartedAt,live.startedAt);
  assert.equal(node.headId,base);
  assert.ok(Date.parse(live.startedAt)<=Date.parse(node.startedAt));
  assert.ok(Date.parse(node.startedAt)<=live.serverNow);
  assert.match(live.activity,/edit_file/);
  assert.equal((await start()).status,409);
  await fs.writeFile(path.join(workspace,'release'),'');
  const response=await result, data=await response.json();
  assert.equal(response.status,200,data.error);
  assert.equal(data.goalStatus,'completed');assert.equal(data.goalRoundsRan,3);
  assert.deepEqual(data.dispatches,[]);
  assert.equal((await fs.readFile(path.join(workspace,'audits'),'utf8')).trim().split('\n').length,6);
  const after=await trace();assert.equal(after.steps.length,9);assert.equal(after.running,false);
  assert.equal(after.startedAt,null);
  assert.deepEqual(after.activeNodes,[]);
  assert.equal(after.steps.filter(s=>s.audit?.rolledBack).length,2);
  const rotated=after.steps.find(s=>s.audit?.rotate);
  assert.equal(rotated.audit.bestId,await fs.readFile(path.join(workspace,'first-id'),'utf8'));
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
