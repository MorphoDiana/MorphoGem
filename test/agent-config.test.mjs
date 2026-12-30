import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {startMorphoGemServer} from '../server.mjs';
import {activeAgent,agentEnvironment,agentInvocation,cliConfig,subscriptionClient,cliCapability,resolveCliRoutes,resolveTracks,trackConfig} from '../server/server-agent-config.mjs';
import {readStageConfirmation} from '../public/ai-config.mjs';
import {buildProviderToolSchemas} from '../scripts/master-schema.mjs';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {createMasterLedger} from '../server/server-master-ledger.mjs';
import {createAgySessionManager} from '../server/server-agy-cli.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {createNode,registerGraphDocument} from '../public/node-graph.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {prepareWorkerReferences} from '../scripts/agent-studio-workers.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {aiKeys} from '../server/server-ai-keys.mjs';
import {writeSystemSettings} from '../server/server-blender.mjs';
import {useTestVault} from './agent-key-flow.test.mjs?fixture';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-cli-config '));
  const old = process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE = path.join(dir,'settings.json');
  t.after(async()=>{
    if (old) process.env.MORPHOGEM_SETTINGS_FILE=old;
    else delete process.env.MORPHOGEM_SETTINGS_FILE;
    await fs.rm(dir,{recursive:true,force:true});
  });
  return dir;
}
const noAgy = async()=>null;

test('folder and engine preferences merge even when saves overlap',async t=>{
  const dir = await temp(t);
  const target = process.env.MORPHOGEM_SETTINGS_FILE;
  await fs.writeFile(target, JSON.stringify({other:true}));
  await Promise.all([writeSystemSettings({projectsDirs:[dir]}), writeSystemSettings({agyModel:'local'}),
    writeSystemSettings({projectsDir:dir})]);
  assert.deepEqual(JSON.parse(await fs.readFile(target)), {other:true,projectsDirs:[dir],agyModel:'local',projectsDir:dir});
  await fs.writeFile(target, '{broken');
  await assert.rejects(writeSystemSettings({projectsDir:''}));
  assert.equal(await fs.readFile(target,'utf8'), '{broken');
});

test('profile summaries skip binary checks and a full display scan never pins subsequent runs', async t=>{
  const dir = await temp(t);
  const bin = path.join(dir, 'mock-agy.mjs');
  await fs.writeFile(bin,'// original');
  const oldHome = process.env.CODEX_HOME, oldPath = process.env.PATH;
  Object.assign(process.env,{CODEX_HOME:dir,PATH:dir});
  t.after(()=>{
    if (oldHome===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=oldHome;
    process.env.PATH=oldPath;
  });
  const find = async()=>bin;
  const realpath = t.mock.method(fs,'realpath');
  const reads = ()=>realpath.mock.calls.filter(call=>call.arguments[0]===bin).length;
  const summary = await cliConfig('cli-save',{id:'antigravity',model:'local',summary:true},find);
  assert.equal(summary.capabilities, undefined);
  assert.equal(summary.clis[0].detectedPath, bin);
  assert.equal(reads(),0);
  const list = await cliConfig('cli-list',{},find);
  assert.deepEqual(Object.keys(list.capabilities.antigravity), ['scheduler','builder','audit','blind_audit']);
  assert.equal(reads(),1);
  const agent = await subscriptionClient({id:'antigravity',role:'scheduler'},find);
  const first = await cliCapability(agent,'scheduler');
  await fs.writeFile(bin,'// modified');
  const second = await cliCapability(agent,'scheduler');
  assert.notEqual(first.key, second.key);
  assert.equal(reads(),3);
});

test('stage confirmation is opt-in, survives route updates and never falls back silently on read errors',async t=>{
  await temp(t);
  const request=t.mock.method(globalThis,'fetch',async (url,{body})=>{
    assert.equal(url,'/api/ai-config');
    const args=JSON.parse(body);
    assert.deepEqual(args,{action:'track-config',op:'get'});
    return Response.json(await trackConfig(args));
  });
  assert.equal((await resolveTracks()).confirmBeforeProduction,false);
  assert.equal(await readStageConfirmation(),false);
  await trackConfig({op:'save',confirmBeforeProduction:true});
  assert.equal((await resolveTracks()).confirmEachStage,false);
  assert.equal(await readStageConfirmation(),false);
  await trackConfig({op:'save',confirmBeforeProduction:false,confirmEachStage:true});
  await trackConfig({op:'save',workerRoute:{track:'cli',id:'codex'}});
  assert.equal((await resolveTracks()).confirmEachStage,true);
  assert.equal(await readStageConfirmation(),true);
  await assert.rejects(trackConfig({op:'save',confirmEachStage:'false'}),/Invalid track settings/);
  assert.equal(await readStageConfirmation(),true);
  await trackConfig({op:'save',confirmEachStage:false});
  assert.equal(await readStageConfirmation(),false);
  request.mock.mockImplementation(async()=>Response.json({ok:true,confirmEachStage:'true'}));
  await assert.rejects(readStageConfirmation());
  request.mock.mockImplementation(async()=>Response.json({error:'offline'},{status:503}));
  await assert.rejects(readStageConfirmation(),/offline/);
});

test('CLI defaults resolve system and local root settings after route and profile overrides',async t=>{
  const dir=await temp(t);
  const old=process.env.CODEX_HOME;
  process.env.CODEX_HOME=dir;
  t.after(()=>{if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;});
  await fs.writeFile(path.join(dir,'config.toml'),'model = "native" # root\n[profiles.secondary]\nmodel = "other"');
  await fs.writeFile(process.env.MORPHOGEM_SETTINGS_FILE,JSON.stringify({agyMasterModel:'high',agyWorkerModel:'medium',agyModel:'base'}));
  const model=async (id,role,model='')=>(await subscriptionClient({id,role,model},noAgy)).model;
  assert.equal(await model('antigravity','scheduler'),'high');
  assert.equal(await model('antigravity','builder'),'medium');
  assert.equal(await model('codex','audit'),'native');
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({profiles:{codex:{model:'profile'}},
    routes:{worker:{id:'codex',model:'worker'}}}));
  assert.equal(await model('codex','scheduler'),'profile');
  assert.equal(await model('codex','builder'),'worker');
  assert.equal(await model('codex','builder','explicit'),'explicit');
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',profiles:{},
    track:{defaultTrack:'api',masterRoute:{track:'api',id:'other'},workerRoute:{track:'cli',id:'codex',model:'override'}},
    routes:{master:{id:'antigravity'},worker:{id:'codex',model:'saved'}}}));
  const {master,worker}=await resolveCliRoutes();
  assert.deepEqual([master.model,worker.model],['high','override']);
  assert.equal((await subscriptionClient(master,noAgy)).model,'high');
  assert.equal((await subscriptionClient(worker,noAgy)).model,'override');
});

