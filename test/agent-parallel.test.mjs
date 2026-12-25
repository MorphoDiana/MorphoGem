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
import {detectResumableParallelBatch,mirrorPlacement,runParallelParts,runPartPool} from '../scripts/agent-parallel.mjs';
import {beforeBuild} from '../scripts/agent-quality.mjs';
import {createStudioWorkers, formatBuilderRepairNote} from '../scripts/agent-studio-workers.mjs';
import {agentCommand,readSelection,checkpoint} from '../scripts/blender-agent.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const png = encodeRgbaPng(8,8,new Uint8Array(256).fill(255));
const parts = Array.from({length:6},(_,i)=>({id:`p${i}`,name:`Part ${i}`}));
test('builder prioritizes major blind defects before bounded metric feedback and review', () => {
  const blindDefects = [
    {severity:'minor', area:'trim', issue:'tiny nick', fix:'polish'},
    {severity:'major', area:'tower', issue:'missing barrel', fix:'add barrel'},
    {severity:'critical', area:'base', issue:'flat slab', fix:'restore depth'},
  ];
  const hit = {view:'front',kind:'missing_geometry',severity:93,world_bounds:{x:[-1,0],z:[2,3]}};
  const deltas = {axis_delta_m:{dx:.2,dy:-.4,dz:0},recenter_shift_m:[0,0,.05],
    world_hotspots:[{...hit,view:'back'},hit,{...hit,kind:'x'.repeat(1000)}]};
  const note = formatBuilderRepairNote({blindDefects}, deltas, 'Current selection', [{view:'back'}]);
  const lines = note.split('\n');
  assert.equal(lines[0], 'MANDATORY STRUCTURAL FIXES FIRST (must resolve before fine detail tweaks):');
  assert.deepEqual(lines.slice(1,3).map(line=>JSON.parse(line)), blindDefects.slice(1).map(({area,issue,fix})=>({area,issue,fix})));
  const label = 'Metric deltas (metres): ';
  assert.ok(lines[3].startsWith(label) && lines[3].length <= label.length+900);
  assert.deepEqual(JSON.parse(lines[3].slice(label.length)), {...deltas,world_hotspots:[hit]});
  assert.equal(lines[4], 'Current selection');
  assert.match(formatBuilderRepairNote({shapeVeto:true}, null, 'review'), /^MANDATORY STRUCTURAL FIXES FIRST/);
  assert.equal(formatBuilderRepairNote({blindDefects:blindDefects.slice(0,1)}, null, 'review'), 'review');
});

async function fixture(t,settings) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg parallel '));
  const projectPath=path.join(projectDir,'sample.mgem');
  const project=createNewProject({preset:'standard_split'});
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

async function mockMesh(dir,run,parent,partId,stage,score,extra={}) {
  const id=randomUUID(), output=path.join(dir,id), script='# '+id;
  const mesh=Buffer.alloc(80),hash=b=>createHash('sha256').update(b).digest('hex');
  mesh.write('Kaydara FBX Binary  \0'); mesh.writeUInt32LE(7400,23);
  const receipt={id,parent,partId,createdBy:run,stage,score,createdAt:new Date().toISOString(),
    faces:6,sha256:hash(mesh),resources:{'build.py':hash(script)},...extra};
  await fs.mkdir(output);
  await fs.writeFile(path.join(output,'model.fbx'),mesh);
  await fs.writeFile(path.join(output,'build.py'),script);
  await fs.writeFile(path.join(output,'receipt.json'),JSON.stringify(receipt));
  return receipt;
}

