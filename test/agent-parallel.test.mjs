import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID,createHash} from 'node:crypto';
import {createNode} from '../public/node-graph.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {createAgySessionManager,findAgyCliExecutable} from '../server-agy-cli.mjs';
import {cliConfig} from '../server-agent-config.mjs';
import {createBlenderRun} from '../server-blender-agent.mjs';
import {verifyJoin} from '../scripts/agent-route.mjs';
import {runPartPool} from '../scripts/agent-parallel.mjs';
import {createStudioWorkers} from '../scripts/agent-studio-workers.mjs';
import {agentCommand,readSelection,checkpoint} from '../scripts/blender-agent.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const png = encodeRgbaPng(8,8,new Uint8Array(256).fill(255));
const parts = Array.from({length:6},(_,i)=>({id:`p${i}`,name:`Part ${i}`}));
async function fixture(t,settings) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg parallel '));
  const projectPath=path.join(projectDir,'sample.mgem');
  const project=createNewProject();
  if (settings) project.nodeGraph.nodes.push(createNode('agent_settings',0,0,settings));
  await fs.writeFile(projectPath,(await packProject(project)).bytes);
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:5}));
  const start=refinement=>createBlenderRun({projectDir,projectPath,appRoot:process.cwd(),userMessage:'build',assertCurrent(){},refinement});
  const job=await start();
  const dir=job.env.MORPHOGEM_AGENT_DIR;
  const record=async (run,folder,item)=>{
    await fs.writeFile(path.join(folder,'image.png'),png);
    await fs.writeFile(path.join(folder,'step.json'),JSON.stringify(item));
    return agentCommand(dir,run,'record','step.json');
  };
  return {projectDir,projectPath,job,dir,start,record,active:{id:project.id,path:projectPath,directory:projectDir}};
}

test('parallel gates retry only the failing part, respect custom limits and prevent a partial join',async t=>{
  const {job,dir,record}=await fixture(t,{clayThreshold:75,coloringThreshold:80,materialThreshold:85,maxIterations:2});
  const base=await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const calls={p0:0,p1:0};
  let batch;
  const workers=createStudioWorkers({dir,assertCurrent(){},log(){},async invoke({env,partId,folder,prompt,convId}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') {
      assert.equal(convId,'');
      return {response:'Check the silhouette',conversationId:'never-use-this'};
    }
    const run=env.MORPHOGEM_AGENT_RUN;
    const n=++calls[partId];
    assert.equal(convId,n===1 ? '' : partId);
    assert.match(prompt,/clay >= 75, coloring >= 80, material >= 85/);
    if (n===1) {
      await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
      await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
    } else if (partId==='p0') assert.match(prompt,/Quality threshold not met/);
    const build=async (stage,score)=>{
      const id=randomUUID(), output=path.join(dir,id), parent=(await readSelection(folder)).id;
      const mesh=Buffer.alloc(80),hash=b=>createHash('sha256').update(b).digest('hex');
      mesh.write('Kaydara FBX Binary  \0'); mesh.writeUInt32LE(7400,23);
      await fs.mkdir(output);
      await fs.writeFile(path.join(output,'model.fbx'),mesh);
      await fs.writeFile(path.join(output,'build.py'),'# mock');
      await fs.writeFile(path.join(output,'receipt.json'),JSON.stringify({id,parent,partId,createdBy:run,stage,score,
        faces:6,sha256:hash(mesh),resources:{'build.py':hash('# mock')}}));
      await agentCommand(dir,run,'select',id);
    };
    if (partId==='p0') {
      await build('clay',n===1 ? 46 : 42);
      await assert.rejects(agentCommand(dir,run,'coloring'),/Quality/);
    } else await build(['clay','coloring','material'][n-1],[75,80,85][n-1]);
    return {conversationId:partId,response:'done'};
  }});
  await assert.rejects(job.fanOut(workers.work,state=>{batch=state;},workers.audited),/Assembly blocked: p0: .*2\/2.*best 46/);
  assert.deepEqual(calls,{p0:2,p1:3});
  assert.equal(workers.audited.size,5);
  const saved=await readSelection(path.join(dir,'refine-'+batch.parts[0].runId));
  assert.equal((await checkpoint(dir,saved.id)).score,46);
  assert.deepEqual(batch.parts.map(p=>p.status),['failed','completed']);
  assert.equal((await readSelection(dir)).id,base.id);
  await assert.rejects(fs.stat(path.join(dir,'join.json')),{code:'ENOENT'});
});

