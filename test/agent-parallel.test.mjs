import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID,createHash} from 'node:crypto';
import {createNode} from '../public/node-graph.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {createAgySessionManager,createMasterHost,findAgyCliExecutable} from '../server/server-agy-cli.mjs';
import {cliConfig,resolveTracks} from '../server/server-agent-config.mjs';
import {createBlenderRun} from '../server/server-blender-agent.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {writeFixtureCli,fixtureRuntimeOptions} from './agent-export.test.mjs?fixture';
import {observeDelivery} from './agent-refinement.test.mjs?fixture';
import {createRouteRuntime,createWorkerExecutor} from '../server/server-agent-runtime.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {stageRubric,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {readReceipt,verifyJoin} from '../scripts/agent-route.mjs';
import {detectResumableParallelBatch,mirrorPlacement,runParallelParts,runPartPool} from '../scripts/agent-parallel.mjs';
import {beforeBuild,qualityPrompt,readPolicy,requiredAudits,resolveQuality,writeStageAudit} from '../scripts/agent-quality.mjs';
import {createStudioWorkers, formatBuilderRepairNote} from '../scripts/agent-studio-workers.mjs';
import {agentCommand,readSelection,checkpoint} from '../scripts/blender-agent.mjs';
import {decodePngToRgba,encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const png = encodeRgbaPng(8,8,new Uint8Array(256).fill(255));
const parts = Array.from({length:6},(_,i)=>({id:`p${i}`,name:`Part ${i}`,surfaceType:'hard_surface'}));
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
  settings=modelSettings({hardSurfaceColoring:'blender',...settings});
  project.nodeGraph.nodes.push(createNode('agent_settings',0,0,settings));
  await fs.writeFile(projectPath,(await packProject(project)).bytes);
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:5}));
  const start=refinement=>createBlenderRun({projectDir,projectPath,appRoot:process.cwd(),userMessage:'build',assertCurrent(){},refinement});
  const job=await start();
  const dir=job.env.MORPHOGEM_AGENT_DIR;
  const record=async (run,folder,item,image=png)=>{
    await fs.writeFile(path.join(folder,'image.png'),image);
    if (item.stage==='part_views' && image===png) {
      // Only the blank 8x8 fixture lacks a silhouette. Explicit references
      // always go through native analysis, even in a mixed test run.
      const view=await recordArtifact(dir,run,item,{baseDir:folder,parent:(await readSelection(folder)).id});
      await agentCommand(dir,run,'select',view.id);
      return view;
    }
    await fs.writeFile(path.join(folder,'step.json'),JSON.stringify(item));
    return agentCommand(dir,run,'record','step.json');
  };
  return {projectDir,projectPath,job,dir,start,record,settings,active:{id:project.id,path:projectPath,directory:projectDir}};
}

async function mockMesh(dir,run,parent,partId,stage,score,extra={}) {
  const id=randomUUID(), output=path.join(dir,id), script='# '+id;
  const mesh=Buffer.alloc(80),hash=b=>createHash('sha256').update(b).digest('hex');
  mesh.write('Kaydara FBX Binary  \0'); mesh.writeUInt32LE(7400,23);
  const previous=parent && await readReceipt(dir,parent);
  const viewId=previous?.stage==='part_views'?previous.id:previous?.viewId;
  const receipt={id,parent,partId,createdBy:run,stage,score,...(viewId && {viewId}),createdAt:new Date().toISOString(),
    faces:6,sha256:hash(mesh),resources:{'build.py':hash(script)},...extra};
  await fs.mkdir(output);
  if (viewId) {
    const diagnostics=JSON.stringify({details:['front','left'].map(view=>({view,
      metrics:{overall_pct:score,strict_overall_pct:score},clay_gate_pct:score}))});
    receipt.evidenceHashes={'diagnostics.json':hash(diagnostics)};
    await fs.writeFile(path.join(output,'diagnostics.json'),diagnostics);
  }
  await fs.writeFile(path.join(output,'model.fbx'),mesh);
  await fs.writeFile(path.join(output,'build.py'),script);
  await fs.writeFile(path.join(output,'receipt.json'),JSON.stringify(receipt));
  return receipt;
}