test('resume only unfinished stages with fresh budgets, then mirror the reused material and join',async t=>{
  const settings={clayThreshold:80,coloringThreshold:80,materialThreshold:80,maxIterations:2,concurrency:3};
  const {job,dir,record,start}=await fixture(t,settings);
  const base=await record(job.run,dir,{stage:'bom',parts:[...parts.slice(0,3),{...parts[3],mirrorOf:'p1'}]});
  const history={p0:[],p1:[],p2:[]}, summaries=[];
  const workers=createStudioWorkers({dir,locale:'en',assertCurrent(){},log:s=>summaries.push(s),async invoke({env,partId,folder}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') return {response:'fix seams'};
    const run=env.MORPHOGEM_AGENT_RUN, builds=history[partId];
    if (!builds.length) {
      await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
      await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
      await fs.writeFile(path.join(folder,'placement.json'),JSON.stringify({position:[2,3,4]}));
    }
    const stages={p0:['clay','clay'],p1:['clay','coloring','material'],p2:['clay','coloring','coloring']};
    const stage=stages[partId][builds.length], current=await readSelection(folder);
    const score=partId==='p1' || (partId==='p2' && stage==='clay') ? 95 : builds.length ? 52 : 68;
    const asset=await mockMesh(dir,run,current.id,partId,stage,score);
    builds.push(asset);
    await agentCommand(dir,run,'select',asset.id);
    return {response:'done',conversationId:partId};
  }});
  await assert.rejects(job.fanOut(workers.work,()=>{},workers.audited),/Assembly blocked: p0: .*2\/2.*p2: .*2\/2/);
  assert.ok(summaries.some(s=>s.includes('p0 · clay') && s.includes('Try 2/2')));
  const next=await start();
  assert.ok(next.canResumeParallel());
  const resume=await detectResumableParallelBatch(dir,settings);
  assert.equal(resume.base.id,base.id);
  const stages=[],mirrored=[];
  const batch=await runParallelParts({dir,draftDir:dir,run:next.run,settings,resume,assertCurrent(){},onState(){},
    async execute({part:{partId,runId},folder,current,sequence,feedback}) {
      const stage=sequence[0];
      stages.push(partId+':'+stage);
      const quality=await beforeBuild(dir,runId,stage,partId,current,settings);
      assert.deepEqual([quality.attempt,quality.limit],[1,2]);
      if (partId==='p0' && stage==='clay') {
        assert.equal(current.id,history.p0[0].id);
        assert.notEqual(runId,history.p0[0].createdBy);
        assert.match(feedback,/68.*fix seams/);
        assert.equal(await fs.readFile(path.join(folder,'build.py'),'utf8'),'# '+current.id);
      }
      const asset=await mockMesh(dir,runId,current.id,partId,stage,95,{quality});
      await agentCommand(dir,runId,'select',asset.id);
    },
    async mirror({run,sourceId,partId,parentId}) {
      const source=await checkpoint(dir,sourceId);
      mirrored.push(sourceId);
      return mockMesh(dir,run,parentId,partId,source.stage,source.score,{mirroredFrom:sourceId});
    }});
  assert.deepEqual(stages.sort(),['p0:clay','p0:coloring','p0:material','p2:coloring','p2:material']);
  assert.deepEqual(mirrored,history.p1.map(r=>r.id));
  assert.equal(batch.parts[1].headId,history.p1.at(-1).id);
  assert.ok(batch.parts.every(p=>p.status==='completed'));
  const join=JSON.parse(await fs.readFile(path.join(dir,'join.json'),'utf8'));
  assert.deepEqual(join.parts.map(p=>p.position),[[2,3,4],[2,3,4],[2,3,4],[-2,3,4]]);
  await fs.stat(path.join(dir,`join-${next.run}.json`));
  await mockMesh(dir,next.run,batch.parts[0].headId,'','assembly',95,{components:join.parts});
  assert.equal((await start()).canResumeParallel(),false);
});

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

