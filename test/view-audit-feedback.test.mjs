import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {productionBudget} from '../public/production-budget.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {stageAuditStatus,viewAuditIssues,viewRepairs,writeStageAudit} from '../scripts/agent-quality.mjs';
import {auditCheckpoint,viewAuditPrompt,prepareWorkerReferences} from '../scripts/agent-studio-workers.mjs';
import {encodeRgbaPng,decodePngToRgba} from '../scripts/mask-and-ratio-guides.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';

const png=encodeRgbaPng(8,8,Buffer.alloc(256,255));
const policyDigest=digest('policy'),gateDigest=digest('gate');
const audit={model:'fixture',track:'cli',passed:false,board:png};
const veto={passed:false,hardVeto:true,score:null};
test('part generation and its independent critic receive the same isolated target without a mask',()=>{
  const part={id:'base',description:'blue plinth',dimensions:[.8,.4,.24],placement:{position:[7,8,9]}};
  const source={stage:'whole_views',images:{back:'b',top:'t',left:'l',front:'f',right:'r'}};
  const visual=prepareWorkerReferences({stage:'part_design',part,source,primary:[{}],upstream:[{},{},{},{},{}]});
  const prompt=visual.prompt('Brief','design');
  assert.match(prompt,/Reference 2 is the assembled front/);
  assert.match(prompt,/Reference 4 is the assembled top/);
  assert.doesNotMatch(prompt,/Reference 6/);
  for (const stage of ['part_design','part_views']) {
    const review=viewAuditPrompt({stage,partId:part.id},1,true,null,null,part);
    for (const text of [prompt,review]) {
      assert.match(text,/blue plinth/);
      assert.match(text,/\[0\.8,0\.4,0\.24\]/);
      assert.doesNotMatch(text,/placement|7,8,9/);
    }
    assert.match(review,/Missing neighboring parts are expected/);
    if (stage==='part_design') {
      assert.match(review,/ONE isolated design/);
      assert.doesNotMatch(review,/missing views and mirrored handedness/);
    }
    assert.doesNotMatch(viewAuditPrompt({stage,partId:'other'},1,true,null,null,part),/blue plinth/);
  }
});
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-view-audit-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
async function review(dir,fields,images) {
  const receipt={id:uuid(),stage:'whole_views',...(images && {images})};
  const folder=path.join(dir,receipt.id);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt));
  const result=await writeStageAudit(dir,receipt,{},{
    policyDigest,gateDigest,reviews:{audit:{...audit,...fields}},
  });
  const file=path.join(dir,'audit-'+receipt.id+'.json');
  return {receipt,result,file,record:JSON.parse(await fs.readFile(file,'utf8'))};
}

const defect={severity:'major',area:'alignment',issue:'[left] [box 0.1,0.2,0.6,0.7] Offset hinge',fix:'Center the hinge.'};
const repair={role:'left',area:defect.area,issue:defect.issue,fix:defect.fix,box:[0.1,0.2,0.6,0.7]};
test('whole-view audit pins local boxes and preserves camera and legacy direction-only feedback',async t=>{
  const dir=await temp(t),images={left:'left.png',front:'front.png',back:'back.png'};
  const prompt=viewAuditPrompt({stage:'whole_views',images},1,true);
  assert.match(prompt,/\[left\] \[box 0\.1,0\.2,0\.6,0\.7\]/);
  assert.match(prompt,/\[camera\]/);
  const camera={area:'orientation',issue:'[front] [camera] tilted',fix:'Level the camera.'};
  const legacy={area:'color',issue:'Back too dark',fix:'Match the artwork.'};
  const defects=[defect,camera,legacy,{...defect,issue:'Uncertain view'}];
  const {receipt,result,record}=await review(dir,{issues:defects.map(d=>d.area),defects},images);
  assert.deepEqual(record.viewRepairs,[repair,{...camera,role:'front'},{...legacy,role:'back'}]);
  assert.deepEqual(viewRepairs([{...defect,issue:'[left] [box 0, .2, 1, .8] crease'}],['left'])[0].box,[0,.2,1,.8]);
  assert.deepEqual(result.repairs,record.viewRepairs);
  assert.deepEqual(await stageAuditStatus(dir,receipt,{},policyDigest,gateDigest,record.snapshotDigest),result);
  assert.deepEqual(await stageAuditStatus(dir,receipt,{},policyDigest,digest('other')),veto);
});

