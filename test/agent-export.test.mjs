import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createNewProject,packProject,unzip,zipStoreBytes} from '../public/mgem-project.mjs';
import {createBlenderRun} from '../server-blender-agent.mjs';
import {createAgySessionManager} from '../server-agy-cli.mjs';
import {handleNodeGraphRequest} from '../server-node-graph.mjs';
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
  await write(path.join(dir,'step.json'),{stage:'bom',parts:[{id:'a',name:'A'},{id:'b',name:'B'}]});
  const base = await agentCommand(dir,job.run,'record','step.json');
  const id = await add('a',54,{parent:base.id});
  await agentCommand(dir,job.run,'select',id);
  const before = await fs.readFile(path.join(dir,'selected.json'));
  assert.ok((await start()).canResumeParallel());
  const action = '<!-- MORPHOGEM_ACTION {"type":"export_checkpoints","formats":["fbx"]} -->';
  async function mock(expected,action) {
    let data='';
    for await (const chunk of process.stdin) data+=chunk;
    const prompt = JSON.parse(data).message.content;
    if (process.env.MORPHOGEM_AGENT_ROLE!=='scheduler' || !process.argv.includes('--sandbox')) throw Error('Unexpected worker');
    if (!prompt.includes(expected) || !prompt.includes('unfinished parallel batch')) throw Error('Missing summary');
    const response = prompt.includes('User: clarify') ? action+'<!-- MORPHOGEM_WAITING_USER -->' : action;
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response}}));
  }
  await fs.writeFile(bin,'await ('+mock+')('+JSON.stringify(id)+','+JSON.stringify(action)+');');
  const mgr = createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  const run = userMessage=>mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:3,userMessage});
  const exported = await run('export');
  assert.equal(exported.goalStatus,'completed');
  assert.equal(exported.goalRoundsRan,1);
  assert.match(exported.session.lastResponse,/未达标/);
  assert.match(JSON.stringify(exported.session.logs),/\.fbx/);
  const waiting = await run('clarify');
  assert.equal(waiting.goalStatus,'waiting_user');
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