test('six sibling replays overlap four at a time; retry only two failed parts and merge in route order',async t=>{
  const {job,dir,start,record}=await fixture(t);
  const plan={stage:'bom',parts};
  const bom=await record(job.run,dir,plan);
  const design=p=>({stage:'part_design',partId:p.id,partName:p.name,images:{design:'image.png'}});
  for(const part of parts){
    await agentCommand(dir,job.run,'select',bom.id);
    await record(job.run,dir,design(part));
  }
  const replay=await start({key:job.key,checkpointId:bom.id,fromStage:'bom',throughStage:'part_design'});
  const draft=path.join(dir,'refine-'+replay.run);
  const base=await record(replay.run,draft,plan);
  let active=0,peak=0;
  const calls=new Map(),folders=new Set();
  const batch=await replay.fanOut(async ({env,folder,partId})=>{
    folders.add(folder);
    calls.set(partId,(calls.get(partId)||0)+1);
    peak=Math.max(peak,++active);
    try {
      await sleep(partId==='p0'?90:35);
      if(['p1','p4'].includes(partId) && calls.get(partId)===1) throw Error('temporary');
      assert.equal((await readSelection(folder)).id,base.id);
      const part=parts.find(p=>p.id===partId);
      const r=await record(env.MORPHOGEM_AGENT_RUN,folder,design(part));
      assert.equal(r.parent,base.id);
    } finally {active--;}
  },()=>{});
  assert.equal(peak,4);
  assert.equal(folders.size,6);
  assert.deepEqual(parts.map(p=>calls.get(p.id)),[1,2,1,1,2,1]);
  assert.equal(batch.assemble,false);
  assert.deepEqual((await readSelection(draft)).pathIds,[base.id,...batch.parts.map(p=>p.headId)]);
  assert.equal((await replay.finishTurn()).deliverable,true);
  assert.equal(await replay.fanOut(()=>assert.fail(),()=>assert.fail()),undefined);
});

