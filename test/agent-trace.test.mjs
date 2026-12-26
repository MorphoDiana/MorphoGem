import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {readAgentTrace,readAgentTraceImage} from '../server/server-agent-trace.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'agent trace '));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir = path.join(root,'workspace');
  async function write(file,value) {
    const target = path.join(dir,file);
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
  return {root,dir,write};
}

test('trace prefers receipt topology, falls back to legacy FBX bounds and keeps part triangles',async t=>{
  const {dir,write}=await workspace(t);
  const id=randomUUID(), legacy=randomUUID();
  const stats={faces:100,quadFaces:95,triFaces:5,ngonFaces:0,quadPct:95};
  const bounds={total_faces:20,quad_faces:18,tri_faces:1,ngon_faces:1,quad_pct:90};
  await write(`${id}/receipt.json`,{id,stage:'lowpoly',faces:100,topology:'quad',topologyStats:{...stats,extra:'ignored'}});
  await write(`${legacy}/receipt.json`,{id:legacy,stage:'final',faces:20});
  for (const key of [id,legacy]) await write(`${key}/geometry/scene_bounds.json`,bounds);
  await write(`${legacy}/part_review.json`,{parts:[
    {name:'Head',triangles:38,faces:20,quad_pct:90,ngon_faces:1},
    {name:'Old',triangles:12,faces:-1,quad_pct:102,ngon_faces:'bad'},
  ]});
  const {steps}=await readAgentTrace(dir);
  const low=steps.find(s=>s.id===id), high=steps.find(s=>s.id===legacy);
  assert.equal(low.topology,'quad');
  assert.deepEqual(low.topologyStats,stats);
  assert.deepEqual(high.topologyStats,{faces:20,quadFaces:18,triFaces:1,ngonFaces:1,quadPct:90});
  assert.deepEqual(high.parts,[{name:'Head',triangles:38,faces:20,quadPct:90,ngonFaces:1},{name:'Old',triangles:12}]);
});

test('trace prefers receipt timings and otherwise uses the latest valid dispatch for the same part',async t=>{
  const {dir,write}=await workspace(t);
  await fs.mkdir(dir);
  assert.deepEqual(await readAgentTrace(dir),{selectedId:'',steps:[]});
  const at=ms=>new Date(Date.UTC(2026,0,1)+ms).toISOString();
  const dispatch=(partId,start,end)=>JSON.stringify({partId,role:'builder',ts:at(start),doneAt:at(end)});
  await write('part-dispatches.jsonl',[
    dispatch('old',0,9000),'x'.repeat(1024*1024),'{broken',
    dispatch('a',2000,4000),dispatch('a',0,3500),dispatch('b',3000,12000),
    dispatch('a',3100,3100),dispatch('a',3200,3200+4*3600000+1),dispatch('',100,600),
  ].join('\n'));
  const cases=[
    ['a',3500,12.6,13],['a',3500,0,0],['a',3500,-1,2000],['a',9000,undefined,2000],
    ['a',9001,undefined,undefined],['b',3500,undefined,9000],['old',3500,undefined,undefined],
    ['',500,undefined,500],
  ];
  const expected=new Map();
  for (const [partId,ms,durationMs,result] of cases) {
    const id=randomUUID();
    await write(`${id}/receipt.json`,{id,stage:'part_design',partId,createdAt:at(ms),durationMs});
    expected.set(id,result);
  }
  const {steps}=await readAgentTrace(dir);
  assert.equal(steps.length,expected.size);
  for (const step of steps) {
    assert.equal(Object.hasOwn(step,'durationMs'),expected.get(step.id)!==undefined);
    assert.equal(step.durationMs,expected.get(step.id));
  }
});

