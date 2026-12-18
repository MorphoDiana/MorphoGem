import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {getNode,frontSignature,frontPhase,registerGraphDocument,getViewKeysForNode,nodeInputStamp} from '../public/node-graph.mjs';
import {styleFields,evaluateStyle} from '../public/style-policy.mjs';
import {schedulerSettings} from '../public/scheduler-settings.mjs';
import {createAgySessionManager,findAgyCliExecutable} from '../server-agy-cli.mjs';
import {runViewWaves} from '../scripts/view-waves.mjs';
import {boundedTasks,capacityController,resourceGate} from '../scripts/task-pool.mjs';
import {exportInputsForProject} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

function png(w=60,h=60) {
  const bytes=new Uint8Array(96*96*4);
  for (let x=48-w/2;x<48+w/2;x++) for(let y=48-h/2;y<48+h/2;y++) bytes.set([50,92,171,255],4*(y*96+x));
  return encodeRgbaPng(96,96,bytes);
}

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-wave-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'project.mgem');
  const p=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map(),graph=p.nodeGraph;
  const whole=graph.nodes.find(n=>n.type==='balance_views');
  const art=await registerGraphDocument(p,files,'source.png',png());
  graph.nodes.find(n=>n.type==='source_image').data.image=art;
  whole.params.resolution=96;
  whole.data.views.front=art;
  const style=evaluateStyle(['front'],{front:Object.fromEntries(styleFields.map(k=>[k,98]))});
  whole.data.frontAudit={signature:frontSignature(graph,whole),passed:true,style};
  const original=Buffer.from((await packProject(p,files)).bytes);
  await fs.writeFile(file,original);
  const manifest=await exportInputsForProject(file,path.join(dir,'work','graph_inputs'));
  const events=[];
  const opts={projectPath:file,projectDir:dir,graph,manifest,ids:[whole.id],original,stage:'views',model:'mock',task:'preserve colors',
    limits:schedulerSettings(),imageLimit:3,assertCurrent:()=>{},progress:line=>events.push(line)};
  const active={path:file,id:p.id,directory:dir};
  return {dir,file,p,graph,files,whole,art,events,opts,active};
}

async function mockSettings(t,dir,config,source) {
  const cli=path.join(dir,'mock-agy.mjs'), configFile=path.join(dir,'settings.json');
  await fs.writeFile(cli,source);
  await fs.writeFile(configFile,JSON.stringify(config));
  const env={MORPHOGEM_AGY_CLI:cli,MORPHOGEM_SETTINGS_FILE:configFile};
  const prev=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{for(const [k,v] of Object.entries(prev)) {if (v===undefined) delete process.env[k];else process.env[k]=v;}});
  assert.equal(await findAgyCliExecutable(),cli);
}

test('three image slots: left/top precede other angles, immutable source, one project commit',async t=>{
  const {file,opts,whole,events}=await fixture(t);
  const finished=new Set(),dirs=new Set();
  const out=await runViewWaves({...opts,dispatchId:'wave1',render:async ({dir,angle,prompt,output})=>{
    assert.ok(!dirs.has(dir));dirs.add(dir);
    assert.ok(!prompt.includes(file));
    assert.deepEqual(await fs.readFile(file),opts.original);
    if (['right','bottom','back'].includes(angle)) {
      assert.ok(finished.has('left') && finished.has('top'));
      assert.match(prompt,/侧面基准/);
      assert.match(prompt,/顶面基准/);
    }
    await wait(30);
    await fs.writeFile(output,png());finished.add(angle);
    return {conversationId:angle,response:'ok'};
  }});
  assert.equal(out.peak,3);assert.equal(out.count,5);assert.equal(out.sessionIds.length,5);
  assert.ok(events.some(x=>x.includes('几何预检')));
  const {project}=await unpackProject(await fs.readFile(file));
  const n=getNode(project.nodeGraph,whole.id);
  assert.equal(frontPhase(project.nodeGraph,n),'locked');
  assert.ok(getViewKeysForNode(n).every(k=>n.data.views[k]?.sha256));
});

