import test from 'node:test';
import assert from 'node:assert/strict';
import {layout, targetParts} from '../public/agent-flow-layout.mjs';

function graph(steps) {
  const rows = steps.map(([id,stage,partId='',parents=[],run])=>({
    id,stage,partId,step:{run},children:[],hasParent:!!parents.length,parents
  }));
  const get = id=>rows.find(r=>r.id===id);
  for (const row of rows) {
    row.parents = row.parents.map(get);
    for (const parent of row.parents) parent.children.push(row);
  }
  return (id,parallel)=>{
    const result = layout(rows,get(id),new Map(),parallel);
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