// The host owns the pool, per-run policy, retry feedback and branch cursor.
// These in-process mesh fixtures never forward folders or environment to a CLI.
async function runBranches(dir,job,execute,{onState=()=>{},audited,resume,mirror}={}) {
  const spec=job.refinement,draftDir=spec?path.join(dir,'refine-'+job.run):dir;
  const settings=await readPolicy(draftDir,job.run);
  return runParallelParts({dir,draftDir,run:job.run,spec,settings,assertCurrent(){},onState,audited,resume,mirror,execute,
    runTripoStage: ({stage,partId})=>assert.fail(`Unexpected cloud stage in local Blender fixture: ${partId}/${stage}`)});
}
function runStudio(dir,job,workers,onState) {
  return runBranches(dir,job,async ({part:{partId,runId},folder,sequence,feedback})=>{
    const policy=await readPolicy(folder,runId);
    return workers.work({partId,folder,prompt:[sequence[0],qualityPrompt(policy),feedback].join('\n'),
      env:{MORPHOGEM_AGENT_RUN:runId,MORPHOGEM_QUALITY_RUN:runId}});
  },{onState,audited:workers.audited});
}

test('resume only unfinished stages with fresh budgets, then mirror the reused material and join',async t=>{
  const settings=modelSettings({hardSurfaceColoring:'blender',clayThreshold:80,coloringThreshold:80,materialThreshold:80,maxIterations:2,concurrency:3});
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
  await assert.rejects(runStudio(dir,job,workers),/Assembly blocked: p0: .*2\/2.*p2: .*2\/2/);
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
      const asset=await mockMesh(dir,run,(await readSelection(folder)).id,partId,stage,score);
      await agentCommand(dir,run,'select',asset.id);
      return asset;
    };
    if (partId==='p0') {
      await build('clay',n===1 ? 46 : 42);
      await assert.rejects(agentCommand(dir,run,'coloring'),/Quality/);
    } else await build(['clay','coloring','material'][n-1],[75,80,85][n-1]);
    return {conversationId:partId,response:'done'};
  }});
  await assert.rejects(runStudio(dir,job,workers,state=>{batch=state;}),/Assembly blocked: p0: .*2\/2.*best 46/);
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
      const asset=await mockMesh(dir,run,(await readSelection(folder)).id,partId,stage,score);
      await agentCommand(dir,run,'select',asset.id);
      return asset;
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
  const batch=await runStudio(dir,job,workers);
  assert.equal(batch.assemble,true);
  assert.deepEqual(turns,{p0:5,p1:5});
  assert.ok(batch.parts.every(p=>p.status==='completed' && !p.retried));
  assert.equal((await job.fanOut(batch)).phase,'join');
  const join=JSON.parse(await fs.readFile(path.join(dir,'join.json'),'utf8'));
  assert.deepEqual(join.parts.find(p=>p.partId==='p0').position,[0,0.2,4.2]);
  assert.deepEqual(join.parts.find(p=>p.partId==='p0').rotation,[0,0,90]);
  assert.deepEqual(join.parts.find(p=>p.partId==='p1').position,[-3.1,0,1.5]);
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
  const execute=async ({folder,part:{runId,partId}})=>{
    folders.add(folder);
    calls.set(partId,(calls.get(partId)||0)+1);
    peak=Math.max(peak,++active);
    try {
      await sleep(partId==='p0'?90:35);
      if(['p1','p4'].includes(partId) && calls.get(partId)===1) throw Error('temporary');
      assert.equal((await readSelection(folder)).id,base.id);
      const part=parts.find(p=>p.id===partId);
      const r=await record(runId,folder,design(part));
      assert.equal(r.parent,base.id);
    } finally {active--;}
  };
  const batch=await runBranches(dir,replay,execute,{onState:state=>states.push({...state.parts.find(p=>p.partId==='p1')})});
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
  assert.equal(await runBranches(dir,replay,()=>assert.fail('replayed completed stage')),undefined);
  await assert.rejects(fs.stat(path.join(draft,'join.json')),{code:'ENOENT'});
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