test('master status refreshes the same untested task after disabled and successful probes without launching the client',async t=>{
  const dir=await temp(t),bin=path.join(dir,'client.mjs'),invoked=path.join(dir,'invoked');
  await fs.writeFile(bin,'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(invoked)+',"started");');
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',profiles:{antigravity:{path:bin}}}));
  await fs.writeFile(process.env.MORPHOGEM_SETTINGS_FILE,JSON.stringify({agyMasterModel:'fixture'}));
  const project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'test.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  const run=()=>mgr.runMasterSession({userMessage:'hello',blenderAgent:true,locale:'en'});
  const status=()=>mgr.handleMasterRequest({method:'GET',headers:{host:'localhost'},socket:{remoteAddress:'127.0.0.1'}},{},
    '/api/master/status',new URL('http://localhost/api/master/status'),(code,body)=>{assert.equal(code,200);return body;});
  const initial=await run();
  assert.equal(initial.goalRoundsRan,0);
  assert.match(initial.session.lastError,/MCP.*CLI · API Keys/);
  const before=await status();
  assert.equal(before.runtimeSummary.capabilityStatus,'untested');
  const agent=await subscriptionClient({id:'antigravity'},noAgy);
  const rename=fs.rename;
  let refused=0,probed=0;
  const blocked=t.mock.method(fs,'rename',async (src,dest)=>{
    if (path.basename(path.dirname(dest))==='cli-capabilities' && dest.endsWith('.json') && refused===0) {
      refused++;
      throw Object.assign(Error('cache entry in use'),{code:'EPERM',syscall:'rename',dest});
    }
    return rename(src,dest);
  });
  try { await cliCapability(agent,'scheduler',{directory:dir,probe:()=>{probed++;return null;}}); }
  finally { blocked.mock.restore(); }
  assert.equal(refused,1);
  assert.equal(probed,1);
  assert.equal((await status()).runtimeSummary.capabilityStatus,'disabled');
  assert.match((await run()).session.lastError,/disabled.*CLI · API Keys/);
  await cliCapability(agent,'scheduler',{directory:dir,probe:({key})=>({
    key,probeId:crypto.randomUUID(),vision:'blocks',inventory:buildProviderToolSchemas().map(t=>t.name),
    nativeLogin:true,emptySession:true,noMemory:true,noPlugins:true,noHooks:true,noInstructions:true,otherMcpOff:true,
    readDenied:true,searchDenied:true,writeDenied:true,shellDenied:true,browserDenied:true,cancelledTree:true,
    usageBound:true,modelMatched:true,privateRoundTrip:true,concurrent:true
  })});
  const after=await status();
  assert.equal(after.taskId,before.taskId);
  assert.equal(after.runtimeSummary.visionTested,true);
  assert.equal(after.runtimeSummary.capabilityStatus,'enabled');
  await fs.writeFile(process.env.MORPHOGEM_SETTINGS_FILE,JSON.stringify({agyMasterModel:'changed'}));
  assert.equal((await status()).runtimeSummary.capabilityStatus,'untested');
  await fs.writeFile(process.env.MORPHOGEM_SETTINGS_FILE,JSON.stringify({agyMasterModel:'fixture'}));
  assert.equal((await status()).runtimeSummary.visionTested,true);
  await fs.appendFile(bin,'\n// new version');
  assert.equal((await status()).runtimeSummary.visionTested,false);
  await assert.rejects(fs.stat(invoked),{code:'ENOENT'});
});

