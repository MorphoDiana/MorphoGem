import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {randomUUID as uuid} from 'node:crypto';
import {createMasterController} from '../server/server-master-controller.mjs';
import {createMasterLedger} from '../server/server-master-ledger.mjs';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {sha256Hex,digest} from '../scripts/master-schema.mjs';
import {agentWorkspace,agentWorkspaceKey} from '../server/server-blender-agent.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {fileState,safeDirectory,stagePublication,withProjectTransaction,commitPublication,
  registerWorkspace,resolveWorkspace,replaceArchive} from '../server/server-project-tx.mjs';
import {runTrustedPipeline,runGeneratedScript,probeIsolation,withWorkspaceWorker,outsideWorkspace,buildGeneratedMesh} from '../server/server-sandbox.mjs';
import {findBlender,findBundledPython} from '../server/server-blender.mjs';
import {runTripoSoftPart} from '../scripts/agent-tripo.mjs';
import {exportTraceCheckpoints} from '../scripts/agent-export.mjs';
import {withFileWriteLock} from '../server/server-blender.mjs';
import {collectProtectedCheckpoints} from '../scripts/blender-agent.mjs';
import {readAgentTrace} from '../server/server-agent-trace.mjs';
import {buildAgentAsset} from '../scripts/agent-projection.mjs';

const budget={maxDecisionTurns:12,maxModelRequests:64,maxToolCalls:200,maxJobs:80,maxParallel:8,
  maxAttemptsPerStage:8,maxTokens:2000,maxImages:30,maxTripoCalls:8,maxCostMicros:100,maxActiveMs:120000};
const png=encodeRgbaPng(1,1,Uint8Array.of(255,0,0,255));
const fbx=Buffer.alloc(80);
fbx.write('Kaydara FBX Binary  \0');
fbx.writeUInt32LE(7400,23);
const python=process.platform==='win32'?'python':'python3';
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mg-recovery-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
const write=(dir,name,bytes)=>{
  const p=path.join(dir,name);
  fs.mkdirSync(path.dirname(p),{recursive:true});
  fs.writeFileSync(p,bytes);
  return p;
};
const success=job=>({ok:true,head:{stage:job.stage,id:uuid(),partId:job.partId,digest:digest(job.jobId),passed:true}});
function fixture(t,extra={}) {
  const opts={projectDir:temp(t),budget,taskId:uuid(),projectId:'test',executors:{produce:success},
    settings:{hardSurfaceColoring:'blender'},...extra};
  const c=createMasterController(opts);
  const scope={taskId:opts.taskId,projectId:opts.projectId};
  async function call(action,args,epoch=0,key=uuid()) {
    const s=await c.ledger.state();
    const r=await c.handle({...scope,turnId:uuid(),role:'scheduler',epoch},{...scope,v:1,action,args,
      ...(action==='status'?{}:{expectedRevision:s.revision,idempotencyKey:key})});
    assert.equal(r.ok,true,JSON.stringify(r.error));
    return r.data;
  }
  async function start(until='one_stage') {
    const plan=await call('plan',{intent:'production',bomConfirmation:'auto',goal:'build',target:'clay',
      wholeViews:'skip',budget,proposedBom:{parts:[{id:'a',name:'part',surfaceType:'hard_surface'}]}});
    const a=await call('advance',{until,maxJobs:8,planId:plan.planId,...(plan.decision && {decisionId:plan.decision.decisionId})});
    return a.operation.operationId;
  }
  return {...c,opts,call,start};
}

test('P0-05 sandbox accepts an aliased system temp root but still rejects aliased project paths',async t=>{
  const root=fs.realpathSync.native(temp(t));
  const real=path.join(root,'Long Temp Directory'),alias=path.join(root,'LONGTE~1');
  fs.mkdirSync(real);
  // Use the actual short name when available, otherwise simulate the alias.
  if (!fs.existsSync(alias)) fs.symlinkSync(real,alias,process.platform==='win32'?'junction':'dir');
  t.mock.method(os,'tmpdir',()=>alias);
  const scriptPath=write(root,'trusted.py','import os,json\nprint(json.dumps(os.environ["TEMP"]))');
  const {stdout}=await runTrustedPipeline({python,scriptPath,expectedSha256:fileState(scriptPath).hash});
  assert.equal(path.dirname(JSON.parse(stdout)),real);
  assert.deepEqual(fs.readdirSync(real),[]);
  write(real,'project/data.txt','fixture');
  assert.throws(()=>safeDirectory(path.join(alias,'project')),{code:'OUTCOME_UNKNOWN'});
  assert.throws(()=>fileState(path.join(alias,'project','data.txt')),{code:'OUTCOME_UNKNOWN'});
});

