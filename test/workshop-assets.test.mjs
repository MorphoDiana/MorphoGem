import test from 'node:test';
import assert from 'node:assert/strict';
import {createNewProject,packProject,unpackProject,validateProject} from '../public/mgem-project.mjs';
import {pruneUnusedGraphDocuments} from '../public/node-graph.mjs';
import {commitAsset,library,prepareAsset,removeAsset,setJointMap,mergeLibrary,pruneLibrary} from '../public/workshop-assets.mjs';
import {jointTestMotion,referenceFigure} from '../public/workshop-motion.mjs';
import {recoverDraft} from '../public/workshop-drafts.mjs';
import {parsePlanResponse,workshopHandlers} from '../server/workshop-planner.mjs';

const workspace=()=>({project:createNewProject(),files:new Map()});
const add=async(w,role,bytes,name='asset.glb')=>commitAsset(w,await prepareAsset(role,name,bytes),bytes);

test('older projects stay unchanged, roles share bytes, moving through the graph and .mgem preserves the library',async()=>{
  const w=workspace();
  const old=await unpackProject((await packProject(w.project)).bytes);
  assert.equal(Object.hasOwn(old.project,'workshop'),false);
  const bytes=jointTestMotion();
  const actor=await add(w,'model',bytes);
  const clip=await add(w,'motion',bytes);
  assert.equal(await add(w,'motion',bytes,'duplicate.glb'),clip);
  assert.equal(actor.path,clip.path);
  assert.equal(w.project.documents.length,1);
  setJointMap(w.project,actor.id,{Hips:0,Head:4});
  library(w.project).presets.push({id:'one',modelId:actor.id,name:'Eyes',weights:{'Face:0':.8}});
  pruneUnusedGraphDocuments(w.project,w.files);
  const loaded=await unpackProject((await packProject(w.project,w.files)).bytes);
  assert.deepEqual(loaded.project.workshop,w.project.workshop);
  assert.deepEqual(loaded.files.get(actor.path),bytes);
  removeAsset(loaded,actor.id);
  assert.equal(loaded.files.size,1);
  assert.equal(loaded.project.workshop.presets.length,0);
  assert.equal(loaded.project.workshop.assets.length,1);
  removeAsset(loaded,clip.id);
  assert.equal(loaded.files.size,0);
  assert.equal(loaded.project.documents.length,0);
});

test('rejects corrupted identities, unsupported joint assignments and dangling presets',async()=>{
  const w=workspace();
  const m=await add(w,'model',jointTestMotion(),'test/rig.glb');
  assert.equal(m.name,'test_rig.glb');
  for(const map of [{Hips:0,Head:0},{Hips:-1},{Head:.5},{Unknown:0},null,[]])
    assert.throws(()=>setJointMap(w.project,m.id,map));
  for(const patch of [{id:'model-other'},{path:'documents/node-graph/collision'},{role:'image'},{jointMap:{Hips:null}}]) {
    const copy=structuredClone(w.project);
    Object.assign(copy.workshop.assets[0],patch);
    assert.throws(()=>validateProject(copy),/manifest/);
  }
  w.project.workshop.presets.push({id:'test',name:'name',modelId:'model-missing',weights:{}});
  assert.throws(()=>validateProject(w.project),/manifest/);
  await assert.rejects(prepareAsset('model','malformed.fbx',new Uint8Array(80)));
  await assert.rejects(prepareAsset('motion','no-animation.glb',referenceFigure()));
});

test('modeling publication and local draft updates preserve independent revisions, removals, joint maps and clips',async()=>{
  const w=workspace();
  const model=await add(w,'model',jointTestMotion());
  const base=structuredClone(w.project);
  const draft=structuredClone(w);
  const clip=await add(draft,'motion',jointTestMotion());
  setJointMap(draft.project,model.id,{Head:3});
  const published=await add(w,'model',referenceFigure(),'published.glb');
  const recovered=await recoverDraft(w.project,w.files,{base,...draft});
  const map=new Map(recovered.project.workshop.assets.map(a=>[a.id,a]));
  assert.deepEqual(map.get(model.id).jointMap,{Head:3});
  assert.ok(map.has(clip.id) && map.has(published.id));
  assert.equal(recovered.files.size,2);
  validateProject(recovered.project);
  const disk=structuredClone(recovered);
  removeAsset(disk,published.id);
  setJointMap(disk.project,model.id,{Head:5});
  const prior=structuredClone(recovered.project);
  mergeLibrary(recovered.project,prior,disk.project);
  pruneLibrary(recovered.project,recovered.files);
  assert.equal(recovered.files.size,1);
  assert.equal(recovered.project.workshop.assets[0].jointMap.Head,5);
  removeAsset(recovered,clip.id);
  mergeLibrary(recovered.project,prior,disk.project);
  assert.equal(recovered.project.workshop.assets.length,1);
  await assert.rejects(recoverDraft(createNewProject(),new Map(),{base,...draft}),/project changed/);
});

test('planner uses a single tool-free message and checks budget before dispatch',async()=>{
  const job={kind:'rig',id:'job',locale:'en'};
  const signal=new AbortController().signal;
  let attempted=0,sent=0,cap=0,usage;
  const handlers=workshopHandlers({
    tracks:()=>({master:{track:'api',id:'configured',model:'test'},maxCostMicros:cap}),
    guidance:()=>[{skillId:'ok',body:'approved only'}],
    onUsage:(id,value)=>{usage={id,value};},
    bind:async ({providerId,model})=>{
      assert.equal(providerId,'configured');
      return {model,async request(frame,{tools,reserve}){
        attempted++;
        assert.deepEqual(tools,[]);
        assert.equal(frame.messages.length,1);
        assert.match(frame.messages[0].content[0].text,/approved only/);
        const permit=await reserve({costMicros:450000});
        assert.equal(permit.maxCostMicros,Math.min(cap,1000000));
        sent++;
        await assert.rejects(reserve({costMicros:1}),{code:'BUDGET_EXHAUSTED'});
        await permit.settle({usage:{costMicros:2000}});
        return {content:[{type:'text',text:'~~~json\n{"head":0.84}\n~~~'}]};
      }};
    },
  });
  const records=[];
  const run=()=>handlers.planRig({job,signal,prompt:'Geometry',account:value=>records.push(value)});
  for (cap of [0,449999]) await assert.rejects(run(),/cost limit/);
  assert.equal(sent,0);
  for (cap of [450000,2000000]) assert.equal((await run()).head,.84);
  assert.equal(attempted,4);
  assert.equal(sent,2);
  assert.deepEqual(records.map(r=>r.state),['unconfirmed','reported','unconfirmed','reported']);
  assert.equal(records[1].costMicros,2000);
  assert.deepEqual(usage,{id:job.id,value:{usage:{costMicros:2000}}});
  assert.throws(()=>parsePlanResponse('data before {"unexpected":true}'));
});
