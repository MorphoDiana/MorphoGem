import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareWorkerReferences,viewAuditPrompt} from '../scripts/agent-studio-workers.mjs';
import {automaticInstructions} from '../server/server-master-controller.mjs';
import {digest} from '../scripts/master-schema.mjs';

test('camera instructions survive builder paraphrases and use the Blender convention',()=>{
  const strategy='Align the antenna and the hatch on every elevation.';
  const design=prepareWorkerReferences({stage:'part_design',primary:[],upstream:[],strategy});
  assert.ok(design.prompt('shortened','design').includes(strategy));
  assert.equal(design.prompt(strategy,'design').split(strategy).length,2);
  assert.doesNotMatch(design.prompt('shortened','design'),/Required camera/);
  for (const stage of ['whole_views','part_views']) {
    const visual=prepareWorkerReferences({stage,source:{stage:'bom',dimensions:[4,2,2]},primary:[],upstream:[],strategy});
    assert.match(visual.guide,/front points screen LEFT/);
    for (const [role,camera] of [['left',/camera at \+X looking -X, front \(-Y\) on screen LEFT/],
      ['right',/camera at -X looking \+X, front \(-Y\) on screen RIGHT/],
      ['front',/camera at -Y looking \+Y/],['back',/camera at \+Y looking -Y/]]) {
      const prompt=visual.prompt('shortened',role);
      assert.match(prompt,camera);
      assert.ok(prompt.includes(strategy));
      assert.equal(visual.prompt(strategy,role).split(strategy).length,2);
      assert.doesNotMatch(prompt,/generated FRONT/);
      assert.match(visual.prompt('shortened',role,true),/generated FRONT/);
    }
  }
});

test('auditors see the actual manifest order, including nonstandard reference counts',()=>{
  const asset={stage:'whole_views',images:{back:'b.png',front:'f.png',left:'l.png',right:'r.png'}};
  for(const api of [true,false]) {
    const prompt=viewAuditPrompt(asset,2,api);
    assert.match(prompt,/image 3 = back, image 4 = front, image 5 = left, image 6 = right/);
    assert.match(prompt,/front points screen LEFT/);
    assert.match(prompt,/handedness/);
    assert.match(prompt,api?/"recommendation"/:/"passed":false/);
  }
  assert.doesNotMatch(viewAuditPrompt({stage:'part_design',images:{'ignore-me':'x'}},1,true),/ignore-me|points screen/);
});

test('only offer verified findings for the current veto, without starting a second plan',()=>{
  const state={plan:{},pendingDecision:{reasons:['QUALITY_FAILED'],allowed:['revise'],evidence:{heads:[{id:'a'},{id:'b'}]}},
    details:{a:{quality:{hardVeto:true,issues:['orientation']}},b:{quality:{hardVeto:true,issues:['scale']}}},
    heads:{a:{id:'a',stage:'whole_views',hardVeto:true},b:{id:'b',stage:'whole_views',hardVeto:true}},
    bindings:{'root:whole_views':'a'},audits:{a:'failed',b:'failed'},auditRefs:{a:digest('verified')}};
  assert.match(automaticInstructions({}).instruction,/master_plan/);
  const result=automaticInstructions(state);
  assert.doesNotMatch(result.instruction,/master_plan/);
  assert.match(result.instruction,/master_revise.+master_advance/);
  assert.deepEqual(result.reviewIssues,[{id:'a',stage:'whole_views',partId:null,issues:['orientation']}]);
  state.pendingDecision={kind:'STALE',reasons:['NO_PROGRESS'],allowed:['revise'],
    evidence:{candidates:[{id:'b'},{id:'a',stage:'bad input'}]}};
  state.auditRefs.b=digest('old review');
  state.details.a.quality.issues.push('raw feedback','orientation');
  assert.deepEqual(automaticInstructions(state).reviewIssues,result.reviewIssues);
  delete state.auditRefs.a;
  assert.deepEqual(automaticInstructions(state).reviewIssues,[]);
  state.userGate={kind:'fee'};
  assert.doesNotMatch(automaticInstructions(state).instruction,/master_revise/);
});
