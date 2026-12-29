import test from 'node:test';
import assert from 'node:assert/strict';
import {layout, targetParts, formatDuration, computeTraceTimings} from '../public/agent-flow-layout.mjs';

function graph(steps) {
  const rows = steps.map(([id,stage,partId='',parents=[],run])=>({
    id,stage,partId,step:{run},children:[],hasParent:!!parents.length,parents
  }));
  const get = id=>rows.find(r=>r.id===id);
  for (const row of rows) {
    row.parents = row.parents.map(get);
    for (const parent of row.parents) parent.children.push(row);
  }
  return (id,parallel,activeNodes)=>{
    const result = layout(rows,get(id),new Map(),parallel,activeNodes);
    const ids = result.cards.map(card=>card.current.id);
    for (const {a,b} of result.edges) {
      assert.ok(a===result.source || ids.includes(a.id));
      assert.ok(ids.includes(b.id));
    }
    return {...result,ids,targets:[...targetParts(get(id)).keys()]};
  };
}

test('parallel BOM supersedes older whole views without inheriting previous workers or assembly',()=>{
  const show = graph([
    ['bom','bom'],['oldViews','whole_views','',['bom']],['oldHead','material','a',['oldViews'],'old'],
    ['oldJoin','assembly','',['oldHead']],['oldFinal','final','',['oldJoin']],
    ['other','material','b',['bom'],'previous'],['fresh','clay','a',['bom'],'new']
  ]);
  const parallel = {baseId:'bom',limit:4,parts:[{partId:'a',runId:'new',status:'running'},{partId:'b',runId:'pending',status:'queued'}]};
  const live = show('bom',parallel);
  assert.deepEqual(live.ids,['bom','fresh']);
  assert.equal(live.progress[0].head.id,'fresh');
  assert.equal(live.progress[1].head,undefined);
  assert.deepEqual(show('oldFinal',parallel).ids,['bom','oldViews','oldHead','oldJoin','oldFinal']);
});

test('whole-view revisions and assembly retries preserve exact inputs and matching finals',()=>{
  const show = graph([
    ['bom','bom'],['v1','whole_views','',['bom']],['a1','material','a',['v1']],
    ['v2','whole_views','',['v1']],['b','material','b',['v2']],['a2','material','a',['v2']],
    ['join','assembly','',['a2','b']],['final','final','',['join']],
    ['a3','material','a',['v2']],['retry','assembly','',['a3','b']]
  ]);
  assert.deepEqual(show('v1').ids,['bom','v1','a1']);
  assert.deepEqual(show('v1').targets,['a']);
  assert.deepEqual(show('final').ids,['bom','v2','a2','b','join','final']);
  const retry = show('retry');
  assert.deepEqual(retry.ids,['bom','v2','a3','b','retry']);
  assert.equal(retry.edges.filter(e=>e.active && e.b.id==='retry').length,2);
});

test('legacy single-part job without BOM keeps direct input and final ancestry',()=>{
  const show = graph([['one','clay','solo'],['two','material','solo',['one']],['end','final','',['two']]]);
  const {cards,edges} = show('end');
  assert.ok(cards.every(c=>c.current.y===0));
  assert.deepEqual(edges.map(({a,b})=>[a.id,b.id]),[[undefined,'one'],['one','two'],['two','end']]);
});

test('resumed parallel run retains prior part_views/seed lineage and attaches live progress to resumed heads',()=>{
  const show = graph([
    ['bom','bom'],['whole','whole_views','',['bom']],
    ['aDes','part_design','a',['whole'],'oldA'],['aViews','part_views','a',['aDes'],'oldA'],
    ['aClayOld','clay','a',['aViews'],'oldA'],['aClayNew','clay','a',['aClayOld'],'newA'],
    ['bDes','part_design','b',['whole'],'oldB'],['bViews','part_views','b',['bDes'],'oldB'],
    ['bMat','material','b',['bViews'],'oldB']
  ]);
  const parallel = {
    baseId:'whole',limit:4,
    parts:[
      {partId:'a',runId:'newA',seedId:'aClayOld',status:'running',headId:''},
      {partId:'b',runId:'oldB',seedId:'bMat',status:'completed',headId:'bMat'}
    ]
  };
  const live = show('whole',parallel);
  assert.deepEqual(live.ids,['bom','whole','aDes','aViews','aClayNew','bDes','bViews','bMat']);
  assert.equal(live.progress[0].head.id,'aClayNew');
  assert.equal(live.progress[1].head.id,'bMat');
});

