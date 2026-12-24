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

test('minGain preserves micro-improvements as best while rotating stagnant conversations',()=>{
  const tracker = createRepairTracker({minGain: 0.8});
  tracker.remember('citadel','conv-1');
  tracker.observe(...build('c1',41.1,'clay','citadel'));
  assert.equal(tracker.observe(...build('c2',42.0,'clay','citadel')).stale,0); // +0.9 >= 0.8 resets stale
  const r3 = tracker.observe(...build('c3',41.9,'clay','citadel'));
  assert.equal(r3.rolledBack,true);
  assert.equal(r3.stale,1);
  const r4 = tracker.observe(...build('c4',42.5,'clay','citadel')); // +0.5 > 0 updates best, but < 0.8 triggers rotation!
  assert.equal(r4.best.id,'c4');
  assert.equal(r4.rolledBack,false);
  assert.equal(r4.rotate,true);
  assert.equal(tracker.conversation('citadel'),'');
});

test('non-vetoed repairs supersede higher-scored vetoed checkpoints and resist vetoed regressions',()=>{
  const tracker = createRepairTracker({minGain: 0.8});
  const r1 = tracker.observe(...build('flat95',95,'clay','turret'),'views',{vetoed:true});
  assert.equal(r1.best.id,'flat95');
  assert.equal(r1.stale,1);
  // Real 3D volumetric fix scores 93 (< 95), yet clears the veto so it MUST become best!
  const r2 = tracker.observe(...build('vol93',93,'clay','turret'),'views',{vetoed:false});
  assert.equal(r2.best.id,'vol93');
  assert.equal(r2.rolledBack,false);
  assert.equal(r2.stale,0);
  // Another flat-extruded 97 vetoed build MUST roll back to vol93!
  const r3 = tracker.observe(...build('flat97',97,'clay','turret'),'views',{vetoed:true});
  assert.equal(r3.best.id,'vol93');
  assert.equal(r3.rolledBack,true);
});

test('RepairTracker and compareQuality agree on unscored-to-vetoed fallback and scriptScore tie-breaks (P2-06)',async ()=>{
  const {compareQuality} = await import('../scripts/agent-quality.mjs');
  const tracker = createRepairTracker({minGain: 0.8});
  // 1) Unscored first build -> finite vetoed build becomes fallback best without resetting stale
  const r0 = tracker.observe(...build('unscored',null,'clay','hull'),'v1');
  assert.equal(r0.best.id,'unscored');
  const r1 = tracker.observe(...build('veto80',80,'clay','hull'),'v1',{vetoed:true});
  assert.equal(r1.best.id,'veto80');
  assert.equal(r1.rolledBack,false);
  assert.ok(r1.stale >= 1);

  // 2) Equal effectiveScore (90.0), higher deterministic scriptScore (96 vs 90) wins in BOTH compareQuality and RepairTracker
  const qA = {qualitySource:'dual_track',effectiveScore:90,fusedScore:90,scoringBase:90,passed:true,hardVeto:false};
  const qB = {qualitySource:'dual_track',effectiveScore:90,fusedScore:90,scoringBase:96,passed:true,hardVeto:false};
  assert.ok(compareQuality({id:'B',resolvedQuality:qB},{id:'A',resolvedQuality:qA}) > 0);
  const tracker2 = createRepairTracker({minGain: 0.8});
  tracker2.observe(...build('A',90,'clay','wing'),'v2',{quality:qA});
  const rB = tracker2.observe(...build('B',96,'clay','wing'),'v2',{quality:qB});
  assert.equal(rB.best.id,'B');
  assert.equal(rB.rolledBack,false);
});
