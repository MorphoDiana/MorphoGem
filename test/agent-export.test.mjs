import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createNewProject,packProject,unzip,zipStoreBytes} from '../public/mgem-project.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {writeStageAudit} from '../scripts/agent-quality.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {agentWorkspace,createMasterBackend,createBlenderRun} from '../server/server-blender-agent.mjs';
import {createAgySessionManager} from '../server/server-agy-cli.mjs';
import {handleNodeGraphRequest} from '../server/server-node-graph.mjs';
import {buildProviderToolSchemas} from '../scripts/master-schema.mjs';
import {agentCommand} from '../scripts/blender-agent.mjs';
import {exportTraceCheckpoints,exportSingleMeshArchive,normalizeExportOptions,parseSchedulerAction,
  summarizeExportableCheckpoints,selectCheckpointsForExport} from '../scripts/agent-export.mjs';

const hash = b=>createHash('sha256').update(b).digest('hex');
const mesh = Buffer.alloc(88);
mesh.write('Kaydara FBX Binary  \0');
mesh.writeUInt32LE(7400,23);
const glb = Buffer.from('glTF-test');
const texture = Buffer.from('texture');
const write = (file,data)=>fs.writeFile(file,JSON.stringify(data));

async function fixture(t) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-export-test-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:5}));
  const project = createNewProject(), projectPath = path.join(projectDir,'example.mgem');
  await fs.writeFile(projectPath,(await packProject(project)).bytes);
  const active = {id:project.id,path:projectPath,directory:projectDir};
  const start = ()=>createBlenderRun({projectDir,projectPath,appRoot:process.cwd(),userMessage:'export',assertCurrent(){}});
  const job = await start(), dir = job.env.MORPHOGEM_AGENT_DIR;
  const bin = path.join(projectDir,'mock-agy.mjs');
  for (const [k,v] of Object.entries({MORPHOGEM_SETTINGS_FILE:path.join(projectDir,'settings.json'),
    MORPHOGEM_AGY_CLI:bin,MORPHOGEM_SESSION_FILE:path.join(projectDir,'session.json')})) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(()=>{if (old===undefined) delete process.env[k]; else process.env[k]=old;});
  }
  await write(process.env.MORPHOGEM_SESSION_FILE,{active});
  await write(path.join(projectDir,'agent-cli.json'),{activeCli:'antigravity',profiles:{antigravity:{path:bin}}});
  async function add(partId,score,extra={},textured=false) {
    const id = randomUUID(), folder = path.join(dir,id), resources = {'build.py':hash('# script')};
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder,'build.py'),'# script');
    await fs.writeFile(path.join(folder,'model.fbx'),mesh);
    if (textured) {
      await fs.mkdir(path.join(folder,'model.fbm'));
      await fs.writeFile(path.join(folder,'model.fbm','albedo.png'),texture);
      resources['albedo.png'] = hash(texture);
    }
    await write(path.join(folder,'receipt.json'),{id,partId,partName:partId,stage:'clay',faces:12,score,
      quality:{target:90,passed:false},warnings:['test'],createdBy:job.run,createdAt:new Date().toISOString(),
      resources,sha256:hash(mesh),...extra});
    return id;
  }
  return {active,projectDir,dir,start,job,add,bin};
}

// Run only fixture code when another suite imports the private CLI harness.
if (!new URL(import.meta.url).searchParams.has('fixture')) registerExportTests();

// This probe is scoped to the disposable scripts, settings and capability
// directory. The CLI must still start the real relay and use its tool inventory.
export function fixtureRuntimeOptions(directory) {
  return {directory,tempRoot:directory,cliProbe:({key,role})=>({
    key,probeId:randomUUID(),vision:'preview',nativeLogin:true,emptySession:true,
    noMemory:true,noPlugins:true,noHooks:true,noInstructions:true,otherMcpOff:true,
    readDenied:true,searchDenied:true,writeDenied:true,shellDenied:true,browserDenied:true,
    cancelledTree:true,usageBound:true,modelMatched:true,privateRoundTrip:true,concurrent:true,
    inventory:role==='scheduler'?buildProviderToolSchemas().map(t=>t.name):
      ['worker_get_context','worker_generate_views','worker_run_clay_script','worker_repaint_meshes','worker_submit_assembly'],
  })};
}