// Both planners and builders run as isolated external processes. The host supplies
// only deterministic model replies and mesh fixtures. Receipts are verified on disk.
async function masterFixture(t,mode) {
  const data=await fixture(t,{maxIterations:2});
  const {active,projectDir,dir}=data;
  const planner=path.join(projectDir,'planner.mjs'),builder=path.join(projectDir,'worker.mjs');
  const old=process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(projectDir,'settings.json');
  t.after(()=>{if(old===undefined)delete process.env.MORPHOGEM_SETTINGS_FILE;else process.env.MORPHOGEM_SETTINGS_FILE=old;});
  const refine=mode==='refine';
  await writeFixtureCli(planner,async ({prompt:s,config,call,assert})=>{
    const status=await call('master_status');
    assert.equal(status.state,s.taskState);
    if (s.refinement) assert.deepEqual(s.authorizedStages,['clay']);
    if (!s.planId) {
      await call('master_plan',{intent:'production',goal:'Build parts',wholeViews:'skip',
        bomConfirmation:'auto',target:config.refine?'clay':'final',budget:s.budget.limit,
        ...(s.refinement?{partIds:s.refinement.partIds}:{proposedBom:{parts:config.parts}})});
      return 'Plan ready';
    }
    const d=s.decision;
    if (d?.evidence.phase==='publish') {
      assert.equal(s.gate,null);
      const result=await call('master_verify',{scope:'delivery',checkpointId:d.evidence.candidate.id,
        evidenceDigest:d.evidenceDigest});
      assert.equal(result.published,true);
      return 'Verified delivery';
    }
    if (d?.kind==='BATCH_EXCEPTION') {
      assert.ok(!config.refine);
      assert.equal(d.evidence.heads.length,0);
      if (s.budget.used.jobs===12) return 'Assembly blocked';
    } else assert.equal(d?.kind,'BOM_READY');
    // A failed wave closes its operation. The next decision explicitly grants
    // the remaining lanes, then retries each failed part once.
    const ids=config.parts.map(p=>p.id);
    const group=config.stop?ids:s.budget.used.jobs%6===0?ids.slice(0,4):ids.slice(4);
    await call('master_advance',{planId:s.planId,decisionId:d.decisionId,until:'next_milestone',
      maxJobs:12,partIds:group});
    return 'Advance accepted';
  },{refine,stop:mode==='stop',parts:refine?parts.slice(0,1):parts});
  await writeFixtureCli(builder,async ({prompt,call,assert,relayPid,config})=>{
    const {context}=await call('worker_get_context');
    assert.equal(context.stage,'part_design');
    assert.equal(context.partId,prompt.partId);
    const draft=await call('worker_generate_views',{kind:'part_design',roles:['design'],
      brief:JSON.stringify({pid:process.pid,relayPid})});
    if (config.stop) await new Promise(r=>setTimeout(r,60000));
    return JSON.stringify({role:'builder',jobId:prompt.jobId,outcome:'submitted',draftId:draft.draftId});
  },{builder:true,model:'worker-2',cli:'codex',stop:mode==='stop'});
  await cliConfig('cli-save',{id:'antigravity',path:planner,model:'default-planner'},findAgyCliExecutable);
  await cliConfig('cli-save',{id:'codex',path:builder,model:'base',activate:false},findAgyCliExecutable);
  await cliConfig('cli-routes',{master:{id:'antigravity',model:'planner'},worker:{id:'codex',model:'worker-2'},
    images:['cli:codex']},findAgyCliExecutable);

  const options=fixtureRuntimeOptions(projectDir);
  const events=[],errors=[];
  const sessionMgr={getState:()=>({active})};
  const readState=async taskId=>{
    const root=path.join(projectDir,'work','master');
    const id=taskId??(await fs.readdir(root)).find(name=>/^[0-9a-f-]{36}$/i.test(name));
    return JSON.parse(await fs.readFile(path.join(root,id,'master-state.json'),'utf8'));
  };
  const runtimeFactory=async()=>createRouteRuntime({...(await resolveTracks()).master,role:'scheduler'},options);
  async function produce(job,{signal}) {
    const {taskId,jobId,epoch,partId,stage,sourceId}=job;
    if (refine) {
      events.push({stage,partId,sourceId,refineFrom:job.refineFrom});
      const images=stage==='part_design'?{design:'image.png'}:
        Object.fromEntries(['front','left','right','back'].map(k=>[k,'image.png']));
      if (stage==='final') {
        // Match the worker's private selection. Only publication can change the shared selection.
        const folder=path.join(dir,'refine-'+jobId),source=await readReceipt(dir,sourceId);
        await fs.mkdir(folder);
        await fs.writeFile(path.join(folder,'branch.json'),JSON.stringify({checkpointId:sourceId,partId:'',sequence:[stage]}));
        await fs.writeFile(path.join(folder,'selected.json'),JSON.stringify({id:sourceId,stage:source.stage,partId:source.partId}));
      }
      const {id}=stage==='final'?await agentCommand(dir,jobId,'final'):
        stage==='clay'?await mockMesh(dir,jobId,sourceId,partId,stage,98,{partName:partId}):
        await recordArtifact(dir,jobId,{stage,partId,partName:partId,images},{parent:sourceId});
      const receipt=await readReceipt(dir,id),role=requiredAudits(receipt)[0];
      const review={model:'fixture',track:'cli',board:png,passed:true};
      if (role==='blind_audit') {
        const rubric=Object.fromEntries(stageRubric(stage).keys.map(k=>[k,10]));
        review.verdict=evaluateBlindCriticResponse(stage,'123456',{proof:'123456',rubric,defects:[]});
      }
      const {policyDigest}=await readState(taskId);
      const gateDigest=receipt.viewId?digest([receipt.viewId,null]):null;
      const q=await writeStageAudit(dir,receipt,job.settings,{policyDigest,gateDigest,reviews:{[role]:review}});
      assert.equal(q.passed,true);
      return {ok:true,head:{id}};
    }
    const route=(await resolveTracks()).worker;
    const rt=await createRouteRuntime({...route,role:'builder',job},options);
    const w=createWorkerExecutor(job,{produce:async (ticket,{brief})=>{
      // The CLI gets a valid submission reply, but no actual checkpoint exists.
      // The backend must reject it before issuing a new production lease.
      const id=randomUUID();
      events.push({partId,jobId,stage,route,...JSON.parse(brief)});
      return {id,stage,partId,digest:digest(id)};
    }});
    const turn={role:'builder',taskId,epoch,turnId:randomUUID(),job,tools:w.tools,
      messages:[{role:'user',content:[{type:'text',text:JSON.stringify({jobId,partId})}]}]};
    try {
      for await (const e of rt.run(turn,signal)) {
        if (e.type==='tool_call') {
          const {result,blocks}=await w.execute(e,signal);
          await rt.respond(turn.turnId,e.callId,result,blocks);
        }
        if (e.type==='end') return w.finish(e.result);
      }
      throw Error('Builder did not complete');
    } finally { await rt.close(); }
  }
  const masterOptions={runtimeFactory,modelUpperBound:()=>({tokens:256,costMicros:0}),review:{invoke:()=>assert.fail('Unexpected review')},executors:{
    async produce(...args) {
      try {return await produce(...args);}
      catch(e) {if (!args[1].signal.aborted) errors.push(e.message); throw e;}
    },
  }};
  if (refine) {
    await fs.writeFile(path.join(dir,'image.png'),png);
    const host=createMasterHost({sessionMgr,options:masterOptions});
    t.after(()=>host.close());
    return {...data,host,events,errors};
  }
  const mgr=createAgySessionManager({sessionMgr,masterOptions});
  t.after(()=>mgr.close());
  const run=()=>mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:8,userMessage:'build'});
  return {...data,mgr,run,readState,events,errors};
}

