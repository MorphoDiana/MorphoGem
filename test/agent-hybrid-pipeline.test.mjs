import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {connectedAssemblyMeshes,connectedAssemblyGuide} from '../public/node-graph.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {agentCommand,checkpoint,meshSourceIssue} from '../scripts/blender-agent.mjs';
import {detectResumableParallelBatch,runParallelParts} from '../scripts/agent-parallel.mjs';
import {publishUnifiedPartsToGraph} from '../scripts/agent-projection.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {fileState} from '../server/server-project-tx.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {readReceipt} from '../scripts/agent-route.mjs';
import {requiredAudits,writeStageAudit} from '../scripts/agent-quality.mjs';
import {stageRubric,evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {agentWorkspaceKey,createBlenderRun,agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {readAgentTrace,readAgentTraceModel} from '../server/server-agent-trace.mjs';
import {createAgySessionManager,findAgyCliExecutable} from '../server/server-agy-cli.mjs';
import {TripoPausedError} from '../scripts/agent-tripo.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const png = encodeRgbaPng(1,1,Uint8Array.of(255,0,0,255));
const fbx = Buffer.alloc(80);
fbx.write('Kaydara FBX Binary  \0');
fbx.writeUInt32LE(7400,23);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const angles = ['front','left','right','back'];
const bom = [{id:'body',name:'Body',surfaceType:'organic'},{id:'cap',name:'Cap',surfaceType:'hard_surface'}];

async function fixture(t,parts=bom,host=false,deliveryMode) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-hybrid-pipeline-'));
  const old = process.env.MORPHOGEM_NO_BLENDER;
  process.env.MORPHOGEM_NO_BLENDER = '1';
  t.after(async () => {
    if (old == null) delete process.env.MORPHOGEM_NO_BLENDER;
    else process.env.MORPHOGEM_NO_BLENDER = old;
    await fs.rm(projectDir,{recursive:true,force:true,maxRetries:3});
  });
  const projectPath = path.join(projectDir,'hybrid.mgem');
  const project = createNewProject();
  if (deliveryMode) project.nodeGraph.nodes.find(n=>n.type==='agent_settings').params.deliveryMode=deliveryMode;
  const config = {projectDir,projectPath,appRoot:process.cwd(),userMessage:'build',assertCurrent(){},callTripo:(...args)=>options.callTripo(...args)};
  if (host) await fs.writeFile(projectPath,(await packProject(project)).bytes);
  const job = host && await createBlenderRun(config);
  const dir = host ? job.env.MORPHOGEM_AGENT_DIR : projectDir;
  const run = job?.run || randomUUID();
  const base = await recordArtifact(dir,run,{stage:'bom',parts});
  await agentCommand(dir,run,'select',base.id);
  const views = {};
  for (const angle of angles) {
    views[angle] = path.join(dir,angle+'.png');
    await fs.writeFile(views[angle],png);
  }
  const calls = [], workers = [], roles = new Set();
  const audited = new Set();
  const options = {dir,draftDir:dir,run,settings:modelSettings({concurrency:2}),audited,assertCurrent(){},
    onState(batch) {
      for (const p of batch.parts) if (p.activeRole === 'tripo') roles.add(p.activeStage);
    },
    async execute({part:{partId,runId},current,sequence}) {
      assert.ok(!sequence.some(s => s.startsWith('tripo')));
      const stage = sequence[0];
      workers.push(partId+'/'+stage);
      let id;
      if (stage === 'part_design' || stage === 'part_views') {
        const images = stage === 'part_design' ? {design:'front.png'} : Object.fromEntries(angles.map(k => [k,k+'.png']));
        ({id} = await recordArtifact(dir,runId,{stage,images,partId,partName:partId},{parent:current.id}));
      } else {
        id = randomUUID();
        const folder = path.join(dir,id);
        await fs.mkdir(folder);
        await fs.writeFile(path.join(folder,'model.fbx'),fbx);
        await fs.writeFile(path.join(folder,'build.py'),'# mock');
        await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({id,stage,partId,createdBy:runId,
          parent:current.id,viewId:current.stage === 'part_views' ? current.id : current.viewId,
          faces:6,score:99,createdAt:new Date().toISOString(),sha256:hash(fbx),resources:{'build.py':hash('# mock')}}));
        audited.add(id);
      }
      await agentCommand(dir,runId,'select',id);
    },
    async callTripo(action,params) {
      if (action === 'status') return {loggedIn:true};
      calls.push(action);
      const hard = action === 'retexture';
      if (hard) assert.deepEqual(await fs.readFile(params.filePath),fbx);
      for (const role of angles) assert.deepEqual(await fs.readFile(params[role+(hard ? 'Png' : '')]),png);
      const file = path.join(params.outputDir,'export.fbx'), texture = path.join(params.outputDir,'color.png');
      await fs.writeFile(file,fbx);
      await fs.writeFile(texture,png);
      return {modelId:action,faces:6,fbx:file,resources:[texture]};
    }};
  return {dir,options,calls,workers,roles,views,config,project,job,base};
}