test('replaying an earlier BOM does not inherit a later split or revised whole view',async t=>{
  const {job,dir,start,record}=await fixture(t);
  const add=item=>record(job.run,dir,item);
  const bom=await add({stage:'bom',parts:parts.slice(0,2)});
  const view={stage:'whole_views',images:{front:'image.png'}};
  const shared=await add(view);
  const design=partId=>({stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
  await add(design('p0'));
  await agentCommand(dir,job.run,'select',shared.id);
  await add(view);
  await add(design('p1'));
  await agentCommand(dir,job.run,'select',bom.id);
  await add({stage:'bom',parts:parts.slice(2)});
  await add(design('p2'));
  for (const [base,wrong] of [[bom,'p2'],[shared,'p1']]) {
    await assert.rejects(start({key:job.key,checkpointId:base.id,fromStage:base.stage,throughStage:'part_design',partId:wrong}),/Unknown downstream component/);
  }
});

test('stop drains current lanes without dequeuing another part; join rejects partial, duplicate or stale heads',async()=>{
  let stopped=false,active=0,calls=0;
  await assert.rejects(runPartPool(parts.map(()=>({})),2,async()=>{
    calls++; active++; await sleep(10); stopped=true; active--;
  },()=>{if(stopped) throw Error('stop');}),/stop/);
  assert.deepEqual([calls,active],[2,0]);
  const expected=parts.map(p=>({partId:p.id,headId:`new-${p.id}`}));
  const ready=expected.map(p=>({partId:p.partId,id:p.headId}));
  verifyJoin(expected,[...ready].reverse());
  for(const bad of [ready.slice(1),[ready[1],...ready.slice(1)],[{...ready[0],id:'old'},...ready.slice(1)]]) {
    assert.throws(()=>verifyJoin(expected,bad),/every current part/);
  }
});

// Use an isolated, deterministic CLI (never real accounts), but actual host slots,
// immutable checkpoints and, in the opt-in case, real Blender FBX exports.
async function masterFixture(t,mode) {
  const data=await fixture(t);
  const {active,projectDir}=data;
  const file=path.join(projectDir,'mock-agy.mjs');
  for(const [key,val] of Object.entries({MORPHOGEM_AGY_CLI:file,MORPHOGEM_SETTINGS_FILE:path.join(projectDir,'settings.json')})) {
    const old=process.env[key];process.env[key]=val;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  await fs.writeFile(file,`import {agentCommand,readSelection} from '${new URL('../scripts/blender-agent.mjs',import.meta.url).href}';
    import fs from 'node:fs/promises';import path from 'node:path';
    let data='';for await(const chunk of process.stdin)data+=chunk;
    const prompt=JSON.parse(data).message.content;
    const {MORPHOGEM_AGENT_DIR:dir,MORPHOGEM_AGENT_RUN:run,MORPHOGEM_PART_ID:id}=process.env;
    const cmd=(...args)=>agentCommand(dir,run,...args);
    const mode='${mode}';
    const log=msg=>fs.appendFile(path.join(dir,'events'),msg+'\\n');
    const role=process.env.MORPHOGEM_AGENT_ROLE;
    if(role==='scheduler') {
      if(!prompt.includes('scheduler ONLY') || prompt.includes('build.py'))throw Error('planner received modeling tools');
      try { await cmd('build','clay'); throw Error('scheduler can build'); } catch(e) {if(!e.message.includes('only read status'))throw e;}
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'master-only',response:'<!-- MORPHOGEM_DISPATCH -->'}}));
      process.exit(0);
    }
    if(role==='audit') {
      if(process.argv.includes('--conversation'))throw Error('audit inherited a conversation');
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'audit',response:'reviewed'}}));
      process.exit(0);
    }
    if(id){
      if(process.argv.includes('--conversation') && process.argv[process.argv.indexOf('--conversation')+1]!==id)throw Error('worker inherited unrelated session');
      const current=await readSelection(process.cwd());
      if(!process.argv.includes('--conversation')) await log('start '+id);
      else if(mode!=='real') await log('resume '+id);
      if(mode==='stop') await new Promise(r=>setTimeout(r,90000));
      if(mode==='real'){
        if(current.stage==='clay') await cmd('build','coloring',id);
        else if(current.stage==='coloring') {await cmd('material');await log('end '+id);}
        else {
        await fs.writeFile('image.png',Buffer.from('${Buffer.from(png).toString('base64')}','base64'));
        for(const [stage,role] of [['part_design','design'],['part_views','front']]){
          await fs.writeFile('step.json',JSON.stringify({stage,partId:id,partName:id,images:{[role]:'image.png'}}));
          await cmd('record','step.json');
        }
        await fs.writeFile('build.py','bpy.ops.mesh.primitive_cube_add(size=1)');
        await cmd('build','clay',id);
        }
      }
    }else if((await readSelection(dir))?.stage==='assembly') {
      await cmd('final');
    }else if(prompt.includes('HOST BARRIER PASSED')){
      await log('join');
      const join=JSON.parse(await fs.readFile(path.join(dir,'join.json')));
      join.parts[1].position=[1,0,0];
      await fs.writeFile(path.join(dir,'join.json'),JSON.stringify(join));
      await cmd('assemble','join.json');
    }else{
      await fs.writeFile(path.join(dir,'bom.json'),JSON.stringify({stage:'bom',parts:${JSON.stringify(parts)}.slice(0,mode==='real'?2:6)}));
      await cmd('record','bom.json');
    }
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:id||'shared-worker',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}}));`);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  const events=async()=> (await fs.readFile(path.join(data.dir,'events'),'utf8').catch(()=>'' )).trim().split(/\r?\n/).filter(Boolean);
  const run=()=>mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:1,userMessage:'build'});
  return {...data,mgr,run,events};
}

test('CLI success without a verified branch cannot trigger assembly or replace master chat',async t=>{
  const {mgr,run,events,dir}=await masterFixture(t,'missing');
  await assert.rejects(run(),/Assembly blocked/);
  assert.equal((await events()).length,12);
  assert.equal((await readSelection(dir)).stage,'bom');
  assert.equal((await mgr.getSessionsSnapshot()).master.conversationId,'master-only');
});

test('unified routing isolates Codex part workers from the agy planner and sends the selected model',async t=>{
  const {run,events,projectDir,mgr}=await masterFixture(t,'missing');
  const file=path.join(projectDir,'worker.mjs');
  await fs.writeFile(file,`import fs from 'node:fs/promises';import path from 'node:path';
    let text='';for await(const c of process.stdin)text+=c;
    if(process.argv[2]!=='exec'||process.argv[process.argv.indexOf('--model')+1]!=='worker-2'||!text.includes('configured request.json')) throw Error('wrong invocation');
    const dir=process.env.MORPHOGEM_AGENT_DIR;
    if(!process.env.MORPHOGEM_PART_ID){
      const {agentCommand}=await import('${new URL('../scripts/blender-agent.mjs',import.meta.url).href}');
      await fs.writeFile(path.join(dir,'bom.json'),JSON.stringify({stage:'bom',parts:${JSON.stringify(parts)}}));
      await agentCommand(dir,process.env.MORPHOGEM_AGENT_RUN,'record','bom.json');
    }else await fs.appendFile(path.join(dir,'events'),'codex '+process.env.MORPHOGEM_PART_ID+'\\n');
    console.log('done');`);
  await cliConfig('cli-save',{id:'codex',path:file,model:'base',activate:false},findAgyCliExecutable);
  await cliConfig('cli-routes',{master:{id:'antigravity',model:'planner'},worker:{id:'codex',model:'worker-2'},images:['cli:codex']},findAgyCliExecutable);
  await assert.rejects(run(),/Assembly blocked/);
  // Missing checkpoints trigger exactly one retry, also on the worker route.
  assert.deepEqual((await events()).sort(),parts.flatMap(p=>['codex '+p.id,'codex '+p.id]));
  const {master}=await mgr.getSessionsSnapshot();
  assert.equal(master.lastModel,'planner');
  assert.equal(master.conversationId,'master-only');
});

test('stop kills all active part CLIs and leaves queued branches untouched',async t=>{
  const {mgr,run,events}=await masterFixture(t,'stop');
  const result=assert.rejects(run(),{code:'AGY_ABORTED'});
  for(let i=0;i<200 && (await events()).length<4;i++) await sleep(50);
  await mgr.stopActiveRun();await result;
  assert.equal((await events()).length,4);
  assert.equal(mgr.isRunning(),false);
});

test('real Blender: two concurrent part pipelines join once and publish one final asset',{skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const {run,dir,events,projectPath}=await masterFixture(t,'real');
  const result=await run();
  assert.equal(result.goalStatus,'completed');
  const order=await events();
  assert.deepEqual(order.map(s=>s.split(' ')[0]),['start','start','end','end','join']);
  const final=await checkpoint(dir,(await readSelection(dir)).id);
  assert.equal(final.stage,'final');assert.equal(final.components.length,2);
  const assembly=await checkpoint(dir,final.parent);
  assert.deepEqual(assembly.parents,final.components.map(c=>c.id));
  const {project}=await unpackProject(await fs.readFile(projectPath));
  assert.equal(project.nodeGraph.nodes.at(-1).data.candidates[0].checkpointId,final.id);
});
