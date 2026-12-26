import assert from 'node:assert/strict';
import test from 'node:test';
import {assemblyModelingBrief,clayModelingBrief,masterModelingContext,planPrompt} from '../scripts/agent-model-plan.mjs';
import {bomPartGeometry} from '../scripts/agent-artifacts.mjs';
import {assertBindingProof,bindingProof} from '../scripts/agent-route.mjs';
import {buildProviderToolSchemas,digest} from '../scripts/master-schema.mjs';

test('scheduler, plan/revise tools, local builders and assembly share Blender axes',()=>{
  const instructions=[masterModelingContext().modelingInstructions,masterModelingContext({},true).modelingInstructions,
    planPrompt({},false),assemblyModelingBrief()];
  for(const flatStrings of [false,true]) {
    const tools=buildProviderToolSchemas({flatStrings});
    const plan=tools.find(t=>t.name==='master_plan').inputSchema.properties;
    const revise=tools.find(t=>t.name==='master_revise').inputSchema.oneOf.find(b=>b.properties.kind.const==='bom').properties;
    instructions.push(plan[flatStrings?'proposedBomJson':'proposedBom'].description,
      revise[flatStrings?'partsJson':'parts'].description);
  }
  for(const text of instructions) {
    assert.match(text,/world XYZ.+bottom-center/);
    assert.match(text,/XYZ Euler in degrees, yaw around Z/);
  }
  const local=clayModelingBrief({});
  for(const text of [...instructions,local]) {
    assert.match(text,/Z-up, front -Y, back \+Y, object left \+X.+object right -X/);
    assert.match(text,/metres.+\[width, depth, height\]/);
  }
  assert.match(local,/Z in \[0,H\].+Leave placement/);
  assert.match(assemblyModelingBrief(),/already mirrored/);
});

test('only omitted mirror geometry inherits the reflected world transform, keeping the original BOM intact',()=>{
  const left={id:'left',dimensions:[1,2,3],placement:{position:[4,-5,6],rotation:[10,20,30],scale:0.8}};
  const right={id:'right',mirrorOf:'left',mountBase:'body'};
  const parts=[left,right],original=structuredClone(parts);
  assert.deepEqual(bomPartGeometry(right,parts),{
    dimensions:[1,2,3],placement:{position:[-4,-5,6],rotation:[10,-20,-30],scale:0.8},
    mirrorOf:'left',mirrorAxis:'x',mountBase:'body'
  });
  const placed={...right,placement:{position:[-4,-4,6]}};
  assert.deepEqual(bomPartGeometry(placed,parts).placement,placed.placement);
  assert.deepEqual(bomPartGeometry({id:'body'},parts),{});
  assert.deepEqual(parts,original);
});

test('whole-view evidence follows BOM transforms while legacy evidence stays on its original BOM',()=>{
  const part={id:'base',name:'Base',placement:{position:[0,0,0]}};
  const state={bom:{parts:[part]},settings:{},semanticDigest:'input',plan:{routes:{},wholeViews:'required'},
    projectId:'p',workspaceKey:'w',inputVersion:'v',inputDigest:'d',activeBomId:'one',
    heads:{one:{stage:'bom',digest:'signed-1'},two:{stage:'bom',digest:'signed-2'}},
    strategies:{},bindingProofs:{}};
  const head={id:'views',stage:'whole_views',digest:'receipt'};
  const proof=bindingProof(state,head);
  state.bindingProofs[head.id]=proof;
  state.activeBomId='two';
  assertBindingProof(state,head);
  for (const placement of [{position:[0,2,0]},{position:[0,0,0],rotation:[0,0,30]},{position:[0,0,0],scale:2}]) {
    const copy=structuredClone(state);
    copy.bom.parts[0].placement=placement;
    assert.throws(()=>assertBindingProof(copy,head),{code:'LINEAGE_INVALID'});
  }
  const semanticDigest=digest(['input',null,'','whole_views',[['base','Base',null,null,null,null,null,null]],null,null,'',[],'keep']);
  state.bindingProofs[head.id]={...proof,semanticDigest,
    dependencyDigest:digest(['p','w','v','d',semanticDigest,'views','receipt',[],null])};
  assert.throws(()=>assertBindingProof(state,head),{code:'LINEAGE_INVALID'});
  state.activeBomId='one';
  assertBindingProof(state,head);
});