test('host generates organic mesh and retextures approved clay without dispatching Tripo workers',async t => {
  const {dir,options,calls,workers,roles} = await fixture(t);
  const batch = await runParallelParts(options);
  assert.deepEqual(calls.sort(),['generate_and_export','retexture']);
  assert.deepEqual(roles,new Set(['tripo_mesh','tripo_retexture']));
  assert.deepEqual(workers.sort(),['body/part_design','body/part_views','cap/clay','cap/part_design','cap/part_views']);
  const [body,cap] = await Promise.all(batch.parts.map(p => checkpoint(dir,p.headId)));
  assert.equal(body.stage,'tripo_mesh');
  assert.equal(body.parent,body.viewId);
  assert.equal(body.previewPath,'');
  assert.equal(cap.stage,'tripo_retexture');
  assert.equal((await checkpoint(dir,cap.parent)).stage,'clay');
  const {steps} = await readAgentTrace(dir);
  assert.deepEqual(steps.find(s=>s.stage==='bom').parts.map(p=>p.surfaceType),['organic','hard_surface']);
  for (const mesh of [body,cap]) {
    const step = steps.find(s=>s.id===mesh.id);
    assert.equal(step.stage,mesh.stage);
    assert.equal(step.surfaceType,mesh.surfaceType);
    assert.equal(step.tripoModelId,mesh.tripoModelId);
    const zip = await readAgentTraceModel(dir,mesh.id);
    assert.ok(Buffer.from(zip).includes(fbx));
    assert.ok(Buffer.from(zip).includes(png));
  }
  const components = [body,cap].map(({id,partId}) => ({id,partId}));
  assert.equal(await meshSourceIssue(dir,{stage:'assembly',components},options.settings),null);
  // A single-part delivery has its own run. The batch run still requires a join.
  const standalone = randomUUID();
  await agentCommand(dir,standalone,'select',body.id);
  const final = await agentCommand(dir,standalone,'final');
  assert.equal((await checkpoint(dir,final.id)).tripoModelId,body.tripoModelId);
  await fs.writeFile(cap.texturePaths[0],'changed');
  await assert.rejects(checkpoint(dir,cap.id),/changed/);
  await assert.rejects(meshSourceIssue(dir,{stage:'assembly',components},options.settings),/changed/);
});