test('direct goal stops after verified single-stage refinement without a completion marker',async t=>{
  const {active,dir,projectPath,host,events,errors}=await masterFixture(t,'refine');
  async function deliver(task,refinement=false) {
    const before=await fs.readFile(projectPath);
    const turns=[];
    const start=()=>host.start(task,{maxTurns:5,onTurn:e=>turns.push(e.result?.text)});
    const s=await start();
    if (!refinement) {
      assert.deepEqual(turns,['Plan ready']);
      assert.equal(s.state,'COMPLETED',JSON.stringify([errors,s.pendingReasons]));
      assert.equal(s.userGate,null);
      assert.equal(s.heads[s.selected.p0].stage,'clay');
      assert.equal(s.plan.requireFinal,true);
      assert.equal(s.audits[s.bindings['root:final']],'passed');
      assert.equal(s.meter.limit.maxTripoCalls,0);
      assert.equal(s.published.digest,createHash('sha256').update(await fs.readFile(projectPath)).digest('hex'));
      return s.selected.p0;
    }
    assert.equal(s.state,'WAITING_USER',JSON.stringify([turns,errors,s.pendingReasons]));
    assert.deepEqual(await fs.readFile(projectPath),before);
    const {gateId,decisionId,evidenceDigest,kind}=s.userGate;
    assert.equal(kind,'delivery');
    const candidate=s.pendingDecision.evidence.candidate;
    assert.equal(candidate.stage,'clay');
    await host.submit(active,{type:'UserDecision',taskId:task.taskId,revision:s.revision,
      gateId,decisionId,evidenceDigest,scope:kind,option:'approve'});
    turns.length=0;
    const settled=await start();
    assert.deepEqual(turns,['Verified delivery']);
    assert.equal(settled.state,'COMPLETED');
    assert.equal(settled.published.digest,createHash('sha256').update(await fs.readFile(projectPath)).digest('hex'));
    assert.equal(settled.selected.p0,candidate.id);
    return candidate.id;
  }
  const {task}=await host.submit(active,{type:'UserMessageReceived',message:'Build clay'});
  const original=await deliver(task);
  assert.deepEqual(events.map(e=>e.stage),['part_design','part_views','clay','final']);
  const selected=await fs.readFile(path.join(dir,'selected.json'));
  const spec={partId:'p0',checkpointId:original,sequence:['clay']};
  const {task:fork}=await host.refine(active,spec,'Revise clay','en');
  assert.notEqual(fork.taskId,task.taskId);
  assert.equal((await fork.controller.ledger.state()).meter.limit.maxTripoCalls,0);
  const revised=await deliver(fork,true);
  assert.notEqual(revised,original);
  assert.deepEqual(events.slice(4),[{stage:'clay',partId:'p0',sourceId:events[2].sourceId,refineFrom:original}]);
  assert.deepEqual(await fs.readFile(path.join(dir,'selected.json')),selected);
  assert.equal((await task.controller.ledger.state()).selected.p0,original);
  assert.deepEqual(errors,[]);
});