test('automatic builds start fresh ledgers, enforce the project and keep local-only authorization isolated',async t=>{
  const dir=await temp(t),project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'automatic.mgem')};
  const files=new Map(),main=createNode('source_image');
  project.nodeGraph.nodes=[main];
  project.nodeGraph.edges=[];
  main.data.image=await registerGraphDocument(project,files,'primary.png',
    encodeRgbaPng(2,2,new Uint8Array(16).fill(255)),'test');
  await fs.writeFile(active.path,(await packProject(project,files)).bytes);
  let tripoCalls=0;
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},callTripo:()=>{tripoCalls++;},masterOptions:{
    runtimeFactory:()=>{throw Object.assign(Error('Unverified CLI role'),{status:'untested'});}
  }});
  t.after(()=>mgr.close());
  const run=autoProduction=>mgr.runMasterSession({blenderAgent:true,userMessage:'full build',autoProduction});
  const limits={projectId:project.id,usd:0,tripo:0,jobs:256,minutes:45};
  await assert.rejects(run({...limits,projectId:'other'}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({...limits,jobs:-1}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({...limits,confirmEachStage:'false'}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({...limits,continuous:'false'}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({...limits,tokenBudgetCheck:'false'}),{code:'INVALID_REQUEST'});
  for (const extra of [{imageUsd:2},{imageApiAuthorized:true},{imageUsd:2,imageApiAuthorized:false},
    {imageUsd:0.49,imageApiAuthorized:true},{imageUsd:1.001,imageApiAuthorized:true},
    {imageUsd:1,imageApiAuthorized:'true'},{imageUsd:1,imageApiAuthorized:true,usd:1000000}])
    await assert.rejects(run({...limits,...extra}),{code:'INVALID_REQUEST'});
  const old=await run(undefined);
  const state=taskId=>createMasterLedger({projectDir:dir,projectId:project.id,taskId,existingOnly:true}).state();
  const previous=await state(old.taskId);
  assert.equal(previous.settings.deliveryMode,'assembled_clay');
  assert.equal(previous.settings.localModelingOnly,true);
  assert.equal(previous.meter.limit.maxTripoCalls,0);
  assert.equal(tripoCalls,0);
  assert.equal(previous.policy.autoAdvance,true);
  assert.deepEqual(previous.policy.requiredWholeRoles,['front','left','top','back','right']);
  assert.equal(previous.meter.continuous,true);
  assert.equal(previous.policy.confirmEachStage,false);
  assert.equal(previous.policy.deliveryAuthorized,true);
  const fresh=await run(limits);
  assert.notEqual(fresh.taskId,old.taskId);
  const s=await state(fresh.taskId);
  assert.equal(s.settings.deliveryMode,'assembled_clay');
  assert.equal(s.policy.deliveryMode,'assembled_clay');
  assert.equal(s.policy.automaticProduction,true);
  assert.deepEqual(s.policy.requiredWholeRoles,['front','left','top','back','right']);
  assert.equal(s.policy.deliveryAuthorized,true);
  assert.equal(s.settings.localModelingOnly,true);
  assert.equal(s.meter.limit.maxJobs,256);
  assert.equal(s.meter.limit.maxActiveMs,2700000);
  assert.equal(s.meter.limit.maxCostMicros,0);
  assert.equal(s.meter.limit.maxTripoCalls,0);
  assert.ok(!s.meter.continuous);
  assert.deepEqual(await state(old.taskId),previous);
  assert.notEqual(s.meter.tokenBudgetCheck,false);
  const staged=await state((await run({...limits,confirmEachStage:true,continuous:true,tokenBudgetCheck:false})).taskId);
  assert.equal(staged.meter.tokenBudgetCheck,false);
  assert.equal(staged.meter.continuous,true);
  assert.equal(staged.policy.confirmEachStage,true);
  assert.equal(staged.policy.deliveryAuthorized,false);
  assert.equal(staged.settings.localModelingOnly,true);
  const images=await state((await run({...limits,imageApiAuthorized:true,imageUsd:2.50})).taskId);
  assert.notEqual(images.meter.tokenBudgetCheck,false);
  assert.deepEqual(images.meter.imageApi,{limitMicros:2500000,usedMicros:0,reservedMicros:0});
  assert.equal(images.meter.limit.maxCostMicros,0);
  assert.equal(images.policy.feeAuthorized,false);
  assert.equal(images.meter.limit.maxTripoCalls,0);
  assert.equal(images.track,staged.track);
  const cli=await state((await run({...limits,usd:3,imageApiAuthorized:false,imageUsd:0})).taskId);
  assert.equal(cli.meter.imageApi.limitMicros,0);
  assert.equal(cli.meter.limit.maxCostMicros,3000000);
  assert.equal((await state(fresh.taskId)).meter.imageApi,undefined);
  // Exercise the production backend's first disk comparison, including the Blender-only override.
  const backend=createMasterBackend({projectPath:active.path,assertCurrent(){}});
  await assert.rejects(run({...limits,deliveryMode:'invalid'}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({...limits,deliveryMode:'assembled_clay',tripo:3}),{code:'INVALID_REQUEST'});
  const painted=await state((await run({...limits,deliveryMode:'full'})).taskId);
  assert.equal(painted.settings.deliveryMode,'full');
  assert.equal(painted.settings.localModelingOnly,true);
  assert.notEqual(painted.policyDigest,s.policyDigest);
  const fullLedger=createMasterLedger({projectDir:dir,projectId:project.id,taskId:painted.taskId,existingOnly:true});
  await fullLedger.transaction(({s,projectTx})=>backend.checkRecovery(s,projectTx));
  const ledger=createMasterLedger({projectDir:dir,projectId:project.id,taskId:fresh.taskId,existingOnly:true});
  await ledger.transaction(({s,projectTx})=>backend.checkRecovery(s,projectTx));
  await assert.rejects(ledger.transaction(({s,projectTx})=>backend.checkRecovery(
    {...s,settingsDigest:'0'.repeat(64)},projectTx)),{code:'INPUT_CHANGED'});
  const config=createNode('agent_settings');
  project.nodeGraph.nodes.push(config);
  Object.assign(config.params,{deliveryMode:'full',coloringThreshold:77,materialThreshold:78,tripoTextureSize:8192});
  await fs.writeFile(active.path,(await packProject(project,files)).bytes);
  await ledger.transaction(({s,projectTx})=>backend.checkRecovery(s,projectTx));
  await assert.rejects(fullLedger.transaction(({s,projectTx})=>backend.checkRecovery(s,projectTx)),{code:'INPUT_CHANGED'});
  config.params.clayThreshold=94;
  await fs.writeFile(active.path,(await packProject(project,files)).bytes);
  await assert.rejects(ledger.transaction(({s,projectTx})=>backend.checkRecovery(s,projectTx)),{code:'INPUT_CHANGED'});
});

test('a new build after idle chat picks up changed project settings and review mode',async t=>{
  const dir=await temp(t),project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'changed.mgem')};
  const settings=createNode('agent_settings');
  project.nodeGraph.nodes=[settings];
  project.nodeGraph.edges=[];
  const save=async()=>fs.writeFile(active.path,(await packProject(project)).bytes);
  await save();
  const prompts=[];
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},masterOptions:{
    runtimeFactory:()=>createMockAgentRuntime([turn=>{
      prompts.push(JSON.parse(turn.messages.at(-1).content[0].text));
      return [{type:'start'},{type:'usage',inputTokens:1,outputTokens:1,costMicros:0},
        {type:'end',reason:'stop',result:{role:'scheduler',text:'ok',disposition:'reply'}}];
    }],{track:'cli'}),modelUpperBound:()=>({tokens:100,costMicros:0})}});
  t.after(()=>mgr.close());
  const run=userMessage=>mgr.runMasterSession({blenderAgent:true,userMessage});
  const first=await run('hello');
  assert.equal(prompts[0].confirmEachStage,false);
  Object.assign(settings.params,{parts:7,concurrency:6,maxIterations:9,topology:'quad',hardSurfaceColoring:'blender'});
  await save();
  const second=await run('build the model');
  assert.notEqual(second.taskId,first.taskId);
  assert.equal(prompts[1].modelingSettings.parts,7);
  assert.equal(prompts[1].modelingSettings.topology,'quad');
  assert.equal(prompts[1].budget.limit.maxParallel,6);
  assert.equal(prompts[1].budget.limit.maxAttemptsPerStage,9);
  assert.equal(prompts[1].budget.continuous,true);
  assert.equal(prompts[1].remainingBudget.tokens,'unlimited');
  assert.equal(prompts[1].modelingSettings.maxIterations,undefined);
  await trackConfig({op:'save',confirmEachStage:true});
  const third=await run('review before continuing');
  assert.notEqual(third.taskId,second.taskId);
  assert.equal(prompts[2].confirmEachStage,true);
});

