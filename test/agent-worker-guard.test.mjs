import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {agentCommand} from '../scripts/blender-agent.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {savePolicy} from '../scripts/agent-quality.mjs';
import {createStudioWorkers} from '../scripts/agent-studio-workers.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {createBlenderRun} from '../server/server-blender-agent.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';

async function workspace(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-turn-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}

test('scheduler and audit are read-only; two simultaneous builds cannot use one worker turn',async t=>{
  const dir=await workspace(t),run=randomUUID();
  await savePolicy(dir,run,modelSettings());
  for (const key of ['MORPHOGEM_AGENT_ROLE','MORPHOGEM_BUILD_TURN']) {
    const previous=process.env[key];
    t.after(()=>{if(previous===undefined) delete process.env[key]; else process.env[key]=previous;});
  }
  for (const role of ['scheduler','audit']) {
    process.env.MORPHOGEM_AGENT_ROLE=role;
    await agentCommand(dir,run,'status');
    for (const cmd of ['select','build','assemble','inspect','record','final']) {
      await assert.rejects(agentCommand(dir,run,cmd),/only read status/);
    }
  }
  process.env.MORPHOGEM_AGENT_ROLE='builder';
  process.env.MORPHOGEM_BUILD_TURN=randomUUID();
  // Both have missing clay, so neither request actually invokes Blender.
  const results=await Promise.allSettled([agentCommand(dir,run,'coloring'),agentCommand(dir,run,'coloring')]);
  assert.equal(results.filter(r=>/independent audit/.test(r.reason?.message)).length,1);
  assert.equal(results.filter(r=>/first complete clay/.test(r.reason?.message)).length,1);
});

test('P0-03 only the authorized scheduler control plane records a BOM',async t=>{
  const projectDir=await workspace(t),projectId='local',taskId=randomUUID();
  const budget={maxDecisionTurns:5,maxModelRequests:8,maxToolCalls:8,maxJobs:5,maxParallel:1,maxAttemptsPerStage:2,
    maxTokens:200,maxImages:5,maxTripoCalls:0,maxCostMicros:0,maxActiveMs:10000};
  const c=createMasterController({projectDir,projectId,taskId,budget,authorize:ctx=>ctx.source==='host'});
  const ctx={projectId,taskId,role:'scheduler',turnId:randomUUID(),epoch:0};
  const request={v:1,projectId,taskId,idempotencyKey:randomUUID(),expectedRevision:0,action:'plan',args:{
    budget,goal:'check',intent:'analysis_only',target:'bom',wholeViews:'skip',bomConfirmation:'required',
    proposedBom:{parts:[{id:'body',name:'Body',surfaceType:'hard_surface'}]}}};
  assert.equal((await c.handle(ctx,request)).error.code,'FORBIDDEN');
  for (const role of ['audit','blind_audit','builder'])
    assert.equal((await c.handle({...ctx,role,source:'host'},request)).error.code,'FORBIDDEN');
  assert.equal((await c.ledger.state()).activeBomId,null);
  const result=await c.handle({...ctx,source:'host'},request);
  assert.equal(result.data.decision.kind,'BOM_READY');
  assert.equal((await c.ledger.state()).state,'WAITING_USER');
});

test('a failed independent review cannot be skipped by a transport retry or a success response',async t=>{
  const projectDir=await workspace(t),projectPath=path.join(projectDir,'source.mgem');
  const {bytes}=await packProject(createNewProject());
  await fs.writeFile(projectPath,bytes);
  const job=await createBlenderRun({projectDir,projectPath,appRoot:process.cwd(),assertCurrent(){}});
  const dir=job.env.MORPHOGEM_AGENT_DIR;
  const {createHash}=await import('node:crypto');
  const hash=b=>createHash('sha256').update(b).digest('hex');
  let audits=0;
  const workers=createStudioWorkers({dir,assertCurrent(){},log(){},async invoke({env,convId}) {
    if (env.MORPHOGEM_AGENT_ROLE==='audit') {
      assert.equal(convId,'');
      audits++;
      throw Error('audit unavailable');
    }
    const id=randomUUID(), out=path.join(dir,id), mesh=Buffer.alloc(80);
    mesh.write('Kaydara FBX Binary  \0');mesh.writeUInt32LE(7400,23);
    await fs.mkdir(out);
    await fs.writeFile(path.join(out,'model.fbx'),mesh);
    await fs.writeFile(path.join(out,'build.py'),'# draft');
    await fs.writeFile(path.join(out,'receipt.json'),JSON.stringify({id,stage:'clay',score:99,createdBy:job.run,
      faces:6,sha256:hash(mesh),resources:{'build.py':hash('# draft')}}));
    await agentCommand(dir,job.run,'select',id);
    return {conversationId:'builder',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'};
  }});
  assert.throws(()=>job.workerTask(1,1),{code:'SCOPE_DENIED'});
  await assert.rejects(workers.work(job.workerTask({kind:'produce',status:'running',operationId:randomUUID(),
    jobId:randomUUID(),baseDigest:'a'.repeat(64),stage:'clay'})),/audit unavailable/);
  assert.equal(audits,1);
  await assert.rejects(job.finishTurn(workers.audited),/Missing independent audit/);
  assert.deepEqual(await fs.readFile(projectPath),Buffer.from(bytes));
});