test('mirrors reuse the primary Tripo route without additional remote calls',async t => {
  const mirrors = bom.map(p => ({...p,id:p.id+'2',name:p.name+'2',mirrorOf:p.id}));
  const {dir,options,calls} = await fixture(t,[...bom,...mirrors]);
  const stages = [];
  const batch = await runParallelParts({...options,async mirror({sourceId,partId,parentId,run}) {
    const source = await checkpoint(dir,sourceId);
    stages.push([partId,source.stage]);
    const id = randomUUID();
    const folder = path.join(dir,id);
    await fs.cp(path.join(dir,sourceId),folder,{recursive:true});
    const receipt = {...JSON.parse(await fs.readFile(path.join(folder,'receipt.json'),'utf8')),
      id,partId,createdBy:run,parent:parentId,parents:[parentId,sourceId],viewId:null,mirroredFrom:sourceId,mirrorAxis:'x'};
    await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt));
    return checkpoint(dir,id);
  }});
  assert.equal(calls.length,2);
  assert.deepEqual(stages,[['body2','tripo_mesh'],['cap2','clay'],['cap2','tripo_retexture']]);
  const components = batch.parts.map(p => ({id:p.headId,partId:p.partId}));
  assert.equal(await meshSourceIssue(dir,{stage:'assembly',components},options.settings),null);
});

test('login and daemon pauses preserve part views and clay, then resume without workers',async t => {
  const {dir,options,workers,calls} = await fixture(t);
  for (const [code,result] of [['TRIPO_AUTH_REQUIRED',{loggedIn:false}],['TRIPO_UNAVAILABLE',{available:false}]]) {
    await assert.rejects(runParallelParts({...options,callTripo:async () => result}),
      e => e instanceof TripoPausedError && e.code === code);
    options.resume = await detectResumableParallelBatch(dir,options.settings);
    assert.deepEqual(options.resume.plans.get('body').sequence,['tripo_mesh']);
    assert.deepEqual(options.resume.plans.get('cap').sequence,['tripo_retexture']);
    options.run = randomUUID();
  }
  workers.length = 0;
  await runParallelParts(options);
  assert.deepEqual(workers,[]);
  assert.equal(calls.length,2);
  const done = await detectResumableParallelBatch(dir,options.settings);
  assert.ok([...done.plans.values()].every(p => p.alreadyCompleted));
  const changed = await detectResumableParallelBatch(dir,{...options.settings,hardSurfaceColoring:'blender'});
  assert.deepEqual(changed.plans.get('cap').sequence,['coloring','material']);
});

test('mixed outputs publish as independent meshes, keep IDs on update and commit atomically',async t => {
  const {dir,options,views} = await fixture(t,[...bom,{id:'legacy',name:'Legacy'}]);
  const batch = await runParallelParts(options);
  const parts = await Promise.all(batch.parts.map(async p => ({...await checkpoint(dir,p.headId),views})));
  parts[1].sourceClay = await checkpoint(dir,parts[1].parent);
  const projectPath = path.join(dir,'test.mgem');
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const placement = {position:[1,2,3],rotation:[0,1,0],scale:[0.5,1,1000]};
  const args = {parts,wholeViews:views,targetHeight:2,placements:{cap:placement}};
  const first = await publishUnifiedPartsToGraph(projectPath,args);
  const before = await unpackProject(await fs.readFile(projectPath));
  const second = await publishUnifiedPartsToGraph(projectPath,{...args,placements:{}});
  assert.deepEqual(first,second);
  const saved = await fs.readFile(projectPath);
  const {project,files} = await unpackProject(saved);
  const graph = project.nodeGraph;
  assert.equal(graph.nodes.length,before.project.nodeGraph.nodes.length);
  assert.equal(project.documents.length,before.project.documents.length);
  assert.ok(connectedAssemblyGuide(graph).front.sha256);
  const meshes = connectedAssemblyMeshes(graph);
  assert.deepEqual(meshes.map(m => m.sourceType),['tripo_mesh','tripo_retexture','blender_model']);
  assert.equal(meshes[2].candidate.stage,'material');
  assert.deepEqual(project.placements[meshes[1].meshNodeId],placement);
  for (const {meshNodeId,candidate} of meshes) {
    assert.ok(project.placements[meshNodeId]);
    assert.ok(files.has(candidate.path));
    assert.equal(candidate.normalization.height,2);
  }
  assert.equal(meshes[1].candidate.tripoModelId,'retexture');
  assert.ok(files.has(meshes[0].candidate.resources[0].path));
  const base = graph.nodes.find(n => n.type === 'blender_model' && n.data.unifiedPartId === 'cap');
  assert.ok(graph.edges.some(e => e.fromNode === base.id && e.toNode === meshes[1].meshNodeId && e.toPort === 'mesh'));
  for (const scale of [[0,1,1],[1,2],[1,1,1001],[1,'2',3],-1]) {
    await assert.rejects(publishUnifiedPartsToGraph(projectPath,{...args,placements:{cap:{scale}}}),/Invalid placement/);
  }
  await assert.rejects(publishUnifiedPartsToGraph(projectPath,{...args,assertCurrent(){throw Error('stopped');}}),/stopped/);
  assert.deepEqual(await fs.readFile(projectPath),saved);
});