test('part masks reach the scheduler with their legend and invalidate changed inputs',async t=>{
  const dir=await temp(t),project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'mask.mgem')};
  const files=new Map(),mask=createNode('mask_ref'),main=createNode('source_image'),local=createNode('part_design');
  project.nodeGraph.nodes=[mask,main,local];
  project.nodeGraph.edges=[];
  const image=(name,red)=>registerGraphDocument(project,files,name,
    encodeRgbaPng(1,1,Uint8Array.of(red,10,20,255)),'test');
  const save=async()=>{
    await fs.writeFile(active.path,(await packProject(project,files)).bytes);
    return agentWorkspace(active.path);
  };
  main.data.image=await image('main.png',80);
  const sourceOnly=await save();
  local.data.maskImage=await image('local.png',120);
  assert.equal((await save()).inputVersion,sourceOnly.inputVersion);
  mask.data.image=await image('global.png',255);
  mask.params.note='red = visor. '.repeat(10);
  const withMask=await save();
  assert.notEqual(withMask.inputVersion,sourceOnly.inputVersion);
  mask.params.note+='blue = helmet';
  const updated=await save();
  assert.notEqual(withMask.semanticDigest,updated.semanticDigest);
  assert.notEqual(withMask.inputVersion,updated.inputVersion);
  let worker;
  const runtime=createMockAgentRuntime([[{type:'start'},{type:'text_delta',text:'done'},
    {type:'usage',inputTokens:2,outputTokens:1,costMicros:0},
    {type:'end',reason:'stop',result:{role:'scheduler',text:'done',disposition:'reply'}}]],{track:'cli'});
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},masterOptions:{
    modelUpperBound:()=>({tokens:262144,costMicros:0}),runtimeFactory:()=>runtime,
    executors:options=>{worker=options;return {};}}});
  t.after(()=>mgr.close());
  const result=await mgr.runMasterSession({blenderAgent:true,userMessage:'plan a breakdown'});
  assert.equal(result.goalRoundsRan,1,result.session.lastError);
  const [metadata,...blocks]=runtime.turns[0].messages.at(-1).content;
  const {inputs,imageOrder}=JSON.parse(metadata.text);
  const [first,second]=imageOrder.map(id=>inputs.find(row=>row.inputId===id));
  assert.equal(first.role,'source_image');
  assert.equal(second.role,'mask_ref');
  assert.equal(second.summary,mask.params.note);
  assert.deepEqual(blocks.map(row=>row.sha256),[main.data.image.sha256,mask.data.image.sha256]);
  const primary=worker.references(),partMasks=worker.partMasks;
  assert.deepEqual(primary.map(row=>row.sha256),[main.data.image.sha256]);
  const upstream=Array(4).fill(primary[0]);
  for (const stage of ['part_design','part_views']) {
    const part={id:'visor',name:'visor',description:'red region near the top'};
    const visual=prepareWorkerReferences({stage,part,primary,upstream,partMasks});
    assert.deepEqual(visual.refs.map(row=>row.sha256),[main.data.image.sha256,mask.data.image.sha256]);
    assert.deepEqual(visual.blocks,[...visual.refs,...upstream]);
    assert.equal(visual.viewCount,3);
    assert.ok(visual.guide.includes(mask.params.note));
    const prompt=visual.prompt('isolate','front');
    assert.ok(prompt.includes(part.description) && prompt.includes(mask.params.note));
    assert.match(prompt,/never the mask palette/);
    assert.match(prompt,/isolate\n(?:True orthographic elevation[^\n]*\n)?Produce exactly one isolated front/);
    assert.equal(prompt.includes('camera at -Y'),stage==='part_views');
  }
  assert.equal(primary.length,1,'the review references are never mutated');
  mask.data.image=await image('global.png',250);
  assert.notEqual((await save()).inputDigest,updated.inputDigest);
  mask.data.image=null;
  const removed=await save();
  assert.equal(removed.inputDigest,sourceOnly.inputDigest);
  assert.notEqual(removed.inputVersion,sourceOnly.inputVersion);
});

