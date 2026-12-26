import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {observeDelivery} from './agent-refinement.test.mjs?fixture';
import {readReceipt} from '../scripts/agent-route.mjs';
import {readPolicy,requiredAudits,writeStageAudit} from '../scripts/agent-quality.mjs';
import {stageRubric,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {createNewProject,packProject,unpackProject,unzip} from '../public/mgem-project.mjs';
import {createBlenderRun} from '../server/server-blender-agent.mjs';
import {agentCommand,readSelection,checkpoint} from '../scripts/blender-agent.mjs';
import {readAgentTrace,readAgentTraceImage,readAgentTraceModel} from '../server/server-agent-trace.mjs';

const png = value => encodeRgbaPng(2,2,Uint8Array.from(Array(4).fill([value,100,80,255]).flat()));
const names = {a:'左翼',b:'右翼'};
const plan = {stage:'bom',parts:Object.entries(names).map(([id,name])=>({id,name,description:'independent'}))};
const whole = {stage:'whole_views',images:{front:'view.png'}};
const design = partId => ({stage:'part_design',partId,partName:names[partId],images:{design:'view.png'}});
const views = partId => ({stage:'part_views',partId,partName:names[partId],images:{left:'view.png',front:'view.png'}});
async function fixture(t,{reference=png,rightViews=views('b')}={}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'mg-2d-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:4}));
  const projectPath = path.join(root,'test.mgem');
  const {bytes} = await packProject(createNewProject());
  await fs.writeFile(projectPath,bytes);
  const start = refinement => createBlenderRun({projectPath,projectDir:root,appRoot:process.cwd(),locale:'en',userMessage:'Narrow the fins',assertCurrent(){},refinement});
  const initial = await start();
  const {key,run} = initial, dir = initial.env.MORPHOGEM_AGENT_DIR;
  const add = async (job,item,value=100) => {
    const base = job===initial ? dir : path.join(dir,'refine-'+job.run);
    await fs.writeFile(path.join(base,'view.png'),reference(value));
    await fs.writeFile(path.join(base,'stage.json'),JSON.stringify(item));
    return agentCommand(dir,job.run,'record','stage.json');
  };
  const bom=await add(initial,plan);
  const full=await add(initial,whole);
  const a=await add(initial,design('a'));
  const a2=await add(initial,design('a'),123);
  const av=await add(initial,views('a'));
  await agentCommand(dir,run,'select',full.id);
  const b=await add(initial,design('b'));
  const bv=await add(initial,rightViews);
  return {dir,initial,add,start,key,bom,full,a,a2,av,b,bv,bytes,projectPath};
}

test('BOM, whole views and two independent part histories expose real images without touching graph',async t=>{
  const {dir,initial,a,a2,b,bv,full,bom,bytes,projectPath}=await fixture(t);
  const trace = await readAgentTrace(dir);
  assert.equal(trace.steps.length,7);
  assert.equal(trace.steps.find(r=>r.id===bom.id).parts[0].description,'independent');
  assert.equal(trace.steps.find(r=>r.id===b.id).parent,full.id);
  assert.equal(trace.steps.find(r=>r.id===a2.id).partId,'a');
  assert.equal(a2.parent,a.id);
  assert.deepEqual(await readAgentTraceImage(dir,a.id,'ref_design.png'),Buffer.from(png(100)));
  assert.deepEqual(await readAgentTraceImage(dir,a2.id,'ref_design.png'),Buffer.from(png(123)));
  assert.equal((await initial.finishTurn()).deliverable,false);
  assert.equal((await readSelection(dir)).id,bv.id);
  assert.deepEqual(await fs.readFile(projectPath),Buffer.from(bytes));
  await assert.rejects(readAgentTraceModel(dir,bv.id));
});

test('revision starts on the exact historical design and only updates its views',async t=>{
  const {dir,start,key,a,bv,add,projectPath,bytes}=await fixture(t);
  const revision = await start({key,checkpointId:a.id,partId:'a',fromStage:'part_design',throughStage:'part_views'});
  const folder = path.join(dir,'refine-'+revision.run);
  assert.deepEqual(await fs.readFile(path.join(folder,'ref_design.png')),Buffer.from(png(100)));
  await assert.rejects(add(revision,design('b')),/sibling/);
  await assert.rejects(add(revision,views('a')),/Next required/);
  const next = await add(revision,design('a'),194);
  assert.equal(next.parent,a.id);
  assert.deepEqual((await revision.finishTurn()).pendingStages,['part_views']);
  assert.equal((await readSelection(dir)).id,bv.id);
  const result = await add(revision,views('a'),200);
  const finish=await revision.finishTurn();
  assert.equal(finish.deliverable,true);
  assert.equal(result.parent,next.id);
  assert.equal(finish.asset.id,result.id);
  assert.deepEqual(finish.pendingStages,[]);
  assert.equal((await readSelection(folder)).id,result.id);
  assert.equal((await readSelection(dir)).id,bv.id,'observation must not commit a draft selection');
  assert.equal((await checkpoint(dir,bv.id)).fingerprint,bv.fingerprint);
  assert.deepEqual(await fs.readFile(projectPath),Buffer.from(bytes));
});

test('global replay verifies distinct part histories; no artificial edge between sibling parts',async t=>{
  const {dir,start,key,bom,add}=await fixture(t);
  const revision=await start({key,checkpointId:bom.id,fromStage:'bom',throughStage:'part_views'});
  await add(revision,plan);
  const shared=await add(revision,whole);
  const first=await add(revision,design('a'));
  await add(revision,views('a'));
  const mid=await revision.finishTurn();
  assert.deepEqual(mid.pendingStages,['part_design','part_views']);
  const second=await add(revision,design('b'));
  assert.equal(first.parent,shared.id);assert.equal(second.parent,shared.id);
  await add(revision,views('b'));
  assert.deepEqual((await revision.finishTurn()).pendingStages,[]);
  assert.equal((await readAgentTrace(dir)).steps.filter(s=>s.stage==='part_views').length,4);
});

test('a scoped BOM revision rejects edits to the sibling and keeps exact image histories',async t=>{
  const {dir,start,key,bom,add}=await fixture(t);
  const revision=await start({key,checkpointId:bom.id,partId:'b',fromStage:'bom',throughStage:'part_views'});
  const changed=structuredClone(plan);
  changed.parts[0].name='Wrong';
  await assert.rejects(add(revision,changed),/preserve the other/);
  await add(revision,plan);
  await add(revision,whole);
  await add(revision,design('b'));
  await add(revision,views('b'));
  assert.equal((await revision.finishTurn()).deliverable,true);
  const history=await readAgentTrace(dir);
  assert.equal(history.steps.filter(r=>r.partId==='a').length,3);
  assert.equal(history.steps.filter(r=>r.partId==='b').length,4);
});

test('legacy reference image mapping is read-only and cannot expose outside paths',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-ref-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.writeFile(path.join(dir,'ref-front.png'),png(123));
  await fs.writeFile(path.join(dir,'refs.json'),JSON.stringify({front:'ref-front.png',left:'../ref-front.png',iso:'ref-front.png'}));
  const {steps:[step]}=await readAgentTrace(dir);
  assert.equal(step.readOnly,true);assert.deepEqual(step.images,['ref_front.png']);
  assert.deepEqual(await readAgentTraceImage(dir,step.id,'ref_front.png'),Buffer.from(png(123)));
  await assert.rejects(readAgentTraceImage(dir,step.id,'ref_left.png'));
});

