import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {frontPhase, getViewKeysForNode, nodeStatus, registerGraphDocument, selectAgyStageExecution, viewsAuditPassed} from '../public/node-graph.mjs';
import {buildGraphStatusSummary, buildStageSessionPrompt} from '../public/node-graph-prompts.mjs';
import {styleFields, evaluateStyle} from '../public/style-policy.mjs';
import {frontRegions,hasCountConflict,verifyFrontStructure} from '../public/front-policy.mjs';
import {exportInputsForProject, prepareViewsAuditForNode, writeViewsAuditToProject} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/node-graph-cli.mjs',import.meta.url));
const scores = () => Object.fromEntries(styleFields.map(k => [k,96]));
const checks = () => ({orthographic:96,regions:Object.fromEntries(frontRegions.map(k => [k,{source:`${k} blue panel`,candidate:`${k} blue panel matched`,fidelity:96,counts:[]}]))});

test('front: inconsistent counts, weak regions, projection and unresolved holes cap optimistic visual scores',()=>{
  const style=evaluateStyle(['front'],{front:scores()});
  const grade=(c,geometry={})=>verifyFrontStructure({checks:c,geometry,style,threshold:95,evidence:'visible',defects:[]}).style;
  assert.ok(grade(checks()).passed);
  assert.throws(()=>grade({}),/frontChecks/);
  const low=checks(); low.regions.upper.fidelity=78;
  assert.equal(grade(low).structure,78);
  const mismatch=checks(); mismatch.regions.middle.counts=[{label:'missiles',source:3,candidate:6}];
  assert.equal(grade(mismatch).passed,false);
  assert.equal(grade(checks(),{blocking:true,structureCap:84}).structure,84);
  assert.equal(grade({...checks(),orthographic:94}).passed,false);
  assert.throws(()=>grade(checks(),{upperHoles:{count:2}}),/upperOpenings/);
  assert.equal(grade({...checks(),upperOpenings:'uncertain'},{upperHoles:{count:2}}).passed,false);
  assert.ok(hasCountConflict('两侧红头火箭巢绘为2排6枚（原画与top为单排3枚），属极细微细节差'));
  assert.ok(!hasCountConflict('候选有3枚（原画为3枚）'));
});
const visual = {cross_view_alignment:96,mirror_orientation:96,design_fidelity:96,ortho_purity:96,detail_albedo_consistency:96};
function pixels(color) {
  const rgba = new Uint8Array(96*96*4);
  for (let y=12;y<84;y++) for (let x=18;x<78;x++) rgba.set([...color,255],(y*96+x)*4);
  return encodeRgbaPng(96,96,rgba);
}

test('style has independent structure, palette and rendering gates per angle', () => {
  assert.throws(() => evaluateStyle(['front'],{front:{...scores(),tone:'90'}}), /tone/);
  for (const change of [{structure:89},{palette:89},{linework:0}]) {
    const r=evaluateStyle(['front','side'],{front:scores(),side:{...scores(),...change}});
    assert.equal(r.passed,false);
    assert.deepEqual([...new Set(r.failures.map(f=>f.view))],['side']);
  }
  const r=evaluateStyle(['front'],{front:scores()},{ok:true,views:{front:{status:'inconclusive',colorScore:null,styleScore:null}}},{frontOnly:true});
  assert.equal(r.color,96);
});