test('geometry disagreement stops before downstream work; stale files and partial batches are never published',async t=>{
  const {file,opts}=await fixture(t);const angles=[];
  await assert.rejects(runViewWaves({...opts,dispatchId:'bad',render:async({angle,output})=>{
    angles.push(angle); await fs.writeFile(output,angle==='top'?png(20,80):png());
  }}),/几何预检/);
  assert.deepEqual(angles.sort(),['left','top']);assert.deepEqual(await fs.readFile(file),opts.original);
  await assert.rejects(runViewWaves({...opts,dispatchId:'edit',render:async({angle,output})=>{
    if(angle==='back') await fs.writeFile(file,'newer');await fs.writeFile(output,png());
  }}),/Project changed/);
  assert.equal(await fs.readFile(file,'utf8'),'newer');
});

test('503 preserves finished angles, resumes only missing work and never consumes another model or prompt cache',async t=>{
  const {opts,file}=await fixture(t);
  const calls=[];
  const first=async({angle,output})=>{
    calls.push(angle); if (angle==='top') return {response:'MORPHOGEM_IMAGE_HTTP_503'};
    await fs.writeFile(output,png());return {response:'ok'};
  };
  await assert.rejects(runViewWaves({...opts,dispatchId:'partial',render:first}),{code:'IMAGE_CAPACITY',hadOutput:true});
  assert.deepEqual(await fs.readFile(file),opts.original);
  const result=await runViewWaves({...opts,dispatchId:'resumed',render:async({angle,output})=>{calls.push(angle);await fs.writeFile(output,png());}});
  assert.equal(result.reused,1);assert.equal(calls.filter(k=>k==='left').length,1);
  assert.equal(calls.filter(k=>k==='top').length,2);
});

test('one stuck left angle does not hold the other part behind the wave barrier; resume requests only the remaining four',async t=>{
  const {file,graph,p,files,art,whole,opts,dir}=await fixture(t);
  whole.params.enableViewsAudit=false;
  whole.data.confirmed=true;
  for (const k of getViewKeysForNode(whole)) whole.data.views[k]=art;
  for (const n of graph.nodes.filter(n=>n.type==='part_design')) {
    n.data.image=art;n.data.confirmed=true;n.params.enableSplitAudit=false;
  }
  const nodes=graph.nodes.filter(n=>n.type==='part_views').slice(0,2);
  for (const n of nodes) {n.params.resolution=96;n.params.viewCount=6;}
  const ids=nodes.map(n=>n.id);
  const original=Buffer.from((await packProject(p,files)).bytes);
  await fs.writeFile(file,original);
  const manifest=await exportInputsForProject(file,path.join(dir,'work','graph_inputs'));
  const options={...opts,original,manifest,ids,imageLimit:2};
  const attempts=[];let release;
  const barrier=new Promise(resolve=>{release=resolve;});
  const run=runViewWaves({...options,dispatchId:'delayed',render:async({id,angle,output})=>{
    attempts.push([id,angle]);
    if(id===ids[0] && angle==='left') {
      await barrier;
      throw Object.assign(Error('timeout'),{code:'IMAGE_STALLED'});
    }
    await fs.writeFile(output,png());
    if(id===ids[1] && angle==='bottom') release();
  }});
  const timer=setTimeout(release,5000);
  try {await assert.rejects(run,err=>err.code==='IMAGE_STALLED' && err.message.includes('8/12') && err.target===`${ids[0]}/left`);}
  finally {clearTimeout(timer);}
  assert.ok(attempts.some(([id,angle])=>id===ids[1] && angle==='back'));
  assert.ok(!attempts.some(([id,angle])=>id===ids[0] && ['back','right','bottom'].includes(angle)));
  assert.deepEqual(await fs.readFile(file),original);
  const calls=[];
  const result=await runViewWaves({...options,dispatchId:'resume',render:async({id,angle,output})=>{
    assert.equal(id,ids[0]);calls.push(angle);await fs.writeFile(output,png());
  }});
  assert.equal(result.reused,8);
  assert.deepEqual(calls.sort(),['back','bottom','left','right']);
});