test('whole-view prompts carry approved dimensions and use the correct side aspect',()=>{
  const source={stage:'bom',dimensions:[0.15,0.045,0.10],parts:[{name:'Body',description:'Flush printed decals only'}]};
  const visual=prepareWorkerReferences({stage:'whole_views',source,primary:[],upstream:[]});
  assert.match(visual.guide,/Flush printed decals only/);
  for (const role of ['left','right']) assert.match(visual.prompt('camera',role),/0\.450.*90 degrees/);
  for (const role of ['front','back']) assert.match(visual.prompt('camera',role),/1\.500/);
});
test('part mask references preserve an upstream slot, handle optional descriptions and stay out of other stages',()=>{
  const block={data:'YQ=='},mask={block:{data:'Yg=='},legend:'blue = visor'};
  const primary=[block],upstream=Array(5).fill(block),part={id:'visor',name:'visor'};
  const partMasks=limit=>Array(7).fill(mask).slice(0,limit);
  const many=prepareWorkerReferences({stage:'part_views',primary,partMasks,upstream,part});
  assert.equal(many.blocks.length,8);
  assert.equal(many.refs.length+many.viewCount,5);
  assert.equal(many.viewCount,1);
  assert.match(many.guide,/"part":"visor"/);
  const large={data:'A'.repeat(Math.floor(8*1024*1024/3)*4)};
  const heavy=prepareWorkerReferences({stage:'part_design',part,primary:[large],upstream:[large,large],
    partMasks:()=>[{block:large},{block:large}]});
  assert.equal(heavy.refs.length,2);
  assert.equal(heavy.blocks.length,3);
  for (const testCase of [{stage:'whole_views',partMasks},{stage:'clay',partMasks},{stage:'part_design'}]) {
    const visual=prepareWorkerReferences({primary,upstream,part,...testCase});
    assert.deepEqual(visual.blocks,[...primary,...upstream]);
    assert.equal(visual.guide,'');
    assert.equal(visual.prompt('old','left'),'old\nProduce exactly one isolated left view on a white background. No labels.');
  }
});