test('resume restores shared views from an unaudited root and dispatches only verified seeds',async t=>{
  const {job,dir,record,start,settings}=await fixture(t);
  await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const base=await record(job.run,dir,{stage:'whole_views',images:{front:'image.png'}});
  const best=await mockMesh(dir,job.run,base.id,'p0','clay',65);
  await fs.writeFile(path.join(dir,`audit-${best.id}.json`),JSON.stringify({id:best.id,critique:'fix seams'}));
  const pending=await mockMesh(dir,job.run,best.id,'p0','clay',99,{auditRequired:true});
  await agentCommand(dir,job.run,'select',pending.id);
  const next=await start();
  assert.ok(next.canResumeParallel());
  const resume=await detectResumableParallelBatch(dir,settings);
  assert.equal(resume.base.id,base.id);
  assert.equal(resume.plans.get('p0').seed.id,best.id);
  assert.match(resume.plans.get('p0').feedback,/fix seams/);
  assert.equal((await readSelection(dir)).id,pending.id);
  const seeds=[];
  await assert.rejects(runBranches(dir,next,async ({part,current,sequence})=>{
    seeds.push([part.partId,current.id,sequence[0]]);
  },{resume}),/Assembly blocked/);
  assert.equal((await readSelection(dir)).id,base.id);
  assert.deepEqual(seeds.sort(),[['p0',best.id,'clay'],['p0',best.id,'clay'],
    ['p1',base.id,'part_design'],['p1',base.id,'part_design']]);
  await assert.rejects(fs.stat(path.join(dir,'join.json')),{code:'ENOENT'});
});

async function blockedBatch(f) {
  const before=await fs.readFile(f.projectPath);
  const result=await f.run();
  const s=await f.readState();
  assert.deepEqual(f.errors,[]);
  assert.equal(result.session.lastResponse,'Assembly blocked');
  assert.equal(s.pendingDecision?.kind,'BATCH_EXCEPTION');
  assert.equal(s.state,'DECISION');
  assert.deepEqual(s.bindings,{});
  assert.equal(s.heads[s.activeBomId].stage,'bom');
  assert.ok(!s.published && !s.activeOperationId);
  // The host queues all six parts on automatic start. The first failure
  // leaves two queued entries untouched until the planner reassigns them.
  const planned=Object.values(s.operations).flatMap(op=>op.jobs);
  const jobs=planned.filter(j=>j.status!=='queued');
  assert.equal(planned.length-jobs.length,2);
  assert.equal(s.meter.used.jobs,12);
  assert.equal(jobs.length,12);
  assert.ok(jobs.every(j=>j.status==='failed' && j.stage==='part_design' && !j.headId));
  assert.equal(new Set(f.events.map(e=>e.jobId)).size,12);
  assert.deepEqual(f.events.map(e=>e.partId).sort(),parts.flatMap(p=>[p.id,p.id]));
  assert.deepEqual(await fs.readFile(f.projectPath),before);
  for (const file of ['selected.json','join.json']) await assert.rejects(fs.stat(path.join(f.dir,file)),{code:'ENOENT'});
  return (await f.mgr.getSessionsSnapshot()).master;
}

