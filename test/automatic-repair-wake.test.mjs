import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {productionBudget,productionDefaults} from '../public/production-budget.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {digest} from '../scripts/master-schema.mjs';

async function repair(t,mode) {
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-repair-wake-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:4}));
  const ctx={projectId:'local',taskId:uuid(),role:'scheduler',epoch:0};
  const jobs={revise:3,manual:2,jobsLimit:2}[mode]??productionDefaults.jobs;
  const budget=productionBudget({...productionDefaults,jobs});
  const policy={automaticProduction:mode!=='manual',deliveryAuthorized:true};
  const failed=head=>({ok:true,head,hardVeto:true,
    fingerprint:mode==='produceLimit'?head.digest:digest('same views'),auditRef:digest('verified review'),
    detail:{quality:{passed:false,hardVeto:true,issues:['orientation']}}});
  let candidate;
  const c=createMasterController({...ctx,projectDir,policy,budget,settings:{localModelingOnly:true},
    stageLimit:j=>mode==='auditLimit' && j.kind==='audit_only'?1:mode==='produceLimit'?4:Infinity,
    executors:{produce:job=>{
      candidate={id:uuid(),stage:job.stage,digest:digest(job.jobId),passed:false};
      return mode==='auditLimit'?{ok:true,head:candidate,missingAudit:true}:failed(candidate);
    },audit_only:()=>failed(candidate)}});
  const call=async(action,args)=>{
    const {revision}=await c.ledger.state();
    const reply=await c.handle({...ctx,turnId:uuid()},{v:1,projectId:ctx.projectId,taskId:ctx.taskId,
      action,args,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(reply.ok,reply.error?.code);
    return reply.data;
  };
  const {planId}=await call('plan',{target:'final',intent:'production',goal:'Fixture',budget,
    wholeViews:'required',bomConfirmation:'auto',proposedBom:{parts:[{id:'part',name:'Part',surfaceType:'hard_surface'}]}});
  const count=mode==='stale'?3:mode==='produceLimit'?4:mode==='auditLimit'?2:1;
  for (let i=0;i<count;i++) {
    const {pendingDecision}=await c.ledger.state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:1,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
    if (mode==='auditLimit') {
      await c.wake({capabilities(){assert.fail('Unexpected scheduler call');}},{maxTurns:0});
      break;
    }
  }
  const before=await c.ledger.state();
  assert.equal(before.pendingDecision.kind,mode==='stale'?'STALE':'BATCH_EXCEPTION');
  const runtime=createMockAgentRuntime([async function* (turn,responses) {
    const prompt=JSON.parse(turn.messages.at(-1).content[0].text);
    if (policy.automaticProduction) assert.deepEqual(prompt.reviewIssues.map(row=>row.id),[before.bindings['root:whole_views']]);
    const revise=uuid();
    yield {type:'start'};
    yield {type:'tool_call',callId:revise,name:'master_revise',args:{kind:'strategy',reason:'Correct profile',
      stage:mode==='unrelated'?'part_design':'whole_views',brief:'Keep left profile facing left.',
      expectedRevision:before.revision,idempotencyKey:uuid()}};
    const answer=responses[0].result;
    assert.ok(answer.ok,answer.error?.code);
    yield {type:'tool_result',callId:revise,ok:true};
    if (mode==='advance' || mode==='pause') {
      const callId=uuid();
      const args=mode==='advance'?{planId:answer.data.planId,until:'one_stage',maxJobs:1}:{mode:'drain',reason:'Stop'};
      yield {type:'tool_call',callId,name:'master_'+mode,args:{...args,expectedRevision:answer.revision,idempotencyKey:uuid()}};
      assert.ok(responses[1].result.ok,responses[1].result.error?.code);
      yield {type:'tool_result',callId,ok:true};
    }
    yield {type:'end',reason:'stop',result:{role:'scheduler',text:'Reviewed',disposition:mode==='waiting'?'waiting':'reply'}};
  }]);
  await c.runDecisionTurn(runtime,{...ctx,wakeOnly:true});
  const after=await c.ledger.state();
  const retry=mode==='revise' || mode==='stale';
  const issue={produceLimit:'stage',auditLimit:'stage',jobsLimit:'task'}[mode];
  // Either view budget can block a replacement. At a known ceiling the
  // host pauses at settlement, without even charging a strategy turn.
  const alreadyStopped=issue==='stage';
  assert.equal(after.wakeQueue.filter(w=>w.status==='pending').length,retry?1:0);
  assert.equal(after.state,mode==='advance'?'RUNNING':mode==='pause'||issue?'PAUSED':'READY');
  assert.equal(after.revision,alreadyStopped?before.revision:
    before.revision+1+Number(!!issue || mode==='advance' || mode==='pause'));
  if (issue) {
    const reasons=alreadyStopped?['QUALITY_FAILED']:[];
    assert.deepEqual(after.pendingReasons,[...reasons,'BUDGET_EXHAUSTED']);
    assert.equal(after.pauseBudgetIssue,issue);
    assert.equal(after.pauseMode,'drain');
    assert.ok(after.pauseGateId);
    assert.deepEqual(after.meter.used.attempts,before.meter.used.attempts);
    const ui={...ctx,trusted:true,source:'ui',turnId:uuid()};
    const status=await c.handle(ui,{v:1,projectId:ctx.projectId,taskId:ctx.taskId,action:'status',args:{}});
    assert.equal(status.data.budgetIssue,issue);
    assert.equal(status.data.resumeGate,null);
    if (alreadyStopped) {
      assert.equal(before.state,'PAUSED');
      assert.equal(status.data.stageBudget.kind,mode==='auditLimit'?'audit_only':'produce');
      assert.equal(status.data.stageBudget.limit,mode==='auditLimit'?1:4);
      assert.equal(status.data.stageBudget.used,status.data.stageBudget.limit);
      assert.equal(status.data.stageBudget.viewRoundsExhausted,undefined);
      assert.equal(after.meter.used.decisionTurns,before.meter.used.decisionTurns);
    }
    await assert.rejects(c.deliverTrustedEvent(ui,{type:'UserDecision',eventId:uuid(),expectedRevision:after.revision,
      option:'resume',scope:'resume',gateId:after.pauseGateId,decisionId:after.pendingDecision?.decisionId??null,
      evidenceDigest:after.pendingDecision?.evidenceDigest??after.inputDigest,
      authorizationId:uuid(),expiresAt:'2099-01-01T00:00:00Z'}),{code:'BUDGET_EXHAUSTED'});
  }
  const end=await c.wake(runtime,{maxTurns:0});
  assert.equal(end.meter.used.jobs,count+Number(retry || mode==='advance'));
  assert.equal(runtime.turns.length,alreadyStopped?0:1);
  await runtime.close();
}

for (const mode of ['revise','stale','advance','pause','manual','unrelated','waiting','produceLimit','auditLimit','jobsLimit'])
  test('automatic view repair wake: '+mode,t=>repair(t,mode));