test('orders completed receipts, including unpublished builds; preserves actual stages and progress',async t=>{
  const {dir,write} = await workspace(t);
  assert.deepEqual(await readAgentTrace(dir),{selectedId:'',steps:[]});
  const first = randomUUID(), next = randomUUID(), run = randomUUID();
  const row = {name:'Top',view:'front',bbox:[1,2,3,4],review_edge_pct:42};
  const projection = {covered_texels:50,projected_texels:35,objects:['Top']};
  await write(`${next}/receipt.json`,{id:next,stage:'coloring',createdAt:'2026-01-02',parent:first,createdBy:run,
    faces:155,score:0,missing:0,sha256:'a'.repeat(64),projection,review:{geometry:[{...row,edge_px:90}],color:[]},
    warnings:['Render: C:\\private\\asset.png','Missing /private/refs.json']});
  await write(`${next}/part_review.json`,{parts:[{name:'Top',id:1,triangles:120}]});
  await write(`${first}/receipt.json`,{id:first,stage:'clay',createdAt:'2026-01-01',faces:3,createdBy:run});
  await write('selected.json',{id:first,run});
  await write('progress.jsonl',[{run,action:'continue'},{run,id:first,action:'change'},
    {run,id:first,action:'pause'},{run:randomUUID(),id:first,action:'continue'}].map(r=>JSON.stringify(r)).join('\n')+'\n{');
  await write(`${randomUUID()}/receipt.json`,'{');
  await write(`${randomUUID()}/receipt.json`,{id:first});
  await write('refs.json',{front:'/private/image.png'});
  const history = await readAgentTrace(dir);
  assert.equal(history.selectedId,first);
  assert.deepEqual(history.steps.map(s=>s.id),[first,next]);
  const [a,b] = history.steps;
  assert.deepEqual([a.stage,a.score,a.round,a.run,a.action,a.parts,a.images],['clay',null,3,run,'pause',[],[]]);
  assert.deepEqual([b.parent,b.stage,b.faces,b.score,b.missing,b.run,b.round,b.action],[first,'coloring',155,0,0,run,null,'']);
  assert.deepEqual(b.parts,[{name:'Top',triangles:120}]);
  assert.deepEqual(b.geometry,[row]);
  assert.deepEqual(b.projection,projection);
  assert.doesNotMatch(JSON.stringify(history),/private/);
});

test('trace reports total attempts and winning checkpoint after selection rollback, isolated by run and part',async t=>{
  const {dir,write}=await workspace(t);
  const run=randomUUID();
  async function build(attempt,score,partId='p0',createdBy=run) {
    const id=randomUUID();
    await write(`${id}/receipt.json`,{id,stage:'clay',partId,createdBy,score,faces:6,
      createdAt:`2026-01-0${attempt}`,quality:{target:90,attempt,limit:5,bestScore:score}});
    return id;
  }
  const first=await build(1,60),best=await build(2,82),last=await build(3,70);
  await build(1,97,'p1');
  await build(1,99,'p0',randomUUID());
  const removed=await build(4,100);
  await write(`.rolled-back/${removed}`,'');
  await write('selected.json',{id:best,run});
  const {steps}=await readAgentTrace(dir);
  const group=steps.filter(s=>s.partId==='p0' && s.run===run);
  assert.deepEqual(group.map(s=>s.id),[first,best,last]);
  assert.deepEqual(group.map(({quality:q})=>[q.attempt,q.limit,q.bestScore,q.runAttempts,q.bestId]),
    [[1,5,60,3,best],[2,5,82,3,best],[3,5,82,3,best]]);
});

test('pending blind audits keep script scores without winning the run',async t=>{
  const {dir,write}=await workspace(t);
  const run=randomUUID();
  const mesh=Buffer.alloc(80), script='# build';
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400,23);
  const hash=data=>createHash('sha256').update(data).digest('hex');
  async function build(attempt,score) {
    const id=randomUUID();
    await write(`${id}/model.fbx`,mesh);
    await write(`${id}/build.py`,script);
    await write(`${id}/receipt.json`,{id,stage:'clay',partId:'fin',createdBy:run,score,auditRequired:true,
      faces:6,sha256:hash(mesh),resources:{'build.py':hash(script)},
      createdAt:`2026-01-0${attempt}`,quality:{target:90,attempt,limit:5,bestScore:score}});
    return id;
  }
  const first=await build(1,98);
  const [pending]=(await readAgentTrace(dir)).steps;
  assert.deepEqual([pending.score,pending.scriptScore,pending.quality.bestScore,pending.quality.bestId],
    [null,98,null,null]);

  // An audited version below target must still outrank higher pending scores.
  const audited=await build(2,80);
  await write(`audit-${audited}.json`,{id:audited,bestId:audited,proofVerified:true,agentScore:100,
    rubric:{shape:10,volume:10,clean:10},critique:'ok'});
  const last=await build(3,99);
  const {steps}=await readAgentTrace(dir);
  assert.deepEqual(steps.map(s=>[s.id,s.score,s.scriptScore,s.quality.bestScore,s.quality.bestId]),[
    [first,null,98,null,audited],[audited,86,80,86,audited],[last,null,99,86,audited],
  ]);
});

