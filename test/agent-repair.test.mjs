import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepairTracker} from '../scripts/agent-repair.mjs';

function build(id,score,stage='clay',partId='head',parent='views') {
  return [{id,score,stage,partId,parent},{id,stage,partId,pathIds:[parent,id],fingerprint:`fp-${id}`}];
}

test('two unsuccessful repairs rotate only this part, retaining the earliest best selection',()=>{
  const tracker = createRepairTracker();
  tracker.remember('head','original');
  tracker.remember('body','other');
  const [best,choice] = build('a',80);
  assert.deepEqual(tracker.observe(best,choice),{best,choice,rolledBack:false,rotate:false,stale:0});
  assert.equal(tracker.conversation('head'),'original');
  const worse = build('b',70);
  assert.deepEqual(tracker.observe(...worse),{best,choice,rolledBack:true,rotate:false,stale:1});
  assert.equal(tracker.conversation('head'),'original');
  const tie = build('c',80);
  assert.deepEqual(tracker.observe(...tie),{best,choice,rolledBack:true,rotate:true,stale:2});
  assert.equal(tracker.conversation('head'),'');
  assert.equal(tracker.conversation('body'),'other');
  tracker.remember('head','fresh');
  for (const repeat of [tie,worse,[best,choice]]) {
    const result = tracker.observe(...repeat);
    assert.equal(result.stale,2);
    assert.equal(result.rotate,false);
  }
  assert.equal(tracker.observe(...build('d',79)).stale,1);
  assert.equal(tracker.conversation('head'),'fresh');
  assert.equal(tracker.observe(...build('e',null)).rotate,true);
  assert.equal(tracker.conversation('head'),'');
});

test('finite scores beat missing scores, improvement resets the streak and snapshots the full choice',()=>{
  const {observe} = createRepairTracker();
  observe(...build('a',null));
  assert.equal(observe(...build('b',undefined)).stale,1);
  const [best,choice] = build('c',0);
  const result = observe(best,choice);
  assert.deepEqual(result,{best,choice,rolledBack:false,rotate:false,stale:0});
  choice.pathIds.push('d');
  result.choice.pathIds.pop();
  assert.deepEqual(observe(...build('d',null)),{
    best,choice:build('c',0)[1],rolledBack:true,rotate:false,stale:1
  });
  assert.equal(observe(...build('e',10)).stale,0);
  assert.equal(observe(...build('f',9)).stale,1);
});

test('runs, parts, stages and upstream lineages have independent bests and streaks',()=>{
  const first = createRepairTracker();
  const second = createRepairTracker();
  first.remember('head','shared');
  first.observe(...build('a',90),'views');
  first.observe(...build('b',85),'views');
  assert.equal(first.observe(...build('c',30,'coloring','head','a'),'a').best.id,'c');
  assert.equal(first.observe(...build('d',20,'clay','head','new-views'),'new-views').best.id,'d');
  assert.equal(first.conversation('head'),'shared');
  assert.equal(first.observe(...build('e',10,'clay','body'),'views').best.id,'e');
  assert.equal(second.conversation('head'),'');
  assert.equal(second.observe(...build('f',5),'views').best.id,'f');
  const resumed = first.observe(...build('g',86,'clay','head','a'),'views');
  assert.equal(resumed.best.id,'a');
  assert.equal(resumed.rotate,true);
});