test('P0-05 CPython audit probes block filesystem, network, spawn and dynamic loads before execution',async t=>{
  const projectDir=temp(t),scriptPath=write(projectDir,'build.py','print("ok")');
  const run=()=>runGeneratedScript({projectDir,scriptPath,python});
  const secret=write(projectDir,'ai-keys.json','private');
  const sentinel=JSON.stringify(secret);
  assert.match((await run()).stdout,/ok/);
  for (const line of ['import socket;socket.socket()','import subprocess;subprocess.Popen(["unused"])',
    'import os;os.system("unused")','import ctypes;ctypes.CDLL(None)','open('+sentinel+')',
    'open('+sentinel+',"w")','import os;os.remove('+sentinel+')','import os;os.rename('+sentinel+',"x")',
    'import os;os.symlink('+sentinel+',"link")']) {
    fs.writeFileSync(scriptPath,line);
    await assert.rejects(run(),{code:'SANDBOX_DENIED'});
  }
  assert.equal(fs.readFileSync(secret,'utf8'),'private');
  await assert.rejects(runGeneratedScript({projectDir,scriptPath}),{code:'SANDBOX_UNAVAILABLE'});
});

test('P0-05 Job Object limits worker tree, strips keys, preserves baseline backend on incompatible enhancement',async t=>{
  const dir=temp(t),pid=path.join(dir,'pid');
  const scriptPath=write(dir,'trusted.py',`import os,sys,subprocess,time
assert not any(k.endswith(('_API_KEY','_TOKEN')) for k in os.environ)
p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'])
open(${JSON.stringify(pid)},'w').write(str(p.pid))
time.sleep(20)`);
  const expectedSha256=fileState(scriptPath).hash;
  process.env.MG_TEST_API_KEY='sentinel';
  try {
    await assert.rejects(runTrustedPipeline({python,scriptPath,expectedSha256,timeoutMs:1200}),{code:'TIMEOUT'});
    const child=Number(fs.readFileSync(pid));
    assert.throws(()=>process.kill(child,0),{code:'ESRCH'});
  } finally { delete process.env.MG_TEST_API_KEY; }
  await assert.rejects(runTrustedPipeline({python,scriptPath,expectedSha256:'bad'}),{code:'SANDBOX_UNAVAILABLE'});
  const baseline=async()=>({ok:true,backend:'CUDA',device:'fixture'});
  const r=await probeIsolation({baseline,enhanced:async()=>({ok:true,backend:'CPU',reason:'ACL'})});
  assert.equal(r.backend,'CUDA');
  assert.equal(r.isolationLevel,'baseline');
  assert.equal(r.fallbackReason,'ACL');
});

test('P0-05 host snapshots discard forged audit, rollback only owned contamination and freeze',async t=>{
  const projectDir=temp(t);
  const audit=write(projectDir,'work/blender-agent/k/audit-a.json','original');
  const scriptPath=write(projectDir,'trusted.py','open('+JSON.stringify(audit)+',"w").write("forged")');
  let revoked=false;
  await assert.rejects(runTrustedPipeline({projectDir,python,scriptPath,expectedSha256:fileState(scriptPath).hash,
    ownsChanges:()=>true,revoke:()=>{revoked=true;}}),{code:'WORKSPACE_CONTAMINATED'});
  assert.equal(revoked,true);
  assert.equal(fs.readFileSync(audit,'utf8'),'original');
  await assert.rejects(withProjectTransaction({projectDir},()=>{}));
});

test('parallel scratch scripts overlap, keep separate outputs and block host commits only during the check',async t=>{
  const projectDir=temp(t),start=Promise.withResolvers(),open=Promise.withResolvers();
  const dir=path.join(projectDir,'work','blender-agent','k');
  const scripts=['left','right'].map(name=>write(dir,name+'.py',`import time
print(time.time(),flush=True)
open("result.fbx","wb").write(b"${name}")
time.sleep(0.65)
print(time.time(),flush=True)`));
  const output=Promise.all(scripts.map(scriptPath=>withWorkspaceWorker(projectDir,async workspace=>{
    await open.promise;
    return runGeneratedScript({projectDir,dir,workspace,scriptPath,python,outputs:['result.fbx'],revalidate:()=>start.resolve()});
  })));
  const provider=withWorkspaceWorker(projectDir,async workspace=>{
    open.resolve();
    await outsideWorkspace(workspace,()=>start.promise);
    write(dir,'new.png','paint');
  });
  await start.promise;
  const ledger=withProjectTransaction({projectDir},()=>write(projectDir,'work/master/slot/log','commit'));
  const [results]=await Promise.all([output,provider,ledger]);
  const [[a,b],[c,d]]=results.map(r=>r.stdout.trim().split(/\s+/).map(Number));
  assert.ok(Math.max(a,c)<Math.min(b,d),'two Python workers should run at once');
  assert.deepEqual(results.map(r=>r.files['result.fbx'].toString()),['left','right']);
  assert.equal(fs.existsSync(path.join(projectDir,'.workspace-frozen')),false);
});

test('real Blender: two guarded clay builds export separate FBX and Blend files and validate both meshes',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const projectDir=temp(t),dir=path.join(projectDir,'work','blender-agent','k');
  const blender=await findBlender(),python=await findBundledPython(blender);
  const paths=['cube_add(size=1)','cylinder_add(vertices=12)'].map((primitive,i)=>
    write(dir,'refine-'+i+'/build.py','bpy.ops.mesh.primitive_'+primitive+'\n'));
  const starts=[];
  const results=await Promise.all(paths.map(scriptPath=>withWorkspaceWorker(projectDir,workspace=>
    buildGeneratedMesh({dir,projectDir,workspace,scriptPath,blender,python,revalidate:()=>starts.push(scriptPath)}))));
  assert.deepEqual(results.map(r=>r.topology.faces),[6,14]);
  assert.notEqual(digest(results[0].topology),digest(results[1].topology));
  assert.equal(new Set(starts.slice(0,2)).size,2);
  for (const {files} of results) {
    assert.equal(files['model.fbx'].subarray(0,5).toString(),'Kayda');
    assert.ok(files['model.blend'].length>1000);
  }
  assert.equal(fs.existsSync(path.join(projectDir,'.workspace-frozen')),false);
});