test('only enabled proportions add a ruler and change workspace identity',async t=>{
  const {config,project,job} = await fixture(t,bom,true);
  const save = async spec=>{
    project.nodeGraph.proportionSpec = spec;
    await fs.writeFile(config.projectPath,(await packProject(project)).bytes);
    return createBlenderRun(config);
  };
  const file = run=>path.join(run.env.MORPHOGEM_AGENT_DIR,'proportion_ruler_guide.png');
  const spec = {enabled:true,headRatio:7.2,shoulderWidth:2.1,waistWidth:1.2,hipWidth:1.6};
  const off = await save({...spec,enabled:false});
  assert.equal(off.key,job.key);
  assert.equal(off.key,hash(path.resolve(config.projectPath)).slice(0,16));
  assert.doesNotMatch(off.prompt(1,1),/proportion_ruler_guide/);
  await assert.rejects(fs.access(file(off)),{code:'ENOENT'});
  const on = await save(spec);
  assert.notEqual(on.key,off.key);
  assert.equal(on.key,await agentWorkspaceKey(config.projectPath));
  const guide = await fs.readFile(file(on));
  assert.deepEqual([guide.readUInt32BE(16),guide.readUInt32BE(20)],[1024,1024]);
  assert.match(on.prompt(1,1),/proportion_ruler_guide.png.*7\.2.*2\.1\/1\.2\/1\.6/);
  assert.notEqual((await save({...spec,headRatio:6})).key,on.key);
  assert.equal((await save({...spec,enabled:false})).key,job.key);
});