test('CLI success without a verified branch cannot trigger assembly or replace master chat',async t=>{
  const master=await blockedBatch(await masterFixture(t,'missing'));
  assert.equal(master.conversationId,'');
  assert.equal(master.lastResponse,'Assembly blocked');
  assert.doesNotMatch(JSON.stringify(master.logs),/draftId|worker_generate_views/);
});

test('unified routing isolates Codex part workers from the agy planner and sends the selected model',async t=>{
  const f=await masterFixture(t,'missing');
  const master=await blockedBatch(f);
  assert.ok(f.events.every(e=>e.route.id==='codex' && e.route.model==='worker-2'));
  assert.equal(master.lastCli,'antigravity');
  assert.equal(master.lastModel,'planner');
  assert.equal(master.conversationId,'');
});

test('stop kills all active part CLIs and leaves queued branches untouched',async t=>{
  const {mgr,run,events,errors,readState}=await masterFixture(t,'stop');
  const result=run().then(value=>({value}),error=>({error}));
  for (let i=0;i<300 && events.length<4 && (i<5 || mgr.isRunning());i++) await sleep(50);
  const alive=pid=>{try {process.kill(pid,0);return true;} catch(e) {if(e.code==='ESRCH')return false;throw e;}};
  const pids=events.flatMap(e=>[e.pid,e.relayPid]);
  const running=pids.filter(alive);
  const stopped=await mgr.stopActiveRun();
  const {error,value}=await result;
  assert.equal(error?.code,'AGY_ABORTED',JSON.stringify([value?.session.lastResponse,errors,error?.message]));
  assert.equal(stopped.stoppedMaster,true);
  assert.deepEqual(errors,[]);
  assert.equal(events.length,4);
  assert.equal(new Set(running).size,8);
  assert.deepEqual(pids.filter(alive),[]);
  const s=await readState();
  assert.equal(s.state,'PAUSED');
  assert.equal(s.pauseMode,'cancel');
  const [op]=Object.values(s.operations);
  assert.deepEqual(op.jobs.map(j=>j.status),['cancelled','cancelled','cancelled','cancelled','queued','queued']);
  assert.equal(s.meter.used.parallel,0);
  assert.equal(s.meter.used.jobs,4);
  assert.equal(mgr.isRunning(),false);
});

test('project build queue cancels waiting tasks, rejects changed inputs and releases after failures',{timeout:10000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-build-queue-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const workspaces=await Promise.all(['a','b'].map(async id=>{
    const dir=path.join(root,'work','blender-agent',id);
    await fs.mkdir(dir,{recursive:true});
    return dir;
  }));
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const enqueue=(dir,host)=>agentCommand(dir,'test','build','invalid',undefined,host);
  const first=assert.rejects(enqueue(workspaces[0],{async assertCurrent(){
    entered.resolve();
    await release.promise;
    throw Error('first failed');
  }}),/first failed/);
  await entered.promise;
  try {
    const controller=new AbortController();
    const cancelled=assert.rejects(enqueue(workspaces[1],{signal:controller.signal}),{name:'AbortError'});
    const stale=assert.rejects(enqueue(workspaces[1]),{code:'STALE_EPOCH'});
    await new Promise(resolve=>setImmediate(resolve));
    await fs.writeFile(path.join(workspaces[1],'build.py'),'# changed after queueing');
    controller.abort();
    await cancelled;
    release.resolve();
    await Promise.all([first,stale]);
  } finally { release.resolve(); }
  await assert.rejects(enqueue(workspaces[0]),/Invalid build stage/);
});