test('one contaminated workspace invalidates all guarded peers, including the successful process',async t=>{
  const projectDir=temp(t),started=Promise.withResolvers();
  const scriptPath=write(projectDir,'build.py','import time; time.sleep(0.3)');
  const file=write(projectDir,'work/blender-agent/k/audit-a.json','original');
  const results=Promise.allSettled([1,2].map(()=>withWorkspaceWorker(projectDir,workspace=>
    runGeneratedScript({projectDir,workspace,scriptPath,python,revalidate:()=>started.resolve()}))));
  await started.promise;
  fs.writeFileSync(file,'interrupted');
  for (const result of await results) assert.equal(result.reason?.code,'WORKSPACE_CONTAMINATED');
  assert.equal(fs.existsSync(path.join(projectDir,'.workspace-frozen')),true);
});

test('P0-07 terminate the writer at append and snapshot boundaries, replay twice',async t=>{
  for(const point of ['beforeAppend','afterAppend','beforeSnapshot','afterSnapshot']) {
    const options={taskId:uuid(),projectId:'fixture',projectDir:temp(t),budget};
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {createMasterLedger} from './server/server-master-ledger.mjs';
      const ledger=createMasterLedger({...JSON.parse(process.argv[1]),fault(point,ev){
        if(point===process.argv[2] && ev.type==='Test') process.exit(19);
      }});
      await ledger.transaction(({s,commit})=>{s.example=1;commit('Test');});`,JSON.stringify(options),point],
      {windowsHide:true,timeout:15000});
    assert.equal(child.status,19,String(child.stderr));
    const one=await createMasterLedger(options).state();
    assert.equal(one.lastSeq,point==='beforeAppend'?1:2);
    assert.deepEqual(await createMasterLedger(options).state(),one);
  }
});

test('P0-07 P0-14 publish projection before archive, recover after replacement without repacking',async t=>{
  const projectDir=temp(t),file=write(projectDir,'project.mgem',(await packProject(createNewProject())).bytes);
  const selected=write(projectDir,'work/blender-agent/fixture/selected.json','old');
  const fbxPath=write(projectDir,'model.fbx',fbx),scriptPath=write(projectDir,'build.py','# build');
  let builds=0;
  const c=fixture(t,{projectDir,projectDigest:fileState(file).hash,policy:{deliveryAuthorized:true},
    buildPublication(s,d,scope){
      builds++;
      return buildAgentAsset(file,{...scope,id:'mesh',stage:'clay',fbxPath,scriptPath,
        checkpointId:d.evidence.candidate.id,projections:[{file:selected,base:fileState(selected),bytes:Buffer.from('new')}]});
    },publicationFault(_,i){if(i===1) throw Error('crash');}});
  await c.runOperation(await c.start('next_milestone'));
  const state=await c.ledger.state(),d=state.pendingDecision;
  assert.equal(d.evidence.phase,'publish');
  await assert.rejects(c.call('verify',{scope:'delivery',checkpointId:d.evidence.candidate.id,evidenceDigest:d.evidenceDigest}));
  assert.equal(fs.readFileSync(selected,'utf8'),'new');
  const archived=fileState(file);
  const {publicationFault,...opts}=c.opts;
  fs.unlinkSync(c.ledger.paths.snapshot);
  const first=await createMasterController(opts).recover();
  assert.equal(first.state,'COMPLETED');
  assert.equal(first.published.digest,archived.hash);
  assert.deepEqual(await createMasterController(opts).recover(),first);
  assert.equal(fileState(file).identity,archived.identity);
  assert.equal(builds,1);
  assert.equal(fs.readFileSync(c.ledger.paths.log,'utf8').split('\n').filter(x=>x && JSON.parse(x).type==='Published').length,1);
});

test('P0-08 cancel rejects late worker and drain waits, status afterSeq has no gaps',async t=>{
  for (const mode of ['drain','cancel']) {
    const c=fixture(t);
    const op=await c.start();
    const job=await c.claimJob(op);
    const result=await c.call('pause',{mode,reason:'stop'});
    if(mode==='drain') {
      assert.equal(result.state,'PAUSING');
      await c.settleJob(job,success(job));
    } else {
      assert.equal(result.epoch,1);
      await assert.rejects(c.settleJob(job,success(job)),{code:'STALE_EPOCH'});
    }
    assert.equal((await c.ledger.state()).state,'PAUSED');
    const page=await c.call('status',{afterSeq:0,limit:3},result.epoch);
    const page2=await c.call('status',{afterSeq:page.nextSeq},result.epoch);
    assert.deepEqual([...page.events,...page2.events].map(e=>e.seq),Array.from({length:page2.nextSeq},(_,i)=>i+1));
  }
  const runtime=createMockAgentRuntime([[{type:'start'},{type:'tool_call',name:'master_pause',callId:uuid(),args:'{"mode":'}]]);
  const events=[];
  await assert.rejects(async()=>{for await (const e of runtime.run({role:'scheduler',taskId:uuid(),turnId:uuid(),tools:[],epoch:0})) events.push(e);});
  assert.ok(!events.some(e=>e.type==='tool_call'));
});

test('P0-14 P1-09 stale archives and third values survive competing transactions, missing staging freezes',async t=>{
  for(const conflict of ['third','missing']) {
    const projectDir=temp(t),file=write(projectDir,'project.mgem','base'),base=fileState(file);
    await withProjectTransaction({projectDir},async tx=>{
      const intent=stagePublication(tx,{taskId:uuid(),operationId:uuid(),archive:{file,base,bytes:Buffer.from('ours')},mapping:[],evidence:null});
      if(conflict==='third') fs.writeFileSync(file,'third');
      else fs.unlinkSync(path.join(projectDir,intent.files[0].ref));
      await assert.rejects(commitPublication(tx,intent),{code:'OUTCOME_UNKNOWN'});
      assert.equal(fs.readFileSync(file,'utf8'),conflict==='third'?'third':'base');
    });
    await assert.rejects(withProjectTransaction({projectDir},()=>{}));
  }
  const projectDir=temp(t),file=write(projectDir,'project.mgem','base'),base=fileState(file);
  const save=value=>withProjectTransaction({projectDir},tx=>replaceArchive(tx,file,Buffer.from(value),base));
  const results=await Promise.allSettled(['one','two','three'].map(save));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  await withFileWriteLock(file,()=>assert.throws(()=>save('late'),{code:'BUSY'}));
});

test('P0-07 P0-15 P1-09 uncertain delivery retains reservation and never resends, late ID is queried read-only',async t=>{
  for (const known of [false,true]) {
    let sent=0,queries=0;
    const c=fixture(t,{estimateJob:()=>({tripoCalls:1}),executors:{produce:async (job,{effect})=>{
      await effect('generate',{tripoCalls:1},async (_,submitted)=>{
        sent++;
        if (known) await submitted('provider-id');
        throw Error('lost');
      });
    }}});
    await c.runOperation(await c.start());
    const state=await c.ledger.state();
    assert.equal(state.state,'RECOVERING');
    assert.equal(state.meter.reserved.tripoCalls,1);
    const opts={...c.opts,queryEffect:async e=>{queries++;return {status:'succeeded',createdOpId:e.createdOpId};}};
    const first=await createMasterController(opts).recover();
    assert.deepEqual(await createMasterController(opts).recover(),first);
    assert.equal(first.meter.reserved.tripoCalls,known?0:1);
    assert.equal(sent,1);
    assert.equal(queries,Number(known));
  }
});

test('P0-15 four candidates have one downstream route, no blind export on missing ID or terminal status',async t=>{
  for (const mode of ['ok','missing','timeout','login']) {
    const dir=temp(t),calls=[];
    const refs=Object.fromEntries(['front','left','right','back'].map(v=>[v,write(dir,v+'.png',png)]));
    const callTripo=async(action,p)=>{
      calls.push(action);
      if (action==='status') return {operationProtocol:1,loggedIn:mode!=='login'};
      if (action==='wait') return {createdOpId:p.createdOpId,status:mode==='timeout'?'pending':'succeeded',
        modelIds:p.step==='generate'?['d','a','c','b']:['a']};
      if (action!=='generate') assert.equal(p.modelId,'a');
      if (action==='export') return {downloadId:uuid(),status:'succeeded',export:{modelId:'a',
        fbx:write(p.outputDir,'part.fbx',fbx),resources:[write(p.outputDir,'texture.png',png)]}};
      return mode==='missing'?{models:['a']}:{createdOpId:uuid()};
    };
    const result=runTripoSoftPart({dir,refs,callTripo,run:uuid(),partId:'a',viewId:uuid()});
    if (mode==='ok') {
      const asset=await result;
      assert.equal(asset.tripoModelId,'a');
      assert.equal(asset.effectIds.length,4);
      assert.deepEqual(calls,['status','generate','wait','smart_uv','wait','retexture','wait','export']);
    } else {
      await assert.rejects(result,{code:mode==='login'?'TRIPO_AUTH_REQUIRED':'OUTCOME_UNKNOWN'});
      assert.equal(calls.filter(x=>x==='generate').length,Number(mode!=='login'));
      assert.ok(!calls.includes('export'));
    }
  }
});

test('P1-04 replan after confirmed drift keeps history out of new receipt edges',async t=>{
  const c=fixture(t);
  const {projectId,taskId}=c.opts;
  const initial=await c.ledger.state();
  const inputDigest=digest('next');
  const trusted=(type,epoch,extra)=>c.deliverTrustedEvent({trusted:true,source:'ui',projectId,taskId,epoch},
    {eventId:uuid(),type,expectedRevision:epoch,...extra});
  await trusted('InputChangeObserved',0,{observedDigest:inputDigest});
  const {userGate}=await c.ledger.state();
  await trusted('UserDecision',1,{scope:'input',gateId:userGate.gateId,decisionId:null,option:'approve',
    evidenceDigest:userGate.evidenceDigest,authorizationId:uuid(),expiresAt:new Date(Date.now()+60000).toISOString()});
  await c.call('revise',{kind:'inputs',inputDigest,reason:'update'},1);
  const updated=await c.ledger.state();
  assert.equal(updated.historyRef.inputVersion,initial.inputVersion);
  assert.equal(updated.historyRef.workspaceKey,initial.workspaceKey);
  assert.deepEqual(updated.selected,{});
  await c.call('plan',{intent:'production',bomConfirmation:'auto',goal:'build',target:'clay',
    wholeViews:'skip',budget,proposedBom:{parts:[{id:'a',name:'a',surfaceType:'hard_surface'}]}},1);
  const s=await c.ledger.state();
  assert.equal(s.bom.parent,null);
  assert.equal(Object.hasOwn(s.bom,'historyRef'),false);
});

test('P0-15 daemon binds the selected model and does not repeat a lost submission',async ()=>{
  const {createTripoDispatcher}=await import('../tripo_mcp/daemon.mjs');
  let clicks=0,downloads=0;
  const dispatch=createTripoDispatcher({
    generate(){ clicks++; return {createdOpId:'op'}; },
    waitForModels(){return {createdOpId:'op',modelIds:['a','b','c','d'],status:'succeeded'};},
    exportModels(p){ downloads++;assert.deepEqual(p.modelIds,['b']);return {items:[{modelId:'b'}]}; }
  });
  const effectId=uuid();
  await dispatch('generate',{effectId});
  await assert.rejects(dispatch('generate',{effectId}),/OUTCOME_UNKNOWN/);
  await assert.rejects(dispatch('export',{effectId:uuid(),previousOpId:'op',modelId:'b'}),/OUTCOME_UNKNOWN/);
  await dispatch('wait',{createdOpId:'op'});
  const reply=await dispatch('export',{effectId:uuid(),previousOpId:'op',modelId:'b'});
  assert.ok(reply.downloadId);
  assert.equal(clicks,1);
  assert.equal(downloads,1);
});

test('P1-04 keep, normalized values, collisions and history protection',async t=>{
  const root=temp(t),project=createNewProject(),file=path.join(root,'p.mgem');
  async function save(spec) {
    project.nodeGraph.proportionSpec=spec;
    write(root,'p.mgem',(await packProject(project)).bytes);
    return agentWorkspace(file);
  }
  const off=await save({enabled:false});
  assert.equal(off.stamp,'keep');
  assert.equal(off.key,await agentWorkspaceKey(file));
  assert.equal((await save({enabled:false,headRatio:7.2})).inputVersion,off.inputVersion);
  const on=await save({enabled:true,headRatio:7.2});
  assert.equal((await save({enabled:true,headRatio:7.2,preset:'other'})).inputVersion,on.inputVersion);
  const again=await save({enabled:false});
  assert.equal(again.key,off.key);
  assert.notEqual(again.dir,off.dir);
  assert.equal((await resolveWorkspace(project.id,on.inputVersion)).dir,on.dir);
  await withProjectTransaction({projectDir:root},tx=>{
    const req={projectId:project.id,projectPath:file,key:off.key,images:[],proportionSpec:{enabled:true}};
    assert.throws(()=>registerWorkspace(tx,{...req,stamp:'keep'}));
    assert.notEqual(registerWorkspace(tx,req).workspaceKey,again.workspaceKey);
  });
  const head=uuid(),source=uuid(),historical=uuid();
  write(root,path.relative(root,path.join(on.dir,head,'receipt.json')),JSON.stringify({id:head,mirroredFrom:source,historyRef:historical}));
  const protectedSet=await collectProtectedCheckpoints({dir:on.dir,tasks:[{historyRef:{checkpointId:head}}],candidateIds:[head,source]});
  assert.ok(protectedSet.reachable.has(source));
  assert.ok(!protectedSet.reachable.has(historical));
});

test('P1-13 early receipts beyond trace cap, veto, final provenance, replay and corrupt output',async t=>{
  const projectDir=temp(t),dir=path.join(projectDir,'work','blender-agent','test'),inputVersion=uuid();
  function add(stage,i,fields={}) {
    const id=uuid(),folder=path.join(dir,id);
    write(folder,'model.fbx',fbx);
    write(folder,'receipt.json',JSON.stringify({id,stage,partId:'a',createdBy:uuid(),createdAt:new Date(1700000000000+i).toISOString(),
      resources:{},score:10,sha256:sha256Hex(fbx),...fields}));
    return id;
  }
  const early=add('clay',0);
  for(let i=1;i<=66;i++) add('clay',i);
  const veto=add('clay',70,{flatExtrusionVeto:true});
  const source=add('tripo_mesh',80,{tripoModelId:'m',parent:uuid(),viewId:uuid(),effectIds:[uuid()]});
  const final=add('final',90,{parent:source,tripoModelId:'m'});
  assert.ok(!(await readAgentTrace(dir)).steps.some(s=>s.id===early));
  const opts={projectDir,dir,inputVersion,idempotencyKey:uuid(),taskId:uuid(),ids:[early,final],formats:['fbx','glb'],
    convertFbxToGlb:async()=>Buffer.from('glTFlegacy')};
  await assert.rejects(exportTraceCheckpoints({...opts,includeVetoed:false,ids:[veto]}));
  const out=await exportTraceCheckpoints(opts);
  assert.equal(out.items[1].tripo.tripoModelId,'m');
  for (const item of out.items) for(const f of item.files) assert.equal(f.sha256,sha256Hex(out.zipEntries[item[f.format+'File']]));
  const replay=await exportTraceCheckpoints({...opts,convertFbxToGlb:()=>{throw Error('no reconversion');}});
  assert.equal(replay.exportDir,out.exportDir);
  fs.writeFileSync(path.join(out.exportDir,out.items[0].glbFile),'changed');
  await assert.rejects(exportTraceCheckpoints(opts),{code:'ARTIFACT_CORRUPT'});
});

test('P1-01 P1-09 API to CLI to API preserves a completed head, waiting decision and epoch fence without snapshot',async t=>{
  const f=fixture(t),op=await f.start();
  const job=await f.claimJob(op);
  await f.settleJob(job,success(job));
  const a=await f.ledger.state(),bRuntime=createMockAgentRuntime([[{type:'start'},
    {type:'end',reason:'stop',result:{role:'scheduler',text:'ok',disposition:'reply'}}]],{track:'cli'});
  fs.unlinkSync(f.ledger.paths.snapshot);
  const c=createMasterController(f.opts);
  const b=await c.switchRuntime(bRuntime);
  assert.equal(b.track,'cli');
  assert.equal(b.epoch,a.epoch+1);
  assert.deepEqual(b.bindings,a.bindings);
  assert.deepEqual(b.meter.used.attempts,a.meter.used.attempts);
  await assert.rejects(f.settleJob(job,success(job)),{code:'STALE_EPOCH'});
  await c.runDecisionTurn(bRuntime,{taskId:b.taskId,projectId:b.projectId,role:'scheduler',epoch:b.epoch,
    messages:[{role:'assistant',content:[{type:'text',text:'old-private-context'}]}]});
  const [turn]=bRuntime.turns;
  assert.equal(turn.messages.length,1);
  const prompt=JSON.parse(turn.messages[0].content[0].text);
  assert.deepEqual(prompt.plan,b.plan);
  assert.equal(prompt.heads[0].id,b.selected.a);
  assert.equal(prompt.remainingBudget.jobs,budget.maxJobs-1);
  assert.doesNotMatch(JSON.stringify(turn.messages),/old-private-context/);
  const active=await f.call('advance',{planId:b.planId,maxJobs:8,until:'next_milestone',
    ...(b.pendingDecision && {decisionId:b.pendingDecision.decisionId})},b.epoch);
  await c.runOperation(active.operation.operationId);
  const waiting=await c.ledger.state();
  assert.equal(waiting.state,'WAITING_USER');
  assert.equal(waiting.meter.used.attempts['a:part_design'],1);
  const api=createMockAgentRuntime([]);
  const again=await c.switchRuntime(api,{previous:bRuntime});
  assert.equal(again.track,'api');
  assert.equal(again.epoch,b.epoch+1);
  assert.deepEqual(again.userGate,waiting.userGate);
  assert.deepEqual(again.meter.used.attempts,waiting.meter.used.attempts);
  assert.deepEqual(again.plan,a.plan);
  const {detectResumableParallelBatch}=await import('../scripts/agent-parallel.mjs');
  assert.equal(await detectResumableParallelBatch('',{}, {state:{...again,forkScope:{sequence:['clay']}}}),null);
});

import {startMorphoGemServer} from '../server.mjs';
import {withPublicationSkills} from '../server/server-blender-agent.mjs';
import {unpackProject} from '../public/mgem-project.mjs';
import {createTripoDispatcher} from '../tripo_mcp/daemon.mjs';

async function studio(t,options={},deliveryMode) {
  const directory=temp(t);
  const server=await startMorphoGemServer({port:0,sessionOptions:{directory,stateFile:path.join(directory,'session.json')},
    masterOptions:{runtime:createMockAgentRuntime([])},...options});
  t.after(async()=>{await server.agyMgr.close();server.sessionMgr.close();server.server.closeAllConnections();server.server.close();});
  const project=createNewProject();
  if (deliveryMode) project.nodeGraph.nodes.find(n=>n.type==='agent_settings').params.deliveryMode=deliveryMode;
  const {active}=await server.sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
  const request=async (url,body)=>{
    const response=await fetch(server.url+'/api/'+url,{headers:{origin:server.url,'content-type':'application/json'},
      ...(body && {method:'POST',body:JSON.stringify(body)})});
    const reply=await response.json();
    assert.equal(response.status,200,JSON.stringify(reply.error));
    return reply;
  };
  return {active,request,agyMgr:server.agyMgr,projectDir:active.directory,projectId:active.id};
}

test('B01 B12 real session and master bootstrap replay the marked publication before normal access',async t=>{
  for (const entry of ['master/status','session/open-recent']) {
    const {active,request,projectDir,projectId}=await studio(t);
    const file=active.path,groupId='G'.repeat(65),skills=[{skillId:'Armor',version:digest('armor')}];
    const selected=write(projectDir,'work/blender-agent/fixture/selected.json','old');
    const fbxPath=write(projectDir,'model.fbx',fbx),scriptPath=write(projectDir,'build.py','# build');
    const c=fixture(t,{projectDir,projectId,projectDigest:fileState(file).hash,policy:{deliveryAuthorized:true},
      async buildPublication(s,d,scope){
        const built=await buildAgentAsset(file,{...scope,id:'mesh',stage:'clay',fbxPath,scriptPath,
          checkpointId:d.evidence.candidate.id,projections:[{file:selected,base:fileState(selected),bytes:Buffer.from('new')}]});
        built.archive.bytes=await withPublicationSkills(built.archive.bytes,groupId,skills);
        return built;
      },publicationFault(_,i){if(i===0) throw Error('crash');}});
    await c.runOperation(await c.start('next_milestone'));
    const d=(await c.ledger.state()).pendingDecision;
    await assert.rejects(c.call('verify',{scope:'delivery',checkpointId:d.evidence.candidate.id,evidenceDigest:d.evidenceDigest}));
    assert.ok(fs.existsSync(path.join(projectDir,'.publish-pending.json')));
    await assert.rejects(withProjectTransaction({projectDir},()=>{}),{code:'OUTCOME_UNKNOWN'});
    if (entry==='session/open-recent') await request(entry,{path:file});
    const status=await request('master/status');
    assert.equal(status.data.state,'COMPLETED');
    assert.equal(status.taskId,c.opts.taskId);
    assert.equal(fs.existsSync(path.join(projectDir,'.publish-pending.json')),false);
    const {project}=await unpackProject(fs.readFileSync(file));
    assert.equal(project.projectGroupId,groupId);
    assert.deepEqual(project.skillSnapshot,skills);
    await assert.rejects(withPublicationSkills(fs.readFileSync(file),'bad group',skills));
    assert.equal((await c.ledger.state()).published.digest,fileState(file).hash);
    assert.equal((await request('session')).active.sha256,fileState(file).hash);
  }
});

test('B02 B05 server forwards the daemon and reconciles an interrupted Tripo job once',async t=>{
  for (const nested of [false,true]) {
    const actions=[];
    const dispatch=createTripoDispatcher({
      generate:()=>({createdOpId:'remote'}),
      queryOp:({createdOpId})=>({createdOpId,status:'succeeded'})
    });
    const callTripo=(action,p)=>{actions.push(action);return dispatch(action,p);};
    const {request,projectDir,projectId,active}=await studio(t,nested?
      {masterOptions:{runtime:createMockAgentRuntime([]),callTripo}}:{callTripo});
    const w=await agentWorkspace(active.path);
    const c=fixture(t,{projectDir,projectId,inputDigest:w.inputDigest,inputVersion:w.inputVersion,
      workspaceKey:w.workspaceKey,estimateJob:()=>({tripoCalls:6}),executors:{produce:async (job,{effect})=>{
        await effect('generate',{tripoCalls:1},async(effectId,submitted)=>{
          const op=await callTripo('generate',{effectId});
          await submitted(op.createdOpId);
          throw Error('response lost');
        });
      }}});
    await c.runOperation(await c.start());
    assert.equal((await c.ledger.state()).meter.reserved.tripoCalls,6);
    const status=await request('master/status');
    assert.equal(status.data.state,'PAUSED');
    assert.equal(status.data.budget.reserved.tripoCalls,0);
    assert.equal(status.data.budget.used.tripoCalls,1);
    assert.ok(status.data.resumeGate.gateId);
    await request('master/status');
    assert.deepEqual(actions,['generate','query_effect']);
  }
});

test('B03 new UI tasks allow production and preserve explicit zero limits',async t=>{
  for (const deliveryMode of [undefined,'full']) for (const explicit of [false,true]) {
    const {request}=await studio(t,{},deliveryMode);
    await request('master/event',{type:'UserMessageReceived',message:'hello',
      ...(explicit && {budget:{...budget,maxTripoCalls:0,maxCostMicros:0}})});
    const {data}=await request('master/status');
    assert.equal(data.budget.limit.maxTripoCalls,!explicit && deliveryMode==='full'?64:0);
    assert.equal(data.budget.limit.maxCostMicros,explicit?0:10000000);
  }
});

test('the progress graph reports parallel Master workers and freezes before they finish draining',async t=>{
  const release=Promise.withResolvers(),claimed=[];
  const runtime=createMockAgentRuntime([[{type:'start'},{type:'end',reason:'stop',result:{role:'scheduler',text:'Ready',disposition:'reply'}}]]);
  const {projectId,request,agyMgr}=await studio(t,{masterOptions:{runtime,review:{},estimateJob:()=>({}),
    executors:{produce:async job=>{
      claimed.push(job);
      await release.promise;
      return {ok:false,code:'WORKER_FAILED'};
    }}}});
  const {taskId}=await request('master/event',{type:'UserMessageReceived',message:'build',feeAuthorized:true});
  const submit=async(action,args)=>{
    const {revision}=await request('master/status');
    const reply=await agyMgr.externalMaster({projectId,taskId,action,turnId:uuid(),checkAuthorization(){},
      args:{expectedRevision:revision,idempotencyKey:uuid(),...args}});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    return reply.data;
  };
  const parts=['left','right','queued'].map(id=>({id,name:'Part '+id,surfaceType:'hard_surface'}));
  const plan=await submit('plan',{intent:'production',bomConfirmation:'auto',goal:'build',target:'part_views',wholeViews:'skip',
    budget:{...budget,maxTripoCalls:0,maxAttemptsPerStage:5,maxParallel:2},proposedBom:{parts}});
  const trace=()=>request('agy/trace?projectId='+projectId);
  try {
    await submit('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,until:'one_stage',maxJobs:2});
    for(let i=0;i<100 && claimed.length<2;i++) await new Promise(resolve=>setTimeout(resolve,20));
    const live=await trace();
    assert.equal(live.ticking,true);
    assert.equal(live.activeNodes.length,2);
    assert.deepEqual(live.activeNodes.map(n=>n.runId).sort(),claimed.map(j=>j.jobId).sort());
    for (const n of live.activeNodes) {
      assert.equal(n.partName,'Part '+n.partId);
      assert.equal(n.stage,'part_design');
      assert.equal(n.role,'builder');
      assert.ok(Date.parse(n.startedAt)<=live.serverNow);
      assert.ok(!('upperBound' in n));
    }
    await request('master/action',{taskId,action:'pause',args:{mode:'drain'}});
    const draining=await trace();
    assert.equal(draining.status,'pausing');
    assert.equal(draining.running,false);
    assert.equal(draining.ticking,false);
    assert.equal(draining.busy,true);
    assert.deepEqual(draining.activeNodes,[]);
    assert.ok(draining.activeMs>=live.activeMs);
    await request('master/action',{taskId,action:'pause',emergency:true});
    const stopped=await trace();
    assert.equal(stopped.status,'aborted');
    assert.equal(stopped.activeMs,draining.activeMs);
    assert.equal(stopped.running,false);
    assert.deepEqual(stopped.activeNodes,[]);
  } finally { release.resolve(); }
});

test('B02 B03 a server-created task drives a metered Tripo worker through the injected dispatcher',async t=>{
  const calls=[];
  const release=Promise.withResolvers();
  const runtime=createMockAgentRuntime([[{type:'start'},{type:'end',reason:'stop',result:{role:'scheduler',text:'Ready',disposition:'reply'}}]]);
  const dispatch=createTripoDispatcher({
    status:()=>({loggedIn:true}),
    generate:()=>({createdOpId:'gen-01'}),
    waitForModels:()=>({createdOpId:'gen-01',status:'failed'})
  });
  const {projectId,request,agyMgr}=await studio(t,{
    callTripo:(action,p)=>{calls.push(action);return dispatch(action,p);},
    masterOptions:{runtime,review:{},estimateJob:()=>({tripoCalls:6}),
      executors:({callTripo,projectDir})=>({produce:async(job,{effect})=>{
        await release.promise;
        const refs=Object.fromEntries(['front','left','right','back'].map(v=>[v,write(projectDir,v+'.png',png)]));
        await runTripoSoftPart({dir:projectDir,refs,run:job.jobId,partId:job.partId,viewId:uuid(),callTripo,effect});
      }})}
  },'full');
  const {taskId}=await request('master/event',{type:'UserMessageReceived',message:'build',feeAuthorized:true,confirmBeforeProduction:false});
  const submit=async(action,args)=>{
    const {revision}=await request('master/status');
    const reply=await agyMgr.externalMaster({projectId,taskId,action,turnId:uuid(),checkAuthorization(){},
      args:{expectedRevision:revision,idempotencyKey:uuid(),...args}});
    assert.ok(reply.ok,JSON.stringify(reply.error));
    return reply.data;
  };
  const plan=await submit('plan',{intent:'production',bomConfirmation:'auto',goal:'build',target:'final',wholeViews:'skip',
    budget:{...budget,maxAttemptsPerStage:5,maxParallel:1},proposedBom:{parts:[{id:'body',name:'Body',surfaceType:'organic'}]}});
  assert.ok(Number.isSafeInteger(plan.decision.evidence.estimate.costMicros));
  await submit('advance',{planId:plan.planId,decisionId:plan.decision.decisionId,until:'one_stage',maxJobs:1});
  try {
    // A host-driven operation has no foreground chat session.
    const trace=await request('agy/trace?projectId='+projectId);
    assert.equal(trace.running,true);
    assert.equal(trace.busy,true);
    assert.equal(trace.status,'running');
  } finally { release.resolve(); }
  let state;
  for(let i=0;i<50;i++){
    state=(await request('master/status')).data;
    if(!state.active) break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.deepEqual(calls,['status','generate','wait']);
  assert.equal(state.budget.used.tripoCalls,1);
  assert.equal(state.budget.reserved.tripoCalls,0);
  assert.equal((await request('agy/trace?projectId='+projectId)).running,false);
});