test('P0-03 P0-10 fanOut hands off both routes with verified views and placements in the same workspace',async t=>{
  const {job,dir,config,options,calls} = await fixture(t,bom,true);
  const before=await fs.readFile(config.projectPath);
  const w=await agentWorkspace(config.projectPath),taskId=randomUUID(),projectId=w.projectId;
  const budget={maxDecisionTurns:12,maxModelRequests:60,maxToolCalls:60,maxJobs:60,maxParallel:2,maxAttemptsPerStage:5,
    maxTokens:10000,maxImages:20,maxTripoCalls:3,maxCostMicros:0,maxActiveMs:60000};
  const ctx={taskId,projectId,epoch:0};
  const results=new Map();
  const backend=createMasterBackend({projectPath:config.projectPath,executors:{produce:j=>({ok:true,head:{id:results.get(j.partId+':'+j.stage)}})}});
  const controller=createMasterController({...backend,...ctx,workspaceKey:w.workspaceKey,inputVersion:w.inputVersion,
    settings:w.settings,inputDigest:w.inputDigest,projectDir:config.projectDir,budget,policy:{feeAuthorized:true}});
  const state=controller.ledger.state;
  async function call(action,args) {
    const reply=await controller.handle({...ctx,role:'scheduler',turnId:randomUUID()},
      {v:1,action,args,taskId,projectId,idempotencyKey:randomUUID(),expectedRevision:(await state()).revision});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    return reply.data;
  }
  await call('plan',{goal:'mixed',intent:'production',bomConfirmation:'auto',wholeViews:'required',
    target:'final',budget,proposedBom:{parts:bom}});
  const base=(await state()).bom;
  await agentCommand(dir,job.run,'select',base.id);
  await fs.writeFile(path.join(dir,'top.png'),png);
  const images = Object.fromEntries([...angles,'top'].map(k=>[k,k+'.png']));
  const whole = await recordArtifact(dir,job.run,{stage:'whole_views',images},{parent:base.id});
  await agentCommand(dir,job.run,'select',whole.id);
  const built=await runParallelParts({...options,async execute(args) {
    await fs.writeFile(path.join(args.folder,'placement.json'),JSON.stringify({position:[1,2,3]}));
    await options.execute(args);
  }});
  const batch=await job.fanOut(built);
  assert.equal(batch.phase,'join');
  assert.deepEqual(await fs.readFile(config.projectPath),before);
  assert.equal(batch.parts.length,2);
  assert.equal(calls.length,2);
  assert.deepEqual(batch.components[0].position,[1,2,3]);
  const {parts:components} = JSON.parse(await fs.readFile(path.join(dir,'join.json'),'utf8'));
  components[0].position = [4,5,6];
  const id = randomUUID(), folder = path.join(dir,id);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder,'model.fbx'),fbx);
  await fs.writeFile(path.join(folder,'build.py'),'# mock assembly');
  await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({
    id,stage:'assembly',createdBy:job.run,createdAt:new Date().toISOString(),faces:12,components,
    parent:components[0].id,parents:components.map(c=>c.id),sha256:hash(fbx),resources:{'build.py':hash('# mock assembly')}
  }));
  await agentCommand(dir,job.run,'select',id);
  const final = await agentCommand(dir,job.run,'final');
  const result = await job.finishTurn();
  assert.equal(result.deliverable,true,result.feedback);
  assert.deepEqual(await fs.readFile(config.projectPath),before);
  const policyDigest=(await state()).policyDigest;
  // Mock only the visual reviewer. The host still hashes each receipt and verifies the full disk closure.
  async function bind(id) {
    if (!id || id===base.id) return;
    const r=await readReceipt(dir,id);
    const key=(r.partId||null)+':'+r.stage;
    if (results.has(key)) return;
    results.set(key,id);
    const role=requiredAudits(r)[0];
    const rubric=Object.fromEntries((stageRubric(r.stage)?.keys??[]).map(k=>[k,10]));
    const review={model:'mock',track:'api',board:png,passed:true};
    if (role==='blind_audit') review.verdict=evaluateBlindCriticResponse(r.stage,'123456',{proof:'123456',rubric,defects:[]});
    const gateDigest=r.viewId?digest([r.viewId,fileState(path.join(dir,'view-gates',r.viewId,'view_gate.json')).hash]):null;
    await writeStageAudit(dir,r,w.settings,{policyDigest,gateDigest,reviews:{[role]:review}});
    await bind(r.parent);
  }
  await bind(final.id);
  for (const c of components) await bind(c.id);
  for (const phase of ['WHOLE_VIEWS_READY','join','final','publish']) {
    const s=await state();
    const {operation}=await call('advance',{planId:s.planId,decisionId:s.pendingDecision.decisionId,until:'next_milestone',maxJobs:20});
    await controller.runOperation(operation.operationId);
    const next=await state();
    assert.equal(next.pendingDecision?.evidence.phase??next.pendingDecision?.kind,phase,
      JSON.stringify([next.pendingReasons,next.operations[operation.operationId].jobs.map(j=>[j.stage,j.errorCode])]));
    assert.deepEqual(await fs.readFile(config.projectPath),before);
  }
  const {revision,userGate:g}=await state();
  await controller.deliverTrustedEvent({...ctx,trusted:true,source:'ui'},{type:'UserDecision',eventId:randomUUID(),
    scope:g.kind,option:'approve',authorizationId:randomUUID(),expectedRevision:revision,gateId:g.gateId,
    decisionId:g.decisionId,evidenceDigest:g.evidenceDigest,expiresAt:new Date(Date.now()+60000).toISOString()});
  assert.deepEqual(await fs.readFile(config.projectPath),before);
  assert.ok((await call('verify',{scope:'delivery',checkpointId:final.id,evidenceDigest:g.evidenceDigest})).published);
  const updated = (await unpackProject(await fs.readFile(config.projectPath))).project;
  const graph=updated.nodeGraph,meshes=connectedAssemblyMeshes(graph);
  assert.ok(connectedAssemblyGuide(graph).front.sha256);
  assert.ok(connectedAssemblyGuide(graph).top.sha256);
  assert.deepEqual(meshes.map(m=>m.sourceType),['tripo_mesh','tripo_retexture']);
  assert.equal(graph.nodes.filter(n=>n.type==='part_views' && n.data.views.back).length,2);
  assert.equal(await agentWorkspaceKey(config.projectPath),job.key);
  assert.equal(fileState(config.projectPath).hash,(await state()).published.digest);
  assert.deepEqual(updated.placements[meshes[0].meshNodeId].position,[4,5,6]);
  assert.equal(connectedAssemblyMeshes(updated.nodeGraph).length,2);
  assert.equal(result.asset.id,final.id);
  const trace = await readAgentTrace(dir);
  assert.ok(!trace.steps.find(s=>s.id===final.id).audit?.hardVeto);
  const exported = await job.executeHostAction({type:'export_checkpoints',ids:[components[0].id],formats:['fbx']});
  assert.deepEqual(await fs.readFile(path.join(exported.exportDir,exported.items[0].fbxFile)),fbx);
  const cap = await checkpoint(dir,components[1].id);
  await fs.writeFile(path.join(dir,cap.parent,'model.fbx'),'changed');
  const blocked = await job.finishTurn();
  assert.equal(blocked.deliverable,false);
  assert.equal(blocked.action,'pause');
});

