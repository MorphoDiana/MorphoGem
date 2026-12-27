import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {registerHooks} from 'node:module';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {clayInputs,clayReferences} from '../scripts/agent-clay-guides.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {digest,sha256Hex} from '../scripts/master-schema.mjs';
export {createWorkerExecutor,createPreviewStore,validateWorkerCall} from '../server/server-agent-runtime.mjs';

// Substitute only the model transport and stop before the generated script.
const readContext=new Error('context captured');
export function createRouteRuntime({track},{capture}) {
  return {
    capabilities:()=>({track,tools:true,vision:{tested:true}}),close(){},
    async *run(turn) {
      capture.prompt=JSON.parse(turn.messages[0].content[0].text);
      capture.initial=turn.messages[0].content.slice(1);
      yield {type:'tool_call',callId:uuid(),name:'worker_get_context',args:{include:['references']}};
      throw readContext;
    },
    respond(turn,id,{context},blocks) {Object.assign(capture,{context,blocks});}
  };
}
function image(color,split=false,opaque=false) {
  const data=Buffer.alloc(128*128*4,opaque?255:0);
  for (let y=12;y<116;y++) for (let x=12;x<116;x++) {
    if (!split || x<50 || x>=78) data.set([color,100,50,255],(y*128+x)*4);
  }
  return encodeRgbaPng(128,128,data);
}
async function fixture(t,roles=['back','front','left','right']) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-guide-test-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:3}));
  const workspaceKey='fixture',dir=path.join(projectDir,'work','blender-agent',workspaceKey);
  await fs.mkdir(dir,{recursive:true});
  const part={id:'panel',name:'Panel',dimensions:[2,1,2],surfaceType:'hard_surface',
    mountBase:'base',placement:{position:[7,8,9]}};
  const run=uuid(),bom=await recordArtifact(dir,run,{stage:'bom',parts:[
    part,{id:'base',name:'Support',dimensions:[3,2,1]},
    {id:'hinge',name:'Hinge',mountBase:'panel',dimensions:[1,1,1]},{id:'unrelated',name:'Private'}
  ]});
  const meta={partId:part.id,partName:part.name};
  await fs.writeFile(path.join(dir,'design.png'),image(52));
  const design=await recordArtifact(dir,run,{...meta,stage:'part_design',images:{design:'design.png'}},{parent:bom.id});
  const images={};
  for (const [i,role] of roles.entries()) {
    images[role]=role+'.png';
    await fs.writeFile(path.join(dir,images[role]),image(10+i,['front','back'].includes(role)));
  }
  const views=await recordArtifact(dir,run,{...meta,stage:'part_views',images},{parent:design.id});
  const refs={views,design},job={jobId:uuid(),epoch:0,workspaceKey,part,partId:part.id,stage:'clay',
    sourceId:views.id,viewId:views.id,kind:'produce',settings:{},baseDigest:digest([views.id]),
    clayInputs:clayInputs(bom,part.id,refs,null)};
  const art=image(4),primary=[{type:'image',mimeType:'image/png',sha256:sha256Hex(art),data:art.toString('base64')}];
  const signal=new AbortController().signal;
  async function withGate() {
    const folder=path.join(dir,'view-gates',views.id),aligned=path.join(folder,'aligned_refs');
    await fs.mkdir(aligned,{recursive:true});
    const rows=[],entries={};
    for (const [role,name] of Object.entries(views.images)) {
      await fs.copyFile(path.join(dir,views.id,name),path.join(aligned,name));
      const status=role==='top'?'rejected':'trusted';
      entries[role]={geometry:status,projection:status,aligned_path:path.join(aligned,name)};
      rows.push([role,status,status,views.resources[name]]);
    }
    const trusted=roles.filter(r=>r!=='top');
    const gate=JSON.stringify({views:entries,gate_revision:1,trusted_hash:sha256Hex(JSON.stringify(rows)),
      trusted_geometry_views:trusted,trusted_projection_views:trusted});
    await fs.writeFile(path.join(folder,'view_gate.json'),gate);
    await fs.writeFile(path.join(folder,'rulers.json'),'{"untrusted":"unrelated"}');
    await fs.writeFile(path.join(folder,'rulers.png'),image(99));
    job.clayInputs=clayInputs(bom,part.id,refs,digest([views.id,sha256Hex(gate)]));
    return folder;
  }
  return {dir,source:views,part,job,primary,withGate,signal,projectDir};
}