test('resumeTaskId consumes one pending message after status refresh and replays without a new decision',async t=>{
  const dir=await temp(t),project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'test.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const runtime=createMockAgentRuntime([[{type:'start'},{type:'text_delta',text:'done'},
    {type:'usage',inputTokens:2,outputTokens:1,costMicros:0},
    {type:'end',reason:'stop',result:{role:'scheduler',text:'done',disposition:'reply'}}]],{track:'cli'});
  let enabled=false;
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},masterOptions:{
    modelUpperBound:()=>({tokens:262144,costMicros:0}),runtimeFactory:()=>{
    if (!enabled) throw Object.assign(Error('Unverified CLI role'),{status:'untested'});
    return runtime;
  }}});
  t.after(()=>mgr.close());
  const run=params=>mgr.runMasterSession({blenderAgent:true,...params});
  const first=await run({userMessage:'original'});
  assert.equal(first.goalStatus,'runtime_incompatible');
  const resumeTaskId=first.taskId;
  const ledger=createMasterLedger({projectDir:dir,projectId:active.id,taskId:resumeTaskId,existingOnly:true});
  const pending=await ledger.state();
  assert.equal(pending.wakeQueue.filter(w=>w.status==='pending').length,1);
  await assert.rejects(run({resumeTaskId:'invalid'}),{code:'INVALID_REQUEST'});
  await assert.rejects(run({resumeTaskId:crypto.randomUUID()}),{code:'SCOPE_DENIED'});
  enabled=true;
  const status=await mgr.handleMasterRequest({method:'GET',headers:{host:'localhost'},socket:{remoteAddress:'127.0.0.1'}},{},
    '/api/master/status',new URL('http://localhost/api/master/status'),(code,body)=>{assert.equal(code,200);return body;});
  assert.equal(status.runtimeSummary.visionTested,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await ledger.state()).wakeQueue[0].status,'pending');
  const resumed=await run({resumeTaskId});
  assert.equal(resumed.goalRoundsRan,1);
  assert.equal(resumed.session.lastResponse,'done');
  const replay=await run({resumeTaskId,userMessage:'duplicate'});
  assert.equal(replay.goalRoundsRan,0);
  assert.equal(runtime.turns.length,1);
  assert.deepEqual(replay.session.logs.filter(l=>l.kind==='user').map(l=>l.text),['original']);
  const settled=await ledger.state();
  assert.deepEqual(settled.messages,pending.messages);
  assert.deepEqual(settled.wakeQueue.map(w=>w.status),['consumed']);
});