test('stepwise 2D stage progression continues in-lane without burning retries and seeds placement.json into join.json',async t=>{
  const {job,dir,record}=await fixture(t,{clayThreshold:70,coloringThreshold:70,materialThreshold:70,maxIterations:2});
  await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const turns={p0:0,p1:0};
  const workers=createStudioWorkers({dir,assertCurrent(){},log(){},async invoke({env,partId,folder}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') return {response:'ok',conversationId:'aud'};
    const run=env.MORPHOGEM_AGENT_RUN;
    const n=++turns[partId];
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
    // Simulate separate turns for part_design -> part_views -> clay -> coloring -> material
    if (n===1) await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
    else if (n===2) {
      await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
      await fs.writeFile(path.join(folder,'placement.json'),JSON.stringify({
        location: partId==='p0' ? [0,0.2,4.2] : [-3.1,0,1.5],
        rotationEulerRad: [0,0,Math.PI/2],
        scale: 1,
      }));
    } else await build(['clay','coloring','material'][n-3],85);
    return {conversationId:partId,response:'ok'};
  }});
  const batch=await job.fanOut(workers.work,()=>{},workers.audited);
  assert.equal(batch.assemble,true);
  assert.deepEqual(turns,{p0:5,p1:5});
  const join=JSON.parse(await fs.readFile(path.join(dir,'join.json'),'utf8'));
  assert.deepEqual(join.parts.find(p=>p.partId==='p0').position,[0,0.2,4.2]);
  assert.deepEqual(join.parts.find(p=>p.partId==='p0').rotation,[0,0,90]);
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
  const states=[];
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
  },state=>states.push({...state.parts.find(p=>p.partId==='p1')}));
  assert.equal(peak,4);
  const running=states.find(p=>p.status==='running' && p.activeStage==='part_design');
  assert.equal(running.headId,base.id);
  assert.ok(Date.parse(running.startedAt)<=Date.parse(running.stageStartedAt));
  const queued=states.find(p=>p.status==='queued' && p.startedAt);
  assert.equal(queued.finishedAt,undefined);
  const done=states.at(-1);
  assert.equal(done.status,'completed');
  assert.equal(done.headId,batch.parts.find(p=>p.partId==='p1').headId);
  assert.ok(Date.parse(done.finishedAt)>=Date.parse(running.stageStartedAt));
  for (const part of [queued,done]) {
    assert.equal(part.startedAt,running.startedAt);
    for (const field of ['activeStage','activeRole','stageStartedAt']) assert.ok(!(field in part));
  }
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
      if(process.env.MORPHOGEM_BLIND_CRITIC==='1') {
        const {execFileSync}=await import('node:child_process');
        const {findVisionPython}=await import('${new URL('../server-blender.mjs',import.meta.url).href}');
        const py=await findVisionPython();
        const code=execFileSync(py,['-c','import sys,numpy as np;from PIL import Image;from atomic_blender_mcp.agent_critic_board import DIGITS;im=np.asarray(Image.open("critic_sheet.png").convert("RGB"));w=im.shape[1];print("".join(str(DIGITS.index(tuple(sum((16>>c) for c in range(5) if int(im[26+r*6+2,w-260+i*40+c*6+2].sum())<200) for r in range(7)))) for i in range(6)))'],{env:{...process.env,PYTHONPATH:'${process.cwd().replaceAll('\\','\\\\')}'},encoding:'utf8'}).trim();
        const reply=JSON.stringify({proof:code,rubric:{shape:9,volume:9,palette:9,placement:9,response:9,relief:9,clean:9},defects:[],summary:'ok'});
        console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'audit',response:reply}}));
        process.exit(0);
      }
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'audit',response:'reviewed'}}));
      process.exit(0);
    }
    if(mode==='no-marker') {
      await log('revise bom');
      await fs.writeFile('bom.json',JSON.stringify({stage:'bom',parts:${JSON.stringify(parts)}.slice(0,2)}));
      await cmd('record','bom.json');
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'worker',response:'BOM revised.'}}));
      process.exit(0);
    }
    if(id){
      if(process.argv.includes('--conversation') && process.argv[process.argv.indexOf('--conversation')+1]!==id)throw Error('worker inherited unrelated session');
      const current=await readSelection(process.cwd());
      if(mode==='resume') await log('seed '+id+' '+current.id);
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
      if(mode==='resume') throw Error('Unexpected whole-model dispatch before fan-out');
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

test('direct goal stops after verified delivery without a completion marker',async t=>{
  const {mgr,active,job,dir,record,events}=await masterFixture(t,'no-marker');
  const bom=await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const result=await mgr.runMasterSession({
    blenderAgent:true,goalMode:true,maxGoalRounds:5,userMessage:'revise BOM',
    refinement:{projectId:active.id,key:job.key,checkpointId:bom.id,fromStage:'bom',throughStage:'bom'},
  });
  assert.equal(result.goalStatus,'completed');
  assert.equal(result.goalRoundsRan,1);
  assert.deepEqual(await events(),['revise bom']);
  assert.notEqual((await readSelection(dir)).id,bom.id);
});

test('master restores shared views from an unaudited root and dispatches verified seeds directly',async t=>{
  const {job,dir,record,run,events,start}=await masterFixture(t,'resume');
  await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const base=await record(job.run,dir,{stage:'whole_views',images:{front:'image.png'}});
  const best=await mockMesh(dir,job.run,base.id,'p0','clay',65);
  await fs.writeFile(path.join(dir,`audit-${best.id}.json`),JSON.stringify({id:best.id,critique:'fix seams'}));
  const pending=await mockMesh(dir,job.run,best.id,'p0','clay',99,{auditRequired:true});
  await agentCommand(dir,job.run,'select',pending.id);
  const next=await start();
  assert.ok(next.canResumeParallel());
  assert.match(next.schedulerPrompt(1,2),/resume each part/);
  assert.equal((await readSelection(dir)).id,pending.id);
  // The mock CLI deliberately saves no new mesh. Both lanes must reach the normal barrier.
  await assert.rejects(run(),/Assembly blocked/);
  assert.equal((await readSelection(dir)).id,base.id);
  const log=await events();
  assert.ok(log.includes('seed p0 '+best.id));
  assert.ok(log.includes('seed p1 '+base.id));
});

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

test('mirrorPlacement reflects XYZ Euler rotations and translations across X, Y and Z axes',()=>{
  assert.deepEqual(mirrorPlacement({position:[3.2,-1.5,2.0],rotation:[10,15,-30],scale:1},'x'),
    {position:[-3.2,-1.5,2.0],rotation:[10,-15,30],scale:1});
  assert.deepEqual(mirrorPlacement({position:[3.2,-1.5,2.0],rotation:[10,15,-30],scale:1.2},'y'),
    {position:[3.2,1.5,2.0],rotation:[-10,15,30],scale:1.2});
  assert.deepEqual(mirrorPlacement({position:[3.2,-1.5,2.0],rotation:[10,15,-30],scale:1},'z'),
    {position:[3.2,-1.5,-2.0],rotation:[-10,-15,-30],scale:1});
});

test('view gate rechecks repairs, caps redraws at two, and keeps the blind clay veto independent',async t=>{
  const {job,dir,record}=await fixture(t,{clayThreshold:85,coloringThreshold:85,materialThreshold:85,maxIterations:2});
  await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const turns={p0:0,p1:0};
  let p0ClayAttempts=0;
  const workers=createStudioWorkers({dir,assertCurrent(){},log(){},async invoke({env,partId,folder,prompt}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') {
      if (partId==='p0' && prompt.includes('(clay)') && p0ClayAttempts===1) {
        return {
          response:'Flat extruded slab missing volumetric barrels.\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":5,"shapePass":false,"rejectedViews":[]} -->',
          conversationId:'aud-veto',
        };
      }
      return {
        response:'Volumetric structure verified.\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8.5,"shapePass":true,"rejectedViews":[]} -->',
        conversationId:'aud-pass',
      };
    }
    const run=env.MORPHOGEM_AGENT_RUN;
    const n=++turns[partId];
    const build=async (stage,score)=>{
      const id=randomUUID(), output=path.join(dir,id), parent=(await readSelection(folder)).id;
      const mesh=Buffer.alloc(80),hash=b=>createHash('sha256').update(b).digest('hex');
      mesh.write('Kaydara FBX Binary  \0'); mesh.writeUInt32LE(7400,23);
      await fs.mkdir(output);
      await fs.writeFile(path.join(output,'model.fbx'),mesh);
      await fs.writeFile(path.join(output,'build.py'),'# mock '+n);
      await fs.writeFile(path.join(output,'receipt.json'),JSON.stringify({id,parent,partId,createdBy:run,stage,score,
        faces:6,sha256:hash(mesh),resources:{'build.py':hash('# mock '+n)}}));
      await agentCommand(dir,run,'select',id);
    };
    if (partId==='p0') {
      if (n===1) await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
      else if (n>=2 && n<=4) {
        if (n>2) {
          assert.match(prompt,/BLUEPRINT PREFLIGHT CONFLICT/);
          assert.ok(prompt.includes('closure_error_pct='+(32.5-n)));
          assert.ok(prompt.includes('repair_views=["top"]'));
          assert.ok(prompt.includes(n===3?'top_oblique_perspective':'orthographic_closure_conflict'));
        }
        const pv=await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
        const gateDir=path.join(dir,'view-gates',pv.id);
        await fs.mkdir(gateDir,{recursive:true});
        await fs.writeFile(path.join(gateDir,'view_gate.json'),JSON.stringify({
          schema_version:1,needs_view_repair:true,repair_views:['top'],closure_error_pct:31.5-n,
          trusted_geometry_views:['front','left'],warnings:[n===2?'top: top_oblique_perspective':'top: orthographic_closure_conflict'],
        }));
      } else if (n===5) {
        assert.ok(prompt.includes('trusted_geometry_views=["front","left"]'));
        p0ClayAttempts++;
        await build('clay',92); // High numeric silhouette score, but blind 3D shape audit will veto it!
      } else if (n===6) {
        p0ClayAttempts++;
        assert.match(prompt,/Blind 3D shape veto/);
        await build('clay',93); // Volumetric repair passes both numeric and blind 3D shape audit!
      } else if (n===7) await build('coloring',90);
      else if (n===8) await build('material',91);
    } else {
      if (n===1) await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
      else if (n===2) await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
      else await build(['clay','coloring','material'][n-3],90);
    }
    return {conversationId:partId,response:'ok'};
  }});
  const batch=await job.fanOut(workers.work,()=>{},workers.audited);
  assert.equal(batch.assemble,true);
  assert.deepEqual(turns,{p0:8,p1:5});
  assert.equal(p0ClayAttempts,2);
});