test('clay production preserves local interfaces and actual image labels without a gate or ruler files',async t=>{
  const mod=new URL('../scripts/agent-studio-workers.mjs?clay-test',import.meta.url);
  const hook=registerHooks({resolve(id,ctx,next){
    if (ctx.parentURL!==mod.href || id!=='../server/server-agent-runtime.mjs') return next(id,ctx);
    return {url:import.meta.url,shortCircuit:true};
  }});
  const {apiProduction}=await import(mod.href).finally(()=>hook.deregister());
  const {projectDir,job,primary,source,signal}=await fixture(t);
  for (const id of ['codex','antigravity']) {
    const capture={};
    const {produce}=apiProduction({projectDir,taskId:uuid(),route:{id,track:'cli'},assertCurrent(){},
      references:()=>primary,runtimeOptions:{capture}});
    await assert.rejects(produce({...job,jobId:uuid()},{signal}),e=>e===readContext);
    const {context,prompt,initial,blocks}=capture;
    assert.deepEqual(prompt.part,context.part);
    assert.ok(context.brief.length<=2000);
    assert.match(context.brief,/openings, recesses and supports/);
    assert.doesNotMatch(JSON.stringify(context),/placement":|unrelated|view-gates|ref_design\.png/);
    assert.equal(context.part.rulers,undefined);
    assert.equal(context.part.mounts.base.id,'base');
    assert.deepEqual(context.part.mounts.attached,[{id:'hinge',dimensions:[1,1,1]}]);
    assert.deepEqual([...initial,...blocks].map(b=>b.sha256),[primary[0].sha256,
      ...[[11,true],[12,false],[13,false],[10,true],[52,false]].map(([color,split])=>sha256Hex(image(color,split,true)))]);
    assert.equal(source.resources[source.images.front],sha256Hex(image(11,true)));
    assert.equal(job.clayInputs.designHash,sha256Hex(image(52)));
    assert.match(context.part.references[2],/left camera at \+X.+screen LEFT/);
    assert.match(context.part.references[3],/right camera at -X.+screen RIGHT/);
    assert.equal(context.part.references.length,initial.length+blocks.length);
  }
});
test('a different view or changed approved gate cannot authorize clay guidance',async t=>{
  const f=await fixture(t),folder=await f.withGate();
  await assert.rejects(clayReferences({...f,source:{...f.source,sha256:'different'}}),{code:'LINEAGE_INVALID'});
  await fs.writeFile(path.join(folder,'view_gate.json'),'{}');
  await assert.rejects(clayReferences(f),{code:'QUALITY_FAILED'});
});
test('extra views stay within the eight preview limit and use the remaining labels in order',async t=>{
  const f=await fixture(t,['iso','bottom','top','front','back','left','right']);
  const {blocks,part}=await clayReferences(f);
  assert.equal(blocks.length,8);
  assert.equal(part.references.length,blocks.length);
  assert.deepEqual(part.references.slice(5).map(r=>r.split(' ')[0]),['approved','top','bottom']);
  assert.equal(blocks[7].sha256,sha256Hex(image(11,false,true)));
});
test('metric evidence uses the pinned geometry, preserves 21 disconnected sections and excludes rejected views',
    {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const f=await fixture(t,['left','front','back','right','top']);
  const folder=await f.withGate();
  const {blocks,part}=await clayReferences(f);
  assert.equal(blocks.length,7);
  assert.equal(part.references.length,blocks.length);
  assert.equal(part.references[5],'metric rulers (m)');
  assert.notEqual(blocks[5].sha256,sha256Hex(image(99)));
  assert.deepEqual(part.rulers.dimensions,[2,1,2]);
  assert.equal(part.rulers.sections.length,21);
  assert.equal(part.rulers.sections[10][1].length,2);
  assert.ok(part.rulers.blockout_zones.length>0);
  assert.ok(JSON.stringify(part.rulers).length<4096);
  assert.doesNotMatch(JSON.stringify(part.rulers),/aligned|path|view-gates|unrelated/);
  await fs.writeFile(path.join(folder,'aligned_refs','ref_left.png'),image(66));
  const second=await clayReferences(f);
  assert.equal(second.part.rulers,undefined);
  assert.equal(second.blocks.length,6);
});