test('a CLI transcript failure after a read preserves one original request for an explicit probe and resume',async t=>{
  const dir=await temp(t),project=createNewProject(),active={id:project.id,directory:dir,path:path.join(dir,'test.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const callId=crypto.randomUUID();
  const runtime=createMockAgentRuntime([async function*(){
    yield {type:'start'};
    yield {type:'tool_call',name:'master_status',callId,args:{}};
    yield {type:'tool_result',callId,ok:true};
    throw Object.assign(Error('invalid transcript'),{code:'RUNTIME_INCOMPATIBLE'});
  },[{type:'start'},{type:'text_delta',text:'done'},{type:'usage',inputTokens:2,outputTokens:1,costMicros:0},
    {type:'end',reason:'stop',result:{role:'scheduler',text:'done',disposition:'reply'}}]],{track:'cli'});
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},masterOptions:{
    modelUpperBound:()=>({tokens:262144,costMicros:0}),runtime}});
  t.after(()=>mgr.close());
  const run=params=>mgr.runMasterSession({blenderAgent:true,...params});
  const first=await run({userMessage:'same original instruction'});
  assert.equal(first.goalStatus,'runtime_incompatible');
  assert.match(first.session.logs.at(-1).text,/RUNTIME_INCOMPATIBLE/);
  const resumeTaskId=first.taskId;
  const ledger=createMasterLedger({projectDir:dir,projectId:active.id,taskId:resumeTaskId,existingOnly:true});
  const pending=await ledger.state();
  assert.equal(pending.state,'IDLE');
  assert.equal(pending.meter.used.decisionTurns,1);
  assert.deepEqual(pending.wakeQueue.map(w=>w.status),['consumed','pending']);
  assert.equal(pending.wakeQueue[1].eventId,pending.wakeQueue[0].eventId);
  assert.equal(pending.wakeQueue[1].requiresProbe,true);
  assert.equal(await ledger.claimWake(),null);
  await mgr.handleMasterRequest({method:'GET',headers:{host:'localhost'},socket:{remoteAddress:'127.0.0.1'}},{},
    '/api/master/status',new URL('http://localhost/api/master/status'),code=>assert.equal(code,200));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(runtime.turns.length,1);
  const resumed=await run({resumeTaskId});
  assert.equal(resumed.session.lastResponse,'done');
  assert.equal((await run({resumeTaskId})).goalRoundsRan,0);
  assert.equal(runtime.turns.length,2);
  assert.equal(JSON.parse(runtime.turns[1].messages.at(-1).content[0].text).message.text,'same original instruction');
  const settled=await ledger.state();
  assert.deepEqual(settled.messages,pending.messages);
  assert.deepEqual(settled.wakeQueue.map(w=>w.status),['consumed','consumed']);
});