export async function writeFixtureCli(bin,handler,config={}) {
  async function client(handle,config) {
    const {spawn}=await import('node:child_process');
    const {createInterface}=await import('node:readline');
    const {readdirSync,readFileSync}=await import('node:fs');
    const {default:assert}=await import('node:assert/strict');
    const argv=process.argv;
    const codex=argv[2]==='exec';
    assert.equal(codex,config.cli==='codex');
    assert.equal(argv[argv.indexOf('--model')+1],config.model??'planner');
    assert.deepEqual(readdirSync('.'),codex?[]:['.agents']);
    assert.deepEqual(readdirSync(process.env.TEMP),[]);
    for (const key of ['MORPHOGEM_AGENT_DIR','MORPHOGEM_AGENT_RUN','MORPHOGEM_PART_ID','MORPHOGEM_SETTINGS_FILE','NODE_OPTIONS'])
      assert.equal(process.env[key],undefined);
    for (const arg of ['--conversation','--resume','--add-dir']) assert.ok(!argv.includes(arg));
    let input='';
    for await (const chunk of process.stdin) input+=chunk;
    assert.doesNotMatch(input,/selected\.json|master-ledger|ai-keys\.json|\.mgem|build\.py/);
    const prompt=JSON.parse((codex?input:JSON.parse(input).message.content).split('\n').at(-1));
    const setting=k=>JSON.parse(argv.find(x=>x.startsWith('mcp_servers.morphogem.'+k+'=')).split('=').slice(1).join('='));
    const server=codex?{command:setting('command'),args:setting('args')}:
      JSON.parse(readFileSync('.agents/mcp_config.json')).mcpServers.morphogem;
    const relay=spawn(server.command,server.args,{windowsHide:true,stdio:['pipe','pipe','ignore']});
    const lines=createInterface({input:relay.stdout})[Symbol.asyncIterator]();
    let seq=0;
    async function rpc(method,params={},notify=false) {
      const id=notify?undefined:++seq;
      relay.stdin.write(JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n');
      if (notify) return;
      const reply=JSON.parse((await lines.next()).value);
      assert.equal(reply.id,id);
      return reply.result;
    }
    let response;
    try {
      await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}});
      await rpc('notifications/initialized',{},true);
      const names=(await rpc('tools/list')).tools.map(t=>t.name);
      if (config.builder) assert.deepEqual(names,['worker_get_context','worker_generate_views']);
      else {
        assert.deepEqual([...names].sort(),[...prompt.allowedActions].sort());
        assert.ok(names.length && names.every(name=>name.startsWith('master_')));
      }
      let revision=prompt.revision;
      async function call(name,args={}) {
        assert.ok(names.includes(name),name);
        if (name.startsWith('master_') && name!=='master_status')
          args={...args,expectedRevision:revision,idempotencyKey:crypto.randomUUID()};
        const reply=await rpc('tools/call',{name,arguments:args});
        const result=JSON.parse(reply.content[0].text);
        assert.equal(result.ok,true,JSON.stringify(result.error));
        revision=result.revision;
        return result.data??result;
      }
      response=await handle({prompt,call,config,assert,relayPid:relay.pid});
    } catch (e) {
      if (config.builder) throw e;
      response='CLI fixture failed: '+e.message;
    } finally { relay.stdin.end(); }
    if (codex) console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:response}}));
    const usage={input_tokens:config.tokens??12,output_tokens:8};
    console.log(JSON.stringify(codex?{type:'turn.completed',usage}:{event:'result',result:{status:'SUCCESS',response,usage}}));
  }
  await fs.writeFile(bin,'await ('+client+')('+handler+','+JSON.stringify(config)+');');
}