test('independent inspection has no guessed stage or parent and uses inspectParts thresholds',async t=>{
  const {dir,write} = await workspace(t), id = 'inspection-A1bc23';
  const row = {id:1,name:'Panel',view:'left',bbox:[1,2,6,7],edge_px:90,review_edge_pct:40,review_edge_px:36,
    interior_px:300,color_outlier_pct:20};
  await write('selected.json',{id:randomUUID(),stage:'material'});
  await write(`${id}/part_review.json`,{parts:[{name:'Panel',triangles:21}],views:[row,
    {...row,id:2,edge_px:10,interior_px:20},{...row,view:'front',review_edge_px:45,color_outlier_pct:15}]});
  const names = ['local_comparison.png','part_review_1.png','geometry/iso.png','render_front.png','coloring_audit_board.png'];
  for (const name of [...names,'T_albedo.png']) await write(`${id}/${name}`,png);
  const {steps:[step]} = await readAgentTrace(dir);
  assert.deepEqual([step.id,step.parent,step.stage,step.score],[id,null,'inspect',null]);
  const checkpointId = randomUUID(), run = randomUUID();
  await write(`${id}/inspection.json`,{checkpointId,stage:'coloring',run});
  const {steps:[linked]} = await readAgentTrace(dir);
  assert.deepEqual([linked.id,linked.parent,linked.stage,linked.run],[id,checkpointId,'inspect',run]);
  assert.deepEqual(step.geometry.map(x=>x.view),['front']);
  assert.deepEqual(step.color,[{name:row.name,view:row.view,bbox:row.bbox,color_outlier_pct:20}]);
  assert.deepEqual(step.images,names);
  for (const name of names) assert.deepEqual(await readAgentTraceImage(dir,id,name),png);
});

test('denies traversal, alternate streams, renamed non-PNG files, hardlinks and linked folders',async t=>{
  const {root,dir,write} = await workspace(t), id = randomUUID(), linked = randomUUID();
  await write(`${id}/receipt.json`,{id,stage:'clay'});
  await write(`${id}/render_back.png`,'not PNG');
  await write('../outside/iso.png',png);
  await write('../outside/render_front.png',png);
  await fs.link(path.join(root,'outside/iso.png'),path.join(dir,id,'render_iso.png'));
  for (const folder of [linked,`${id}/geometry`]) await fs.symlink(path.join(root,'outside'),path.join(dir,folder),'junction');
  if (process.platform !== 'win32') await fs.symlink(path.join(root,'outside/iso.png'),path.join(dir,id,'render_left.png'));
  for (const name of ['geometry/iso.png','geometry\\iso.png','render_back.png','render_iso.png','render_left.png',
    '../outside/iso.png','render_front.png:stream','refs.json','T_albedo.png','part_review_7.png','/render_front.png']) {
    await assert.rejects(readAgentTraceImage(dir,id,name),{message:'Trace image unavailable'});
  }
  for (const bad of [linked,'../outside',`${id}/..`,'inspection-../outside',null,[id]]) {
    await assert.rejects(readAgentTraceImage(dir,bad,'render_front.png'),{message:'Trace image unavailable'});
  }
  assert.deepEqual((await readAgentTrace(dir)).steps[0].images,[]);
});

test('bounds history and part lists without evicting the selected checkpoint',async t=>{
  const {dir,write} = await workspace(t), ids = Array.from({length:67},()=>randomUUID());
  await write('selected.json',{id:ids[0]});
  for (const [i,id] of ids.entries()) await write(`${id}/receipt.json`,{id,stage:'clay',createdAt:new Date(1000*i)});
  await write(`${ids[0]}/part_review.json`,{parts:Array(200).fill({name:'mesh',triangles:3})});
  const {steps} = await readAgentTrace(dir);
  assert.deepEqual(steps.map(s=>s.id),[ids[0],...ids.slice(-63)]);
  assert.equal(steps[0].parts.length,128);
});