test('configuration endpoint stays local, filters unknown actions, has no account data and protects keys', async t=>{
  const dir = await temp(t);
  useTestVault(t);
  const {url,server,agyMgr} = await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')}});
  const close = () => new Promise(resolve=>server.close(resolve));
  t.after(()=>server.listening ? close() : undefined);
  const capabilities = await (await fetch(url+'/api/capabilities')).json();
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(capabilities.version,pkg.version);
  const post = (body,headers={})=>fetch(`${url}/api/ai-config`,{method:'POST',headers:{origin:url,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const key = 'fake-secret-channel-no-network';
  assert.equal((await post({action:'list'},{origin:'https://elsewhere.invalid'})).status,403);
  const code = await new Promise((resolve,reject)=>{
    const req=http.request(`${url}/api/ai-config`,{method:'POST',headers:{host:'foreign.invalid','content-type':'application/json'}},res=>{
      res.resume();resolve(res.statusCode);
    });
    req.on('error',reject);req.end('{"action":"list"}');
  });
  assert.equal(code,403);
  assert.equal((await post({action:'list'},{'Content-Type':'text/plain'})).status,415);
  assert.equal((await post({action:'login'})).status,400);
  const save = await post({action:'save',id:'tripo_api',apiKey:key,enabled:true});
  assert.equal(save.status,200);
  const state = await save.json();
  assert.ok(!JSON.stringify(state).includes(key));
  assert.ok(state.providers.find(x=>x.id==='tripo_api').configured);
  assert.equal((await post({action:'cli-save',id:'custom',path:'missing'})).status,400);
  const list = await (await post({action:'cli-list'})).json();
  assert.deepEqual(list.clis.map(x=>x.id),['antigravity','claude','dsh','codex','gemini','cursor','opencode','qwen','copilot','custom']);
  assert.equal(list.activeCli,'antigravity');
  assert.ok(!JSON.stringify(list).includes(key));

  const mgrClose=t.mock.method(agyMgr,'close');
  const host=await (await fetch(url+'/api/mcp-host',{method:'POST',
    headers:{origin:url,'Content-Type':'application/json'},body:JSON.stringify({action:'toggle',enabled:true})})).json();
  assert.equal(host.enabled,true);
  await close();
  assert.equal(mgrClose.mock.callCount(),1);
  await assert.rejects(fetch(host.endpoint),error=>error.cause?.code==='ECONNREFUSED');
});

test('Windows agy npm shim resolves to the same script for detection, discovery and invocation',{skip:process.platform!=='win32'}, async t=>{
  const dir=await temp(t);
  const shim=path.join(dir,'agy.cmd');
  const bin=path.join(dir,'node_modules','agy','entry.js');
  await fs.mkdir(path.dirname(bin),{recursive:true});
  await fs.writeFile(shim,'@node "%~dp0node_modules\\agy\\entry.js" %*');
  await fs.writeFile(bin,`if(process.argv[2]==='models') console.log('demo-model\\tDemo');`);
  const find=async()=>shim;
  assert.equal((await cliConfig('cli-list',{},find)).clis[0].detectedPath,bin);
  assert.deepEqual((await cliConfig('cli-models',{id:'antigravity'},find)).models,['demo-model']);
  assert.equal((await activeAgent(find)).bin,bin);
});

test('Blender blocks custom CLI while opted-in node runs keep literal arguments and isolated environment', async t=>{
  const dir=await temp(t);
  const mock=path.join(dir,'mock client.mjs');
  const invoked=path.join(dir,'custom-invoked');
  const previous=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='unrelated-parent-key';
  t.after(()=>{if(previous===undefined) delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previous;});
  await fs.writeFile(mock,`import fs from 'node:fs/promises';
    await fs.writeFile(${JSON.stringify(invoked)},'called');
    let input=''; for await(const c of process.stdin) input+=c;
    const ok = process.argv[2] === 'literal & keep' && process.argv[3] === 'model-1' &&
      process.argv[4].includes('三维 & model') && !input && !process.env.MORPHOGEM_AGENT_RUN && !process.env.OPENAI_API_KEY;
    console.log(ok?'custom-ok <!-- MORPHOGEM_WAITING_USER -->':'wrong');`);
  const data=await cliConfig('cli-save',{id:'custom',path:mock,model:'model-1',args:['literal & keep','{model}','{prompt}']},noAgy);
  assert.equal(data.activeCli,'custom');
  const project=createNewProject();
  const active={id:project.id,directory:dir,path:path.join(dir,'sample.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const manager=createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>manager.close());
  const res=await manager.runMasterSession({blenderAgent:true,userMessage:'三维 & model',goalMode:true,maxGoalRounds:1});
  assert.equal(res.goalStatus,'runtime_incompatible');
  assert.deepEqual(res.dispatches,[]);
  await assert.rejects(fs.stat(invoked),{code:'ENOENT'});
  await cliConfig('cli-routes',{master:{id:'custom',model:'model-1'}},noAgy);
  const node=await manager.runMasterSession({blenderAgent:false,userMessage:'三维 & model',goalMode:false});
  assert.match(node.session.lastResponse,/custom-ok/);
  assert.equal(node.session.lastModel,'model-1');
  assert.equal(node.session.lastCli,'custom');
  assert.deepEqual(node.dispatches,[]);
});

test('explicit official CLI binding rejects arbitrary executables, disabled channels and unrelated keys', async t=>{
  const dir=await temp(t);
  useTestVault(t);
  const oldPath=process.env.PATH;
  process.env.PATH=dir+path.delimiter+oldPath;
  t.after(()=>{process.env.PATH=oldPath;});
  // No network or subprocess login. Stand-in binary used only for path detection.
  const bin=path.join(dir,process.platform==='win32'?'codex.exe':'codex');
  await fs.writeFile(bin,'not launched',{mode:0o700});
  const apiKey='fake-only-openai-value';
  const state=await aiKeys('save',{templateId:'openai_official',apiKey,enabled:true});
  const providerId=state.activeLlm;
  for(const request of [{id:'custom',path:process.execPath},{id:'codex',path:process.execPath},{id:'gemini'}]) {
    await assert.rejects(cliConfig('cli-save',{...request,providerId},noAgy));
  }
  await cliConfig('cli-save',{id:'codex',providerId},noAgy);
  const agent=await activeAgent(noAgy);
  const env=agentEnvironment(agent,{GEMINI_API_KEY:'unrelated',TRIPO_API_KEY:'unused',OPENAI_BASE_URL:'https://example.invalid'});
  assert.deepEqual(env,{OPENAI_API_KEY:apiKey});
  assert.ok(!(await fs.readFile(path.join(dir,'agent-cli.json'),'utf8')).includes(apiKey));
  await fs.writeFile(bin,'changed after user approval');
  await assert.rejects(activeAgent(noAgy),/CLI changed/);
  await fs.writeFile(bin,'not launched');
  await aiKeys('save',{id:providerId,enabled:false});
  await assert.rejects(activeAgent(noAgy));
});

test('non-agy cli adapters pass the prompt once without shell interpolation',()=>{
  for (const id of ['codex','claude','dsh','gemini','cursor','opencode','qwen','copilot','custom']) {
    const prompt='literal & < | %var% $(test)';
    const call=agentInvocation({id,model:'demo',args:[]},prompt);
    assert.equal([...call.args,call.stdin].filter(x=>x===prompt).length,1);
  }
});