function registerExportTests() {
test('scheduler reads only the last action and validates every field',()=>{
  const marker = opts=>'<!-- MORPHOGEM_ACTION '+JSON.stringify({type:'export_checkpoints',...opts})+' -->';
  const id = randomUUID(), valid = marker({ids:[id],formats:['fbx','fbx']});
  assert.deepEqual(parseSchedulerAction(marker({})+'\n'+valid),{type:'export_checkpoints',mode:'ids',ids:[id],
    count:4,formats:['fbx'],includeVetoed:true,dedupeByPart:true});
  assert.deepEqual(parseSchedulerAction(marker({})),{type:'export_checkpoints',mode:'top_n',count:4,
    formats:['fbx','glb'],dedupeByPart:true,includeVetoed:true});
  const filter = {count:32,formats:['glb'],dedupeByPart:false,includeVetoed:false,partIds:['A'],stages:['clay']};
  assert.deepEqual(parseSchedulerAction(marker(filter)),{type:'export_checkpoints',mode:'top_n',...filter});
  for (const opts of [{type:'exec'},{projectDir:'C:/'},{path:'../'},{metadata:{}},{mode:'ids'},{mode:'all'},
    {ids:['../../']},{ids:[]},{ids:Array(33).fill(id)},{ids:[id],mode:'top_n'},{count:0},{count:33},{count:1.5},
    {formats:[]},{formats:['obj']},{formats:'fbx'},{partIds:[' ']},{partIds:Array(33).fill('a')},
    {stages:['reference']},{includeVetoed:1},{dedupeByPart:null}]) {
    assert.equal(parseSchedulerAction(valid+marker(opts)),null,JSON.stringify(opts));
  }
  for (const text of ['no marker',valid+'<!-- MORPHOGEM_ACTION {bad} -->',valid+'<!-- MORPHOGEM_ACTION {}',
    '<!-- MORPHOGEM_ACTION {"type":"export_checkpoints","__proto__":{"dir":"x"}} -->']) {
    assert.equal(parseSchedulerAction(text),null);
  }
});

test('top_n prefers Tripo checkpoints on tied scores and exports one model per part',async t=>{
  const stages = ['tripo_mesh','tripo_retexture'];
  assert.deepEqual(normalizeExportOptions({stages}).stages,stages);
  const {dir,projectDir,add} = await fixture(t);
  const retextured = await add('a',80,{stage:'tripo_retexture'},true);
  const generated = await add('b',80,{stage:'tripo_mesh'});
  await add('a',80,{stage:'coloring'});
  await add('a',80);
  await add('b',80);

  const {items,zipEntries} = await exportTraceCheckpoints({dir,projectDir,mode:'top_n',
    count:2,dedupeByPart:true,formats:['fbx']});
  assert.deepEqual(items.map(item=>item.checkpointId),[retextured,generated]);
  for (const item of items) assert.deepEqual(zipEntries[item.fbxFile],mesh);
  assert.deepEqual(zipEntries[items[0].textureFiles[0]],texture);
});

test('ranking, per-part backfill, veto, rollback and verified read-only export',async t=>{
  const {dir,projectDir,add,active} = await fixture(t);
  const a = await add('a',68,{partName:'../../机身:?'},true);
  const next = await add('a',61);
  const b = await add('b',22);
  const veto = await add('c',99,{flatExtrusionVeto:true});
  const rolled = await add('d',100), other = await add('z',100,{stage:'reference'});
  await fs.mkdir(path.join(dir,'.rolled-back'));
  await fs.writeFile(path.join(dir,'.rolled-back',rolled),'');
  await write(path.join(dir,'selected.json'),{id:a});
  await write(path.join(dir,'audit-'+a+'.json'),{id:a,critique:'fix'});
  await write(path.join(dir,'progress.jsonl'),{id:a});
  const snapshot = ()=>Promise.all([active.path,...['selected.json','audit-'+a+'.json','progress.jsonl',a+'/receipt.json']
    .map(file=>path.join(dir,file))].map(file=>fs.readFile(file).then(hash)));
  const before = await snapshot();
  const summary = await summarizeExportableCheckpoints(dir,null,{limit:3});
  assert.equal(summary.totalMeshCheckpoints,4);
  const ids = list=>list.map(row=>row.id);
  assert.deepEqual(ids(summary.topOverall),[a,next,b]);
  assert.deepEqual(ids(summary.topByPart),[a,b,veto]);
  assert.equal(summary.topByPart.at(-1).hardVeto,true);
  assert.equal(summary.topOverall[0].passed,false);
  const select = async opts=>ids(await selectCheckpointsForExport(dir,null,opts));
  assert.deepEqual(await select({count:4}),[a,b,veto,next]);
  assert.deepEqual(await select({dedupeByPart:false,count:2}),[a,next]);
  assert.deepEqual(await select({includeVetoed:false,partIds:['a','c'],stages:['clay']}),[a,next]);
  await assert.rejects(select({stages:['lowpoly']}),/No matching.*没有匹配/);
  for (const id of [rolled,other,randomUUID()]) await assert.rejects(select({ids:[id]}),/rolled back/);
  const opts = {dir,projectDir,ids:[veto,a],convertFbxToGlb:async ({fbxBytes,resources})=>{
    assert.deepEqual(fbxBytes,mesh);
    if (resources.length) assert.deepEqual(resources[0].data,texture);
    return glb;
  }};
  const result = await exportTraceCheckpoints(opts);
  assert.equal(result.singleFile,null);
  assert.equal(result.exportDir,path.resolve(projectDir,'exports',result.batchName));
  assert.deepEqual(result.items.map(item=>item.checkpointId),[veto,a]);
  assert.equal(result.items[0].hardVeto,true);
  const item = result.items[1];
  assert.match(item.fbxFile,/^02_[^\\/]+_clay_.*\.fbx$/);
  assert.deepEqual(result.zipEntries[item.glbFile],glb);
  assert.deepEqual(item.textureFiles,[item.fbxFile.slice(0,-4)+'.fbm/albedo.png']);
  assert.deepEqual(result.zipEntries[item.textureFiles[0]],texture);
  assert.deepEqual(JSON.parse(result.zipEntries['manifest.json']).items,result.items);
  for (const [name,data] of Object.entries(result.zipEntries)) {
    assert.deepEqual(await fs.readFile(path.join(result.exportDir,name)),data);
  }
  assert.deepEqual(await snapshot(),before);
  await fs.writeFile(path.join(dir,a,'model.fbm','albedo.png'),'changed');
  await assert.rejects(exportTraceCheckpoints(opts),/Checkpoint changed/);
  await fs.writeFile(path.join(dir,veto,'model.fbx'),'changed');
  await assert.rejects(exportTraceCheckpoints(opts),/Checkpoint changed/);
  assert.deepEqual(await snapshot(),before);
});

test('single mesh native formats, conversions, texture bundling and validation',async()=>{
  const run = (files,opts)=>exportSingleMeshArchive({archiveBytes:zipStoreBytes(files),...opts});
  const fbxFile = {'model.fbx':mesh}, glbFile = {'model.glb':glb};
  const result = await run(glbFile,{formats:['fbx'],convertGlbToFbx:async ({glbBytes})=>{
    assert.deepEqual(glbBytes,glb);
    return mesh;
  }});
  assert.deepEqual(result.singleFile.bytes,mesh);
  assert.equal(result.exportDir,'');
  const textured = {...fbxFile,'model.fbm/albedo.png':texture};
  assert.equal((await run(textured,{formats:['fbx']})).singleFile,null);
  assert.deepEqual((await run(textured,{formats:['glb'],convertFbxToGlb:async()=>glb})).singleFile.bytes,glb);
  assert.equal((await run(glbFile,{convertGlbToFbx:async()=>mesh})).singleFile,null);
  await assert.rejects(run({'model.fbx':glb}),/Invalid FBX/);
  await assert.rejects(run({'model.glb':mesh}),/Invalid GLB/);
  await assert.rejects(run(fbxFile,{sha256:hash(glb)}),/SHA-256/);
  await assert.rejects(run(fbxFile,{convertFbxToGlb:async()=>null}),/Blender.*转换失败/);
  await assert.rejects(run({...fbxFile,'bad:name.png':texture}),/texture/);
});

test('scheduler exports unfinished parts or waits without workers, selection changes or finishTurn',async t=>{
  const {dir,active,add,start,job,bin,projectDir} = await fixture(t);
  // Start from an actual, unfinished task. Only the host-registered mesh may
  // be exported, even if the same workspace has a higher scoring loose receipt.
  const w=await agentWorkspace(active.path),taskId=randomUUID(),projectId=active.id;
  const budget={maxDecisionTurns:12,maxModelRequests:60,maxToolCalls:60,maxJobs:60,maxParallel:2,
    maxAttemptsPerStage:5,maxTokens:200000,maxImages:20,maxTripoCalls:0,maxCostMicros:0,maxActiveMs:60000};
  const png=encodeRgbaPng(8,8,new Uint8Array(256).fill(255));
  await fs.writeFile(path.join(dir,'image.png'),png);
  const backend=createMasterBackend({projectPath:active.path,executors:{async produce(j) {
    if (j.stage==='clay') {
      const id=await add('a',54,{parent:j.sourceId,viewId:j.sourceId,createdBy:j.jobId});
      return {ok:true,head:{id}};
    }
    const images=j.stage==='part_design'?{design:'image.png'}:
      Object.fromEntries(['front','left','right','back'].map(k=>[k,'image.png']));
    const r=await recordArtifact(dir,j.jobId,{stage:j.stage,partId:'a',partName:'A',images},{parent:j.sourceId});
    const {policyDigest}=await controller.ledger.state();
    await writeStageAudit(dir,r,w.settings,{policyDigest,reviews:{
      audit:{model:'fixture',track:'cli',passed:true,board:png}}});
    return {ok:true,head:{id:r.id}};
  }}});
  const controller=createMasterController({...backend,projectId,projectDir,taskId,track:'cli',budget,
    inputVersion:w.inputVersion,inputDigest:w.inputDigest,semanticDigest:w.semanticDigest,workspaceKey:w.workspaceKey,
    settings:w.settings,policy:{allowExport:true,allowVetoed:true,intent:'production'}});
  async function seed(action,args) {
    const expectedRevision=(await controller.ledger.state()).revision;
    const reply=await controller.handle({projectId,taskId,role:'scheduler',turnId:randomUUID(),epoch:0},
      {v:1,projectId,taskId,action,args,expectedRevision,idempotencyKey:randomUUID()});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    return reply.data;
  }
  const plan=await seed('plan',{goal:'Build clay',intent:'production',target:'clay',budget,
    wholeViews:'skip',bomConfirmation:'auto',proposedBom:{parts:['a','b'].map(id=>({id,name:id,surfaceType:'hard_surface'}))}});
  const {operation}=await seed('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,
    until:'next_milestone',partIds:['a'],maxJobs:3});
  await controller.runOperation(operation.operationId);
  const initial=await controller.ledger.state();
  const id=initial.operations[operation.operationId].headIds.at(-1);
  assert.equal(initial.heads[id]?.stage,'clay',JSON.stringify(initial.pendingReasons));
  assert.equal(initial.audits[id],'missing');
  const turnId=randomUUID(),wake=await controller.claimWake(turnId);
  if (wake) await controller.consumeWake(wake.wakeId,turnId);
  await add('outside',99);
  await agentCommand(dir,job.run,'select',id);
  const before = await fs.readFile(path.join(dir,'selected.json'));
  assert.ok((await start()).canResumeParallel());
  const archive=await fs.readFile(active.path);
  await writeFixtureCli(bin,async ({prompt,call,config,assert})=>{
    const status=await call('master_status');
    assert.equal(status.active,null);
    if (prompt.message.text==='clarify') {
      const paused=await call('master_pause',{mode:'drain',reason:'Which parts should I export?'});
      assert.equal(paused.state,'PAUSED');
      return 'Which parts should I export?';
    }
    assert.equal(prompt.message.text,'export');
    const result=await call('master_export',{mode:'top_n',count:1,formats:['fbx']});
    assert.deepEqual(result.frozenIds,[config.id]);
    return 'Export accepted';
  },{id,tokens:42000});
  await write(path.join(projectDir,'agent-cli.json'),{activeCli:'antigravity',profiles:{antigravity:{path:bin,model:'planner'}}});
  const workers=[];
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},masterOptions:{
    runtimeOptions:fixtureRuntimeOptions(projectDir),executors:{produce:job=>{workers.push(job);assert.fail('Unexpected Worker');}},
  }});
  t.after(()=>mgr.close());
  const run = userMessage=>mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:3,userMessage});
  const exported = await run('export');
  assert.equal(exported.goalStatus,'exported',exported.session.lastResponse);
  assert.match(exported.session.lastResponse,/Export accepted/);
  assert.equal(exported.session.logs.filter(e=>e.kind==='text' && /Export accepted/.test(e.text)).length,1);
  const savedSession=JSON.parse(await fs.readFile(path.join(projectDir,'work','agy-sessions.json'),'utf8'));
  assert.equal(savedSession.master.logs.filter(e=>e.kind==='text' && /Export accepted/.test(e.text)).length,1);
  assert.equal(exported.dispatches.length,0);
  const root=path.join(projectDir,'work','master');
  const state=async()=>JSON.parse(await fs.readFile(path.join(root,taskId,'master-state.json'),'utf8'));
  const s=await state();
  assert.equal(s.state,initial.state);
  assert.ok(!s.published && !s.activeOperationId);
  const [op]=Object.values(s.operations).filter(op=>op.exportId);
  assert.equal(op.state,'succeeded');
  assert.deepEqual(op.headIds,[id]);
  const folder=path.join(projectDir,'exports',op.exportId);
  const {items}=JSON.parse(await fs.readFile(path.join(folder,'manifest.json'),'utf8'));
  assert.equal(items.length,1);
  assert.equal(items[0].checkpointId,id);
  assert.equal(items[0].passed,false);
  assert.equal(items[0].score,54);
  assert.deepEqual(await fs.readFile(path.join(folder,items[0].fbxFile)),mesh);
  assert.deepEqual(await fs.readFile(path.join(dir,'selected.json')),before);
  assert.equal(exported.goalRoundsRan,1);
  assert.match(exported.session.lastResponse,/未达标/);
  assert.match(JSON.stringify(exported.session.logs),/\.fbx/);
  const waiting = await run('clarify');
  assert.equal(waiting.goalStatus,'waiting_user',waiting.session.lastResponse);
  assert.match(waiting.session.lastResponse,/Which parts/);
  const paused=await state();
  assert.equal(paused.state,'PAUSED');
  assert.equal(paused.pauseMode,'drain');
  assert.equal(paused.meter.used.jobs,initial.meter.used.jobs);
  assert.deepEqual(paused.operations[operation.operationId],initial.operations[operation.operationId]);
  assert.deepEqual(workers,[]);
  assert.equal(waiting.dispatches.length,0);
  assert.equal(Object.keys(paused.operations).length,2);
  assert.ok(!paused.published && !paused.publication);
  assert.deepEqual(await fs.readFile(active.path),archive);
  assert.doesNotMatch(JSON.stringify(waiting.session.logs),/No verified build|等待整模成品/);
  assert.equal((await fs.readdir(path.join(projectDir,'exports'))).length,1);
  assert.deepEqual(await fs.readFile(path.join(dir,'selected.json')),before);
  assert.ok((await start()).canResumeParallel());
});