test('full workflow: single front, fresh review, immutable anchor, individual style veto, recheck and confirmation',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-画风-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'test.mgem'), cfg=path.join(dir,'register.json'), audit=path.join(dir,'audit.json');
  const project=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map();
  const graph=project.nodeGraph, source=graph.nodes.find(n=>n.type==='source_image'), whole=graph.nodes.find(n=>n.type==='balance_views');
  const id=whole.id;
  whole.params.viewCount=3;
  const original=pixels([28,58,130]);
  source.data.image=await registerGraphDocument(project,files,'source.png',original);
  await fs.writeFile(file,(await packProject(project,files)).bytes);
  await fs.writeFile(path.join(dir,'blue.png'),original);
  await fs.writeFile(path.join(dir,'washed.png'),pixels([145,159,183]));
  const current=async()=>{
    const p=(await unpackProject(await fs.readFile(file))).project;
    const g=p.nodeGraph, n=g.nodes.find(k=>k.id===id);
    const summary=buildGraphStatusSummary(p).nodes.find(k=>k.id===id);
    return {g,n,phase:frontPhase(g,n),summary,stage:selectAgyStageExecution(g,null).stage,
      prompt:(stage='views',extra={})=>buildStageSessionPrompt({stage,project:p,projectDir:dir,projectPath:file,targetNodeIds:[id],...extra})};
  };
  const register=async (views,extra={})=>{
    await fs.writeFile(cfg,JSON.stringify({input:file,nodes:[{nodeId:id,views,...extra}]}));
    return run(process.execPath,[cli,'register-views',cfg,file]);
  };
  const prepare=()=>prepareViewsAuditForNode(file,id,dir);
  const grade=async(item,mods={})=>{
    await fs.writeFile(audit,JSON.stringify({signature:item.quantMetrics.signature,frontChecks:checks(),
      styleScores:Object.fromEntries(item.viewKeys.map(k=>[k,scores()])),
      dimensionScores:visual,viewEvidence:Object.fromEntries(item.viewKeys.map(k=>[k,`${k}: blue body`])),...mods}));
    return writeViewsAuditToProject(file,id,audit,{metricsPath:item.metrics_path});
  };
  const first=await current();
  assert.equal(first.phase,'generate');
  const exportedInputs=await exportInputsForProject(file,dir,{styleTargets:[id]});
  const plan=first.prompt('views',{exportedInputs});
  assert.match(plan,/--front-only/);
  assert.match(plan,/#1C3A82/);
  assert.doesNotMatch(plan,/_raw_(side|back)/);
  await assert.rejects(register({front:'blue.png',back:'blue.png'}),/front alone/);
  await register({front:'washed.png'});
  const pending=await current();
  assert.equal(pending.stage,'scoring');
  assert.equal(pending.summary.frontPhase,'audit');
  assert.equal(pending.summary.viewsAuditPassed,false);
  const bad=await prepare();
  assert.equal(bad.frontOnly,true);
  const review=pending.prompt('scoring',{viewsAuditInputs:[bad]});
  assert.match(review,/styleScores/);
  assert.doesNotMatch(review,/cross_view_alignment/);
  const washed=await grade(bad);
  assert.equal(washed.frontAudit.passed,false);
  assert.ok(washed.frontAudit.measured.blocking);
  const repair=await current();
  assert.equal(repair.phase,'repair');
  assert.match(repair.prompt(),/global_washout/);
  await assert.rejects(register({side:'blue.png'}),/approved front/);
  await register({front:'blue.png'});
  await assert.rejects(grade(bad),/Stale front/);
  const good=await prepare();
  await assert.rejects(grade(good,{styleScores:{}}),/styleScores.front/);
  assert.equal((await grade(good)).next,'generate_remaining');
  const locked=await current();
  assert.equal(locked.stage,'views');
  assert.equal(locked.phase,'locked');
  assert.match(locked.prompt(),/--lock-front/);
  assert.doesNotMatch(locked.prompt(),/_raw_front/);
  const frontSha256=locked.n.data.views.front.sha256;
  await assert.rejects(register({front:'washed.png'}),/locked/);
  await assert.rejects(register({side:'blue.png'},{frontSha256:'stale'}),/stale/);
  await register({side:'blue.png',back:'blue.png'},{frontSha256});
  const full=await prepare();
  assert.deepEqual(full.viewKeys,['front','side','back']);
  const fail=await grade(full,{styleScores:{front:scores(),side:{...scores(),palette:70},back:scores()},
    defects:[{view:'front',severity:.55,code:'MISSING_PART'}]});
  assert.equal(fail.viewsAudit.passed,false);
  assert.deepEqual(fail.viewsAudit.repairViews,['side']);
  const rework=await current();
  assert.match(rework.prompt(),/_raw_side/);
  assert.doesNotMatch(rework.prompt(),/_raw_(front|back)/);
  await assert.rejects(register({side:'blue.png',back:'blue.png'},{frontSha256}),/Repair only/);
  await assert.rejects(register({front:'washed.png'}),/locked/);
  await register({side:'washed.png'},{frontSha256});
  const worse=await grade(await prepare(),{styleScores:{front:scores(),side:{...scores(),palette:30},back:scores()}});
  assert.equal(worse.restored,true);
  assert.equal((await current()).n.data.views.side.sha256,frontSha256);
  await register({side:'blue.png'},{frontSha256});
  assert.equal((await grade(await prepare())).viewsAudit.passed,true);
  const result=await current();
  assert.ok(viewsAuditPassed(result.n,result.g));
  assert.equal(nodeStatus(result.g,id).needsConfirm,true);
  assert.equal(result.n.data.views.front.sha256,frontSha256);
  result.g.nodes.find(n=>n.type==='style_ref').data.image={sha256:'different'};
  assert.equal(frontPhase(result.g,result.n),'audit');
  assert.ok(!viewsAuditPassed(result.n,result.g));
  assert.equal(getViewKeysForNode(result.n).length,3);
  await register({front:'washed.png'},{replaceFront:true});
  const retry=await current();
  assert.equal(retry.phase,'audit');
  assert.equal(retry.n.data.views.side,undefined);
  assert.equal(retry.n.data.previousViewSet.front.sha256,frontSha256);
  assert.ok(retry.n.data.previousViewSet.side.path);
  const rollback=await grade(await prepare());
  assert.equal(rollback.restored,true);
  const best=await current();
  assert.equal(best.phase,'locked');
  assert.equal(best.n.data.views.front.sha256,frontSha256);
  assert.ok(best.n.data.views.back.path && best.n.data.views.side.path);
  assert.ok(viewsAuditPassed(best.n,best.g));
});