test('an invalid explicit repair box rejects the review instead of allowing a whole-view edit',async t=>{
  const dir=await temp(t);
  for (const issue of [
    '[left] [box -0.1,0,1,1]', '[left] [box 0,0,1.1,1]', '[left] [box 0.5,0,0.5,1]',
    '[left] [box 0,0.7,1,0.2]', '[left] [box 0,0,1,1]', '[left] [box 0,NaN,0.6,1]',
    '[left] [box 0,,0.5,0.7]', '[left] [box 0,0.5,1]', '[left] [box 0,0,0.5,1',
    '[left] [camera] [box 0,0,0.5,1]', '[left] [box 0,0,0.5,1] [box 0,0,0.3,1]',
    '[right] [box 0,0,0.5,1]', '[box 0,0,0.5,1]', '[left] '+'x'.repeat(500)+' [box bad]',
  ]) assert.throws(()=>viewRepairs([{...defect,issue}],['left']),{code:'AUDIT_INVALID'},issue);
  assert.throws(()=>viewRepairs([{...repair,box:[0,0,0.5,1]}],['left']),{code:'AUDIT_INVALID'});
  await assert.rejects(review(dir,{issues:['alignment'],defects:[{...defect,issue:'[left] [box bad]'}]},
    {left:'left.png'}),{code:'AUDIT_INVALID'});
  assert.ok(!(await fs.readdir(dir)).some(name=>name.startsWith('audit-')));
});