test('adaptive limits expire, disabled scheduling stays serial, cancellation drains all in-flight jobs', async()=>{
  let now=1;
  const cap=capacityController(()=>now), limits=schedulerSettings({scheduler:{image:5}});
  assert.equal(cap.reduce(limits),2);assert.equal(cap.reduce(limits),1);
  assert.equal(cap.limit({...limits,adaptive:false}),5);
  now+=900001;assert.equal(cap.limit(limits),5);assert.equal(cap.limit({...limits,enabled:false}),1);
  const jobs=[];let stopped=false;
  await assert.rejects(boundedTasks([1,2,3,4],2,async n=>{jobs.push(n);await wait(n*5);stopped=true;},()=>{if(stopped)throw Error('cancel');}),/cancel/);
  assert.deepEqual(jobs,[1,2]);
});

test('real session manager starts five isolated mock CLIs; 503 halves the next limit and resume reuses left',async t=>{
  const {dir,file,active,opts,whole}=await fixture(t);
  const marker=path.join(dir,'once');
  await mockSettings(t,dir,{scheduler:{image:2}},`import fs from 'node:fs/promises';
    let text='';for await(const chunk of process.stdin)text+=chunk;
    const angle=process.env.MORPHOGEM_IMAGE_ANGLE;
    if(!angle || process.argv.includes('--conversation') || !JSON.parse(text).message.content.includes('candidate.png'))process.exit(2);
    let response='ok';
    if(angle==='top' && !(await fs.stat(${JSON.stringify(marker)}).catch(()=>null))){
      await fs.writeFile(${JSON.stringify(marker)},'1');response='MORPHOGEM_IMAGE_HTTP_503';
    }else await fs.copyFile('input_1.png','candidate.png');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'child-'+angle,response}}));`);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})}});t.after(()=>mgr.close());
  const run=(userMessage='')=>mgr.runStageSession({stage:'views',targetNodeIds:[whole.id],userMessage});
  await assert.rejects(run('exact original task'),{code:'IMAGE_CAPACITY'});
  assert.deepEqual(await fs.readFile(file),opts.original);
  await run();
  const dispatch=(await mgr.getSessionsSnapshot()).dispatches.at(-1);
  assert.equal(dispatch.taskBrief,'exact original task');
  assert.equal(dispatch.resumedFrom,(await mgr.getSessionsSnapshot()).dispatches.at(-2).id);
  assert.equal(dispatch.batch.limit,1);assert.equal(dispatch.batch.peak,1);assert.equal(dispatch.batch.reused,1);
  assert.equal(dispatch.batch.sessionIds.length,4);
});

test('two isolated clay workers: actual CLI registration, mock FBX geometry',async t=>{
  const {dir,file,active,p,graph,files,art}=await fixture(t);
  const models=graph.nodes.filter(n=>n.type==='blender_model');
  for(const pv of graph.nodes.filter(n=>n.type==='part_views')) {
    pv.data.confirmed=true;
    for (const k of getViewKeysForNode(pv)) pv.data.views[k]=art;
  }
  await fs.writeFile(file,(await packProject(p,files)).bytes);
  const cli=fileURLToPath(new URL('../scripts/node-graph-cli.mjs',import.meta.url));
  await mockSettings(t,dir,{scheduler:{blender:2}},`import fs from 'node:fs/promises';import {execFileSync} from 'node:child_process';
    let text='';for await(const chunk of process.stdin)text+=chunk;
    const prompt=JSON.parse(text).message.content;
    const id=prompt.match(/"nodeId": "(blender_model_[a-z0-9]+)"/)[1];
    const bytes=Buffer.alloc(128);bytes.write('Kaydara FBX Binary  ');bytes.write(id,64);
    await fs.writeFile('new.fbx',bytes);
    await fs.writeFile('work/'+id+'_clay_build.py','# isolated '+id);
    await fs.writeFile('cfg.json',JSON.stringify({input:'branch.mgem',nodes:[{nodeId:id,stage:'clay',fbx:'new.fbx'}]}));
    execFileSync(process.execPath,[${JSON.stringify(cli)},'register-blender-stage','cfg.json','branch.mgem'],{env:{...process.env,MORPHOGEM_NO_BLENDER:'1'}});
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:id,response:'mesh'}}));`);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})}});t.after(()=>mgr.close());
  await mgr.runStageSession({stage:'clay',targetNodeIds:models.map(n=>n.id)});
  const saved=await unpackProject(await fs.readFile(file));
  for (const {id} of models) {
    assert.ok(saved.project.placements[id]);
    const mesh=getNode(saved.project.nodeGraph,id).data.candidates[0];
    assert.ok(Buffer.from(saved.files.get(mesh.path)).includes(id));
    assert.equal(await fs.readFile(path.join(dir,'work',id+'_clay_build.py'),'utf8'),'# isolated '+id);
  }
});

