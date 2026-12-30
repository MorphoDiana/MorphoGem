import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultDeliveryMode,modelSettings,projectSettings} from '../public/agent-model-settings.mjs';
import {productionBudget,productionDefaults,productionSettings} from '../public/production-budget.mjs';
import {createNode,nodeStatus} from '../public/node-graph.mjs';
import {setLocale} from '../public/i18n.mjs';

test('new-task clay defaults do not rewrite legacy graph settings or force a route on historical reads',()=>{
  const node=createNode('agent_settings',0,0);
  const graph={nodes:[node]};
  const legacy=projectSettings(graph);
  assert.ok(!Object.hasOwn(legacy,'deliveryMode'));
  assert.ok(!Object.hasOwn(modelSettings({}),'deliveryMode'));
  assert.equal(legacy.deliveryMode??defaultDeliveryMode,'assembled_clay');
  assert.deepEqual(productionSettings(legacy,false),legacy);
  const before=JSON.stringify(legacy);
  node.params.deliveryMode='assembled_clay';
  const updated=projectSettings(graph);
  assert.equal(JSON.stringify(productionSettings(updated,false,null)),before);
  assert.deepEqual(productionSettings(updated,true,null),productionSettings(legacy,true));
  assert.equal(updated.deliveryMode,'assembled_clay');
});

test('explicit delivery overrides keep task-specific routes and preserve project values',()=>{
  const full=Object.freeze(modelSettings({deliveryMode:'full',coloringThreshold:75,materialThreshold:80}));
  const clay=productionSettings(full,false,'assembled_clay');
  assert.deepEqual(clay,{...full,deliveryMode:'assembled_clay',localModelingOnly:true,hardSurfaceColoring:'blender'});
  const projectClay=Object.freeze({...full,deliveryMode:'assembled_clay'});
  assert.deepEqual(productionSettings(projectClay,false),clay);
  assert.deepEqual(productionSettings(projectClay,false,'full'),full);
  assert.deepEqual(productionSettings(projectClay,true,'full'),{...full,localModelingOnly:true,hardSurfaceColoring:'blender'});
  const legacyBudget=productionBudget({...productionDefaults,tripo:7});
  assert.equal(legacyBudget.maxTripoCalls,7);
  assert.deepEqual(productionBudget({...productionDefaults,deliveryMode:'full',tripo:7}),legacyBudget);
  assert.equal(productionBudget({...productionDefaults,deliveryMode:'assembled_clay'}).maxTripoCalls,0);
  assert.equal(productionBudget({...productionDefaults,deliveryMode:'assembled_clay',tripo:1}),null);
});

test('unknown delivery modes cannot authorize a task',()=>{
  for (const deliveryMode of ['',false,'clay',null,1,['full']]) {
    assert.throws(()=>modelSettings({deliveryMode}),/deliveryMode/);
    if (deliveryMode!==null) assert.throws(()=>productionSettings({},true,deliveryMode),/deliveryMode/);
    assert.equal(productionBudget({...productionDefaults,deliveryMode}),null);
  }
});

test('new-task node status uses the selected route without changing stored settings',()=>{
  for (const locale of ['en','zh-CN']) {
    setLocale(locale);
    const node=createNode('agent_settings',0,0,{topology:'quad',lowPoly:true});
    const status=()=>nodeStatus({nodes:[node]},node.id).label;
    assert.match(status(),locale==='en' ? /Quad.*Assembled clay.*high \+ low/ : /四边面.*纯白模.*高\+低模/);
    assert.ok(!Object.hasOwn(node.params,'deliveryMode'));
    node.params.deliveryMode='full';
    assert.match(status(),/Tripo/);
    node.params.hardSurfaceColoring='blender';
    assert.match(status(),locale==='en' ? /Local color/ : /本地上色/);
  }
});