test('HTTP trace-export and export-node enforce origin, workspace, delivery and session binding',async t=>{
  const {active,job,add,projectDir} = await fixture(t);
  const id = await add('a',43), other = await add('b',37,{},true);
  const mgr = createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  const server = http.createServer(async (req,res)=>{
    if (!await mgr.handleAgyRequest(req,res,req.url)) await handleNodeGraphRequest(req,res,req.url);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await mgr.close();
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  });
  const base = 'http://127.0.0.1:'+server.address().port;
  const trace = (opts={},headers={})=>fetch(base+'/api/agy/trace-export',{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({
      projectId:active.id,key:job.key,ids:[id],formats:['fbx'],...opts})});
  const cross = {origin:'https://example.invalid'};
  assert.equal((await trace({},cross)).status,403);
  assert.equal((await trace({projectId:'other'})).status,409);
  assert.equal((await trace({key:'stale'})).status,409);
  assert.equal((await trace({delivery:'other'})).status,400);
  assert.equal((await trace({projectDir:'../'})).status,400);
  assert.equal((await trace({extra:'x'.repeat(65536)})).status,400);
  const disk = await (await trace({delivery:'disk'})).json();
  assert.equal(disk.count,1);
  assert.deepEqual(await fs.readFile(path.join(disk.exportDir,disk.items[0].fbxFile)),mesh);
  const file = await trace();
  assert.equal(file.status,200);
  assert.match(file.headers.get('content-disposition'),/\.fbx$/);
  assert.equal(file.headers.get('x-export-count'),'1');
  assert.ok(decodeURIComponent(file.headers.get('x-export-dir')).startsWith(path.join(projectDir,'exports')));
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),mesh);
  const zip = await trace({ids:[other,id]});
  assert.equal(zip.headers.get('content-type'),'application/zip');
  assert.equal(zip.headers.get('x-export-count'),'2');
  const files = await unzip(await zip.arrayBuffer());
  assert.ok(files['manifest.json']);
  assert.ok(Object.keys(files).some(name=>name.endsWith('.fbm/albedo.png')));
  const node = (entries,headers={})=>fetch(base+'/api/node-graph/export-node',{method:'POST',body:zipStoreBytes(entries),
    headers:{'content-type':'application/zip','x-export-name':encodeURIComponent('单件'),
      'x-export-formats':'glb','x-project-id':active.id,...headers}});
  const glbFile = {'model.glb':glb};
  assert.equal((await node(glbFile,cross)).status,403);
  assert.equal((await node(glbFile,{'content-type':'text/plain'})).status,415);
  const single = await node(glbFile,{'x-export-sha256':hash(glb)});
  assert.equal(single.status,200);
  assert.equal(single.headers.get('content-type'),'model/gltf-binary');
  assert.equal(single.headers.get('x-export-count'),'1');
  assert.ok(decodeURIComponent(single.headers.get('content-disposition')).endsWith('单件.glb'));
  assert.deepEqual(Buffer.from(await single.arrayBuffer()),glb);
  const target = decodeURIComponent(single.headers.get('x-export-dir'));
  assert.deepEqual(await fs.readFile(path.join(target,'单件.glb')),glb);
  const bundled = await node({'model.fbx':mesh,'T_a.png':texture},{'x-export-formats':'fbx','x-project-id':'other'});
  assert.equal(bundled.headers.get('x-export-dir'),'');
  assert.equal(bundled.headers.get('content-type'),'application/zip');
  assert.deepEqual(Buffer.from((await unzip(await bundled.arrayBuffer()))['单件.fbm/T_a.png']),texture);
});
}