test('independent CPU, visual and Blender slots release on failure',async()=>{
  for (const limit of [1,2,4]) {
    const gate=resourceGate(limit);let active=0,peak=0;
    const outputs=await Promise.allSettled(Array.from({length:7},(_,i)=>gate(async()=>{
      peak=Math.max(peak,++active);
      await wait(10);active--;
      if(i===0)throw Error('test failure');
    })));
    assert.equal(peak,limit);assert.equal(outputs.filter(x=>x.status==='fulfilled').length,6);
  }
});

test('manager merges independent part images and real scoring CLI reports in one archive per stage',async t=>{
  const {dir,file,active,p,graph,whole,files,art}=await fixture(t);
  for(const k of getViewKeysForNode(whole)) whole.data.views[k]=art;
  whole.params.enableViewsAudit=false;whole.data.frontAudit=null;whole.data.confirmed=true;
  const bom=graph.nodes.find(n=>n.type==='auto_split');bom.data.completedStamp=nodeInputStamp(graph,bom.id);
  const parts=graph.nodes.filter(n=>n.type==='part_design');
  for (const n of parts) n.params.resolution=96;
  await fs.writeFile(file,(await packProject(p,files)).bytes);
  const cli=fileURLToPath(new URL('../scripts/node-graph-cli.mjs',import.meta.url));
  await mockSettings(t,dir,{scheduler:{audit:2,image:2}},`import fs from 'node:fs/promises';import {execFileSync} from 'node:child_process';
    let text=''; for await(const chunk of process.stdin)text+=chunk;
    const prompt=JSON.parse(text).message.content;
    if(prompt.includes('Master Studio AI Orchestrator')) {
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'master',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}}));process.exit(0);
    } else if(process.env.MORPHOGEM_IMAGE_ANGLE==='design'){await fs.copyFile('input_1.png','candidate.png');}
    else {
      const id=prompt.match(/write-split-audit "[^"]+" "([^"]+)"/)[1];
      const board='work/split_audit_'+id+'/'+id+'_split_audit_board.png';
      const audit={dimensionScores:{anti_hallucination:98,topology_layout:98,proportion_silhouette:98,assembly_isolation:98,style_albedo:98}};
      await fs.writeFile('review.json',JSON.stringify(audit));
      execFileSync(process.execPath,[${JSON.stringify(cli)},'write-split-audit','branch.mgem',id,'review.json','--board',board]);
    }
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'mock',response:'ok'}}));`);
  const sessionMgr={getState:()=>({active})};
  const mgr=createAgySessionManager({sessionMgr});t.after(()=>mgr.close());
  const ids=parts.map(n=>n.id);assert.ok(ids.length>=2);
  sessionMgr.syncActiveFromDiskIfChanged=async()=>{
    delete sessionMgr.syncActiveFromDiskIfChanged;
    const result=await mgr.runStageSession({stage:'split',targetNodeIds:ids,dispatchedBy:'master'});
    assert.ok(result.autoReviewId);
    const duplicate=await mgr.runStageSession({stage:'scoring',targetNodeIds:ids,dispatchedBy:'master'});
    assert.equal(duplicate.dispatchId,result.autoReviewId);
  };
  const goal=await mgr.runMasterSession({intentStage:'split',targetNodeIds:ids,goalMode:true,locale:'en',maxGoalRounds:1});
  assert.deepEqual(goal.dispatches.map(d=>d.stage),['split','scoring']);
  assert.equal(goal.goalStatus,'completed');
  const {project}=await unpackProject(await fs.readFile(file));
  for(const id of ids) assert.equal(getNode(project.nodeGraph,id).data.splitAudit.passed,true);
  assert.deepEqual((await mgr.getSessionsSnapshot()).dispatches.at(-1).batch.completed,ids);
});