for (const clay of [false,true]) test(clay?'real Blender: two clay-only pipelines join and publish without paint':
  'real Blender: two concurrent part pipelines join once and publish one final asset',{skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  // This offline builder has a flat swatch and no material repair provider.
  // Exercise a project-specific target and recheck the same evidence at the default.
  const {job,record,dir,projectPath,settings}=await fixture(t,{parts:2,
    ...clay?{deliveryMode:'assembled_clay',clayThreshold:90}:{materialThreshold:75}});
  const materials=new Map();
  const {findVisionLauncher}=await import('../server/server-blender.mjs');
  const {python,bootstrap}=await findVisionLauncher();
  // A unit cube projects to the same square on every orthographic axis.
  // Unlike the blank unit-test PNG, this has a measurable silhouette and color.
  const rgba=new Uint8Array(256*256*4).fill(255);
  for (let y=32;y<224;y++) for (let x=32;x<224;x++) rgba.set([104,136,168,255],4*(y*256+x));
  const reference=encodeRgbaPng(256,256,rgba);
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const readProof=async folder=>{
    const script=[
      bootstrap,
      'sys.path.append('+JSON.stringify(process.cwd())+')',
      'from atomic_blender_mcp.agent_critic_board import DIGITS',
      'from PIL import Image',
      'im=numpy.asarray(Image.open(sys.argv[1]).convert("RGB"))',
      'w=im.shape[1]',
      'def row(i,r):',
      '    return sum(16>>c for c in range(5) if int(im[26+r*6+2,w-260+i*40+c*6+2].sum())<200)',
      'print("".join(str(DIGITS.index(tuple(row(i,r) for r in range(7)))) for i in range(6)))',
    ].join('\n');
    const {stdout}=await promisify(execFile)(python,['-I','-S','-B','-c',script,path.join(folder,'critic_sheet.png')],{windowsHide:true});
    return stdout.trim();
  };
  const order=[];
  await record(job.run,dir,{stage:'bom',parts:parts.slice(0,2)});
  const workers=createStudioWorkers({dir,assertCurrent(){},log:text=>t.diagnostic(String(text)),async invoke({env,partId,folder,convId}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') {
      assert.equal(convId,'');
      if (!env.MORPHOGEM_BLIND_CRITIC) return {response:'reviewed'};
      const code=await readProof(folder);
      return {response:JSON.stringify({proof:code,rubric:{shape:9,volume:9,palette:9,placement:9,response:9,relief:9,clean:9},defects:[],summary:'ok'})};
    }
    const run=env.MORPHOGEM_AGENT_RUN;
    const current=await readSelection(folder);
    if (current.stage==='material') {
      // This deterministic builder has no material-repair recipe. Preserve
      // the failed gate instead of mistakenly starting over at part_design.
      const {versions}=await agentCommand(dir,run,'status');
      const selected=versions.find(v=>v.id===current.id);
      const policy=await readPolicy(folder,run);
      assert.fail(`${partId}: material revision required. Effective score ${selected?.score ?? 'unscored'}/100, `+
        `script ${selected?.scriptScore ?? selected?.score ?? 'unscored'}, target ${policy.materialThreshold}.`);
    }
    if (clay) assert.notEqual(current.stage,'clay','clay-only parts must stop after their clay review');
    if (current.stage==='clay') await agentCommand(dir,run,'coloring',undefined,undefined,{
      generateImage:async()=>{throw Error('Offline fixture: no image provider');}
    });
    else if (current.stage==='coloring') {
      assert.equal((await readPolicy(folder,run)).materialThreshold,settings.materialThreshold);
      const material=await agentCommand(dir,run,'material');
      materials.set(partId,material.id);
      order.push('end');
    } else {
      order.push('start');
      await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}},reference);
      await record(run,folder,{stage:'part_views',partId,partName:partId,
        images:{front:'image.png',back:'image.png',left:'image.png',right:'image.png',top:'image.png'}},reference);
      await fs.writeFile(path.join(folder,'build.py'),'bpy.ops.mesh.primitive_cube_add(size=1,location=(0,0,0.5))');
      await agentCommand(dir,run,'build','clay',partId);
      if (clay) order.push('end');
    }
    return {response:'built',conversationId:partId};
  }});
  const batch=await runStudio(dir,job,workers);
  assert.equal(materials.size,clay?0:2);
  for (const id of materials.values()) {
    const receipt=await readReceipt(dir,id);
    const size=Number(process.env.MORPHOGEM_AUDIT_RESOLUTION || 1024);
    const pixels=createHash('sha256');
    for (const view of ['front','iso','iso_back','underside','back','left','right','top']) {
      const png=await fs.readFile(path.join(dir,id,`render_${view}.png`));
      const {width,height,rgba}=decodePngToRgba(png);
      assert.deepEqual([width,height],[size,size],view);
      assert.equal(png[25],6,'Expected an RGBA PNG');
      assert.ok(rgba.some((value,i)=>i%4===3 && value===0),`Opaque material background: ${view}`);
      assert.ok(rgba.some((value,i)=>i%4===3 && value>0),`Empty material view: ${view}`);
      pixels.update(rgba);
    }
    t.diagnostic(`${receipt.partId} · 8 material views · ${size}² RGBA SHA-256 ${pixels.digest('hex')}`);
    const configured=await resolveQuality(dir,receipt,settings);
    const standard=await resolveQuality(dir,receipt,modelSettings());
    assert.equal(configured.target,75);
    assert.ok(configured.passed && configured.effectiveScore>=75);
    assert.equal(standard.target,90);
    assert.equal(standard.scriptScore,configured.scriptScore);
    assert.equal(standard.corruptAudit,false);
    if (standard.effectiveScore<90) assert.equal(standard.passed,false);
    t.diagnostic(`Material ${configured.effectiveScore}/100 · project 75: ${configured.passed} · default 90: ${standard.passed}`);
  }
  const join=JSON.parse(await fs.readFile(path.join(dir,'join.json'),'utf8'));
  join.parts[1].position=[1,0,0];
  assert.equal((await job.fanOut(batch,join.parts)).phase,'join');
  order.push('join');
  await fs.writeFile(path.join(dir,'join.json'),JSON.stringify(join));
  await agentCommand(dir,job.run,'assemble','join.json');
  await agentCommand(dir,job.run,'final');
  const delivery=await observeDelivery(job,projectPath);
  await delivery.publish();
  assert.deepEqual(order,['start','start','end','end','join']);
  const final=await checkpoint(dir,(await readSelection(dir)).id);
  assert.equal(final.stage,'final');assert.equal(final.components.length,2);
  const assembly=await checkpoint(dir,final.parent);
  assert.deepEqual(assembly.parents,final.components.map(c=>c.id));
  if (clay) for (const id of assembly.parents) {
    const r=await readReceipt(dir,id);
    assert.equal(r.stage,'clay');
    const q=await resolveQuality(dir,r,settings);
    assert.equal(q.target,90);
    assert.ok(q.passed && q.effectiveScore>=90);
  }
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
  const clay=[];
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
      const asset=await mockMesh(dir,run,(await readSelection(folder)).id,partId,stage,score);
      await agentCommand(dir,run,'select',asset.id);
      return asset;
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
          schema_version:1,views:{front:{geometry:'trusted'},left:{geometry:'trusted'},top:{geometry:'rejected'}},
          needs_view_repair:true,repair_views:['top'],closure_error_pct:31.5-n,
          trusted_geometry_views:['front','left'],warnings:[n===2?'top: top_oblique_perspective':'top: orthographic_closure_conflict'],
        }));
      } else if (n===5) {
        assert.ok(prompt.includes('trusted_geometry_views=["front","left"]'));
        p0ClayAttempts++;
        clay.push(await build('clay',92)); // High numeric silhouette score, but blind 3D shape audit will veto it!
      } else if (n===6) {
        p0ClayAttempts++;
        assert.match(prompt,/Blind 3D shape veto/);
        clay.push(await build('clay',93)); // Volumetric repair passes both numeric and blind 3D shape audit!
      } else if (n===7) await build('coloring',90);
      else if (n===8) await build('material',91);
    } else {
      if (n===1) await record(run,folder,{stage:'part_design',partId,partName:partId,images:{design:'image.png'}});
      else if (n===2) await record(run,folder,{stage:'part_views',partId,partName:partId,images:{front:'image.png'}});
      else await build(['clay','coloring','material'][n-3],90);
    }
    return {conversationId:partId,response:'ok'};
  }});
  const batch=await runStudio(dir,job,workers);
  assert.equal(batch.assemble,true);
  assert.deepEqual(turns,{p0:8,p1:5});
  assert.equal(p0ClayAttempts,2);
  assert.equal(batch.parts.find(p=>p.partId==='p0').viewRepairCount,2);
  const vetoes=await Promise.all(clay.map(r=>fs.readFile(path.join(dir,'audit-'+r.id+'.json'),'utf8').then(JSON.parse)));
  assert.deepEqual(vetoes.map(a=>a.shapeVeto),[true,false]);
  assert.equal((await job.fanOut(batch)).phase,'join');
});
