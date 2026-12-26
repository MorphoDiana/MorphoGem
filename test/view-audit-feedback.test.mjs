import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {productionBudget} from '../public/production-budget.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {stageAuditStatus,viewAuditIssues,writeStageAudit} from '../scripts/agent-quality.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';

const png=encodeRgbaPng(8,8,Buffer.alloc(256,255));
const policyDigest=digest('policy'),gateDigest=digest('gate');
const audit={model:'fixture',track:'cli',passed:false,board:png};
const veto={passed:false,hardVeto:true,score:null};
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-view-audit-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
async function review(dir,fields) {
  const receipt={id:uuid(),stage:'whole_views'};
  const folder=path.join(dir,receipt.id);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt));
  const result=await writeStageAudit(dir,receipt,{},{
    policyDigest,gateDigest,reviews:{audit:{...audit,...fields}},
  });
  const file=path.join(dir,'audit-'+receipt.id+'.json');
  return {receipt,result,file,record:JSON.parse(await fs.readFile(file,'utf8'))};
}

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