// A cube projects to a square in every orthographic view. The tiny solid
// images used by the history-only tests cannot be scored by the real gate.
function cubeReference(value) {
  const rgba=new Uint8Array(256*256*4).fill(255);
  for (let y=32;y<224;y++) for (let x=32;x<224;x++) rgba.set([value,136,168,255],4*(y*256+x));
  return encodeRgbaPng(256,256,rgba);
}
const cubeViews=()=>({...views('b'),images:Object.fromEntries(
  ['front','left','right','back','top'].map(role=>[role,'view.png']))});

// Stub the external reviewer only. Use the real receipt, measured score,
// render, immutable review writer and delivery checks.
async function reviewCube(dir,folder,run,mesh) {
  const receipt=await readReceipt(dir,mesh.id);
  const settings=await readPolicy(folder,run);
  assert.ok(receipt.score>=settings.clayThreshold,JSON.stringify(receipt.warnings));
  const board=await fs.readFile(path.join(dir,mesh.id,'render_iso.png'));
  const rubric=Object.fromEntries(stageRubric('clay').keys.map(k=>[k,9]));
  const verdict=evaluateBlindCriticResponse('clay','123456',{proof:'123456',rubric,defects:[]});
  const reviews=Object.fromEntries(requiredAudits(receipt).map(role=>[role,
    {model:'fixture',track:'cli',board,...(role==='blind_audit'?{verdict}:{passed:true})}]));
  const q=await writeStageAudit(dir,receipt,settings,{policyDigest:digest(settings),
    gateDigest:digest([receipt.viewId,null]),reviews});
  assert.ok(q.passed,JSON.stringify(q));
}

test('real Blender: historical 2D part → revised views → mesh → final, preserving original and isolated previews', {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const {dir,initial,start,key,a,add,projectPath}=await fixture(t,{reference:cubeReference,rightViews:cubeViews()});
  await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_cube_add(size=1,location=(0,0,0.5))');
  const mesh=await agentCommand(dir,initial.run,'build','clay','b');
  await assert.rejects(agentCommand(dir,initial.run,'final'),/Missing required blind 3D audit/i);
  await reviewCube(dir,dir,initial.run,mesh);
  const final=await agentCommand(dir,initial.run,'final');
  assert.equal(final.parent,mesh.id);
  await initial.finishTurn();
  const source=(await readAgentTrace(dir)).steps.find(s=>s.id===mesh.parent);
  assert.equal(source.partId,'b');
  const revision=await start({key,checkpointId:source.id,partId:'b',fromStage:'part_views',throughStage:'final'});
  const fresh=await add(revision,cubeViews(),155);
  const edited=await agentCommand(dir,revision.run,'build','clay','b');
  assert.equal(edited.viewId,fresh.id);
  assert.equal(edited.parent,fresh.id);
  await reviewCube(dir,path.join(dir,'refine-'+revision.run),revision.run,edited);
  const out=await agentCommand(dir,revision.run,'final');
  assert.equal((await readSelection(dir)).id,final.id);
  const delivery=await observeDelivery(revision,projectPath);
  await delivery.publish();
  const archive=await unzip(await readAgentTraceModel(dir,edited.id));
  assert.ok(archive['model.fbx']);assert.equal(archive['build.py'],undefined);
  const {project}=await unpackProject(await fs.readFile(projectPath));
  assert.equal(project.nodeGraph.nodes.at(-1).data.candidates[0].checkpointId,out.id);
  assert.equal((await checkpoint(dir,a.id)).fingerprint,a.fingerprint);
});