test('formatDuration and computeTraceTimings aggregate per-node, per-group, branch totals and live active nodes', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(500), '<1s');
  assert.equal(formatDuration(45000), '45s');
  assert.equal(formatDuration(125000), '2m 05s');
  assert.equal(formatDuration(3665000), '1h 01m 05s');

  const t0 = Date.parse('2026-12-25T10:00:00Z');
  const rows = [
    {id:'bom', stage:'bom', partId:'', group:'["bom",""]', parents:[], step:{createdAt:'2026-12-25T10:00:00Z', durationMs:15000, run:'m'}},
    {id:'a1', stage:'clay', partId:'tower', group:'["clay","tower"]', parents:[], step:{createdAt:'2026-12-25T10:02:00Z', partName:'Tower', run:'rA'}},
    {id:'a2', stage:'clay', partId:'tower', group:'["clay","tower"]', parents:[], step:{createdAt:'2026-12-25T10:05:30Z', partName:'Tower', run:'rA'}},
    {id:'b1', stage:'clay', partId:'gun', group:'["clay","gun"]', parents:[], step:{createdAt:'2026-12-25T10:03:00Z', durationMs:90000, partName:'Gun', run:'rB'}},
  ];
  rows[1].parents = [rows[0]];
  rows[2].parents = [rows[1]];
  rows[3].parents = [rows[0]];
  const parallel = {
    baseId:'bom', limit:2,
    parts:[
      {partId:'tower', partName:'Tower', runId:'rA', status:'running', headId:'a2', startedAt:'2026-12-25T10:00:00Z', activeStage:'coloring', activeRole:'audit', stageStartedAt:'2026-12-25T10:05:30Z'},
      {partId:'gun', partName:'Gun', runId:'rB', status:'completed', headId:'b1', startedAt:'2026-12-25T10:00:00Z', finishedAt:'2026-12-25T10:03:00Z'},
    ],
  };
  const info = computeTraceTimings(rows, parallel, {running:true, startedAt:'2026-12-25T10:00:00Z', nowMs:t0 + 400000});
  assert.equal(info.stepMs.get('bom'), 15000);
  assert.equal(info.stepMs.get('a1'), 120000);
  assert.equal(info.stepMs.get('a2'), 210000);
  assert.equal(info.groupMs.get('["clay","tower"]'), 330000);
  assert.equal(info.branches.get('gun').completedMs, 180000);
  assert.equal(info.branches.get('tower').activeStage, 'coloring');
  assert.equal(info.branches.get('tower').activeRole, 'audit');
  assert.equal(info.activeList.length, 1);
  assert.equal(info.activeList[0].partId, 'tower');
});

test('live slots preserve checkpoint history and only mark the exact version under review',()=>{
  const show=graph([['bom','bom'],['draft','clay','a',['bom']],['current','clay','a',['draft']]]);
  const audit={stage:'clay',partId:'a',headId:'current',sourceId:'current',runId:'review'};
  const build={stage:'part_design',partId:'b',sourceId:'bom',runId:'build'};
  const live=show('current',null,[audit,build]);
  assert.equal(live.working[0].head.id,'current');
  assert.equal(live.working[1].origin.id,'bom');
  assert.notEqual(live.working[0].head.y,live.working[1].pos.y);
  assert.deepEqual(live.ids,['bom','current']);
  const pinned=show('draft',null,[audit,build]);
  assert.equal(pinned.working[0].head,undefined);
  assert.ok(pinned.working[0].pos.x>pinned.cards[1].current.x);
  assert.deepEqual(pinned.ids,['bom','draft']);
});

test('paused snapshots ignore live hints and never infer a ledger duration from a pause gap',()=>{
  const before={id:'before',partId:'body',step:{createdAt:1000,durationMs:500}};
  const after={id:'after',partId:'body',parents:[before],step:{createdAt:60000}};
  const node={partId:'body',stage:'clay',startedAt:1000};
  const info=computeTraceTimings([before,after],{parts:[{...node,status:'running'}]},
    {running:false,startedAt:500,activeNodes:[node],inferDurations:false});
  assert.deepEqual(info.activeList,[]);
  assert.equal(info.runStartMs,null);
  assert.equal(info.branches.get('body').completedMs,500);
  assert.equal(info.stepMs.has('after'),false);
});

test('hybrid layout places organic tripo_mesh and hard-surface clay -> tripo_retexture in parallel lanes', () => {
  const show = graph([
    ['bom','bom'],
    ['whole','whole_views','',['bom']],
    ['softViews','part_views','hair',['whole']],
    ['softMesh','tripo_mesh','hair',['softViews']],
    ['hardViews','part_views','sword',['whole']],
    ['hardClay','clay','sword',['hardViews']],
    ['hardTex','tripo_retexture','sword',['hardClay']],
    ['join','assembly','',['softMesh','hardTex']],
    ['done','final','',['join']],
  ]);
  const res = show('done');
  assert.deepEqual(res.ids, ['bom','whole','softViews','softMesh','hardViews','hardClay','hardTex','join','done']);
  const byId = new Map(res.cards.map(c => [c.current.id, c.current]));
  assert.equal(byId.get('softViews').y === byId.get('softMesh').y, true);
  assert.equal(byId.get('hardViews').y === byId.get('hardClay').y, true);
  assert.equal(byId.get('hardClay').y === byId.get('hardTex').y, true);
  assert.notEqual(byId.get('softMesh').y, byId.get('hardTex').y);
  assert.ok(byId.get('hardClay').x < byId.get('hardTex').x);
  assert.ok(byId.get('hardTex').x < byId.get('join').x);
});