test('part audit pins local boxes and includes its parent design only within review limits',async t=>{
  const dir=await temp(t),part={partId:'arm',partName:'Arm'};
  const designPng=encodeRgbaPng(8,8,Buffer.alloc(256,173));
  await fs.writeFile(path.join(dir,'design.png'),designPng);
  await fs.writeFile(path.join(dir,'view.png'),png);
  const design=await recordArtifact(dir,uuid(),{stage:'part_design',...part,images:{design:'design.png'}});
  const images=Object.fromEntries(['front','left','right','back'].map(k=>[k,'view.png']));
  const referenceBlocks=[{type:'image',mimeType:'image/png',data:png.toString('base64')}];
  for (const [limits,count] of [[{},6],[{maxImages:5},5],[{maxBytes:5*png.length},5]]) {
    const receipt=await recordArtifact(dir,uuid(),{stage:'part_views',...part,images},{parent:design.id});
    const result=await auditCheckpoint({dir,settings:{},policyDigest,gateDigest,referenceBlocks,assertCurrent(){},
      job:{kind:'audit_only',status:'running',epoch:0,sourceId:receipt.id,stage:receipt.stage,partId:part.partId,
        checkpointDigest:digest(receipt)},
      capabilities:{protocol:1,model:'fixture',track:'cli',vision:{tested:true,input:'blocks',...limits}},
      async invoke({prompt,blocks,tools}) {
        assert.deepEqual(tools,[]);
        assert.equal(blocks.length,count);
        assert.equal(blocks[0],referenceBlocks[0]);
        assert.ok(blocks.slice(-4).every(b=>b.data===png.toString('base64')));
        assert.match(prompt,/\[left\] \[box /);
        assert.ok(prompt.includes('image '+(count-3)+' = back'));
        if (count===6) {
          assert.match(prompt,/Image 2 is the approved design/);
          const {rgba}=decodePngToRgba(Buffer.from(blocks[1].data,'base64'));
          assert.deepEqual([...rgba.slice(0,4)],[199,199,199,255]);
          assert.deepEqual(await fs.readFile(path.join(dir,'design.png')),designPng);
        } else assert.doesNotMatch(prompt,/approved design/);
        return {response:JSON.stringify({role:'audit',summary:'Offset hinge',recommendation:'repair',defects:[defect]})};
      }});
    assert.deepEqual(result.repairs,[repair]);
    assert.deepEqual(await stageAuditStatus(dir,receipt,{},policyDigest,gateDigest,result.auditRef),result);
    const snapshot=JSON.parse(await fs.readFile(path.join(dir,'review-'+result.auditRef+'.json'),'utf8'));
    assert.deepEqual(snapshot.viewRepairs,[repair]);
  }
});

test('rejected view feedback is an immutable, receipt-, policy- and gate-bound set of codes',async t=>{
  const dir=await temp(t);
  const issues=['identity','scale','orientation','silhouette','color','occlusion','alignment','missing_views','handedness'];
  assert.deepEqual(viewAuditIssues,issues);
  assert.ok(Object.isFrozen(viewAuditIssues));
  const {result,record,receipt,file}=await review(dir,{issues:[null,{},...issues,...issues,'extra','COLOR',['scale']]});
  assert.deepEqual(result,{...veto,issues,auditRef:record.snapshotDigest});
  const snapshot=JSON.parse(await fs.readFile(path.join(dir,'review-'+record.snapshotDigest+'.json'),'utf8'));
  assert.deepEqual(snapshot.reviewIssues,issues);
  assert.equal(digest(snapshot),record.snapshotDigest);
  assert.deepEqual(await stageAuditStatus(dir,receipt,{},digest('other'),gateDigest),veto);
  assert.deepEqual(await stageAuditStatus(dir,receipt,{},policyDigest,null),veto);
  assert.deepEqual(await stageAuditStatus(dir,{...receipt,extra:true},{},policyDigest,gateDigest),veto);
  const read=pin=>stageAuditStatus(dir,receipt,{},policyDigest,gateDigest,pin);
  await assert.rejects(read(digest('wrong pin')),{code:'AUDIT_INVALID'});
  await fs.writeFile(file,JSON.stringify({...record,reviewIssues:['color']}));
  await assert.rejects(read(),{code:'AUDIT_INVALID'});
  await fs.writeFile(file,JSON.stringify(record));
  await fs.writeFile(path.join(dir,'review-'+record.boards.audit+'.png'),'changed');
  await assert.rejects(read(),{code:'AUDIT_INVALID'});
});

test('older reviews, invalid lists, and accepted views do not supply repair hints',async t=>{
  const dir=await temp(t);
  for (const fields of [{},{issues:'identity'},{issues:[false,'other',{}]},{passed:true,issues:['scale']}]) {
    const {record,result}=await review(dir,fields);
    assert.equal(Object.hasOwn(record,'reviewIssues'),false);
    assert.deepEqual(result,fields.passed?{passed:true,auditRef:record.snapshotDigest}:veto);
  }
  const receipt={id:uuid(),stage:'whole_views'};
  await fs.writeFile(path.join(dir,'audit-'+receipt.id+'.json'),JSON.stringify({
    id:receipt.id,hardVeto:true,reviewPassed:false,reviewIssues:['scale'],
  }));
  assert.deepEqual(await stageAuditStatus(dir,receipt,{},policyDigest,gateDigest),veto);
});

test('the host records only verified issues on the vetoed whole-view checkpoint',async t=>{
  const projectDir=await temp(t),projectPath=path.join(projectDir,'fixture.mgem');
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const w=await agentWorkspace(projectPath,{initialize:true});
  const {dir,projectId,inputVersion,inputDigest,workspaceKey,settings}=w;
  const taskId=uuid(),budget=productionBudget({jobs:10,minutes:10,usd:0,tripo:0});
  await fs.writeFile(path.join(dir,'image.png'),png);
  let receipt;
  const backend=createMasterBackend({projectPath,executors:{async produce(job) {
    const images=Object.fromEntries(['front','left','right','back'].map(k=>[k,'image.png']));
    receipt=await recordArtifact(dir,job.jobId,{stage:'whole_views',images},{parent:job.sourceId});
    return {ok:true,head:{id:receipt.id},issues:['color']};
  }}});
  backend.executors.audit_only=async job=>{
    await writeStageAudit(dir,receipt,settings,{policyDigest:job.policyDigest,gateDigest:job.gateDigest,
      reviews:{audit:{...audit,issues:['scale','unknown','scale','alignment']}}});
    return {ok:true,head:{id:receipt.id},issues:['color']};
  };
  const c=createMasterController({...backend,projectId,taskId,projectDir,inputVersion,inputDigest,workspaceKey,settings,budget});
  async function call(action,args) {
    const {revision,epoch}=await c.ledger.state();
    const reply=await c.handle({projectId,taskId,role:'scheduler',epoch,turnId:uuid()},
      {v:1,action,args,projectId,taskId,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(reply.ok,reply.error?.code);
    return reply.data;
  }
  await call('plan',{goal:'Fixture',target:'whole_views',wholeViews:'required',bomConfirmation:'auto',
    intent:'production',budget,proposedBom:{parts:[{id:'body',name:'Body',surfaceType:'hard_surface'}]}});
  async function advance() {
    const {planId,pendingDecision}=await c.ledger.state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:1,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
    return c.ledger.state();
  }
  const first=await advance();
  assert.equal(first.audits[receipt.id],'missing');
  assert.equal(first.details[receipt.id].quality.issues,undefined);
  const second=await advance(),id=receipt.id;
  assert.equal(second.audits[id],'failed');
  assert.equal(second.heads[id].hardVeto,true);
  assert.deepEqual(second.details[id].quality,{...veto,issues:['scale','alignment'],reasons:['QUALITY_FAILED']});
  const record=JSON.parse(await fs.readFile(path.join(dir,'audit-'+id+'.json'),'utf8'));
  assert.equal(second.auditRefs[id],record.snapshotDigest);
});