test('autonomous master persists a resumable Tripo login pause and honors explicit single-turn mode',async t=>{
  const {config,options,project} = await fixture(t,bom,true,'full');
  const callTripo = async ()=>({loggedIn:false});
  await assert.rejects(runParallelParts({...options,callTripo}),{code:'TRIPO_AUTH_REQUIRED'});
  const cli = path.join(config.projectDir,'mock-agy.mjs');
  await fs.writeFile(cli,`for await (const chunk of process.stdin) {}
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'test',response:'<!-- MORPHOGEM_DISPATCH -->'}}));`);
  for (const [key,value] of Object.entries({MORPHOGEM_AGY_CLI:cli,MORPHOGEM_SETTINGS_FILE:path.join(config.projectDir,'settings.json')})) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(()=>{if (old == null) delete process.env[key]; else process.env[key]=old;});
  }
  assert.equal(await findAgyCliExecutable(),cli);
  const active = {path:config.projectPath,id:project.id};
  const mgr = createAgySessionManager({sessionMgr:{getState:()=>({active})},callTripo});
  t.after(()=>mgr.close());
  for (const params of [{},{goalMode:false}]) {
    const result = await mgr.runMasterSession({blenderAgent:true,userMessage:'resume',...params});
    assert.equal(result.ok,true);
    assert.equal(result.goalMode,params.goalMode !== false);
    assert.match(result.session.lastPrompt,params.goalMode === false ? /1\/1\./ : /1\/unlimited\./);
    assert.equal(result.goalStatus,'tripo_auth_required');
    const {master} = JSON.parse(await fs.readFile(path.join(config.projectDir,'work','agy-sessions.json'),'utf8'));
    assert.equal(master.goalStatus,result.goalStatus);
    assert.equal(master.status,'completed');
    assert.equal(master.traceStatus,'waiting_user');
    assert.ok(master.logs.some(x=>x.kind==='system' && /TRIPO_AUTH_REQUIRED.*登录/.test(x.text)));
  }
});
