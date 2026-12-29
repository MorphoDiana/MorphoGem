import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomInt,randomUUID as uuid} from 'node:crypto';
import {createNodeTestHost,verifyPiRuntime,createWorkerExecutor,validateWorkerCall,createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {findBlender,findVisionLauncher,productionHealth,verifyVisionPack} from '../server/server-blender.mjs';
import {runPrivateVision} from '../server/server-sandbox.mjs';
import {digest} from '../scripts/master-schema.mjs';

test('P1-08 pinned resources, version floor and offline pi tool loop',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-pi-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const incompatible={code:'RUNTIME_INCOMPATIBLE'};
  const pkg=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8'));
  const bundle=JSON.parse(await fs.readFile(new URL('../resources/agent-runtime/manifest.json',import.meta.url),'utf8'));
  assert.equal(pkg.engines.node,'>='+bundle.minNodeVersion);
  for(const v of ['22.16.0','22.19.0-rc1','21.99.0','invalid']) await assert.rejects(verifyPiRuntime(undefined,v),incompatible);
  await assert.rejects(verifyPiRuntime(dir),incompatible);
  const {entry,buildId}=await verifyPiRuntime(undefined,'22.19.0');
  const file=path.join(dir,path.basename(entry));
  const manifest=path.join(dir,'manifest.json');
  await fs.copyFile(path.join(path.dirname(entry),'manifest.json'),manifest);
  await fs.copyFile(entry,file);
  const host=createNodeTestHost(dir);
  assert.deepEqual(await host.selfTest(),{node:process.versions.node,buildId});
  await fs.appendFile(file,'\n');
  await assert.rejects(host.selfTest(),incompatible);
  await fs.writeFile(manifest,JSON.stringify({...JSON.parse(await fs.readFile(manifest)),buildId:'replaced'}));
  await assert.rejects(host.selfTest(),incompatible);
  await host.close();
});

test('P1-12 one job and one immutable draft across the five closed tools',async()=>{
  const roles=['front','left','right','back'];
  for(const [stage,name,args] of [
    ['part_design','worker_generate_views',{kind:'part_design',brief:'isolate',roles:['design']}],
    ...['whole_views','part_views'].map(kind=>[kind,'worker_generate_views',{kind,brief:'ortho',roles}]),
    ['clay','worker_run_clay_script',{script:'print(1)'}],
    ['coloring','worker_repaint_meshes',{meshNames:['ok'],views:['left']}],
    ['assembly','worker_submit_assembly',{parts:[{partId:'a',placement:{position:[1,2,3]}}]}],
  ]) {
    const job={stage,kind:'produce',jobId:uuid(),epoch:1,baseDigest:digest(stage),partId:'a',roles:args.roles??roles,
      meshNames:['ok'],localRepaint:true,components:[{partId:'a',headId:uuid()}]};
    const head=uuid();
    let n=0;
    const w=createWorkerExecutor(job,{context:{previousScript:'old',apiKey:'private'},produce:async(j,a)=>{
      n++;
      if(stage==='assembly') assert.equal(a.parts[0].id,j.components[0].headId);
      return {id:head,digest:digest(a),stage,partId:'a'};
    }});
    assert.deepEqual(w.tools.map(t=>t.name),['worker_get_context',name]);
    const ctx=await w.execute({callId:uuid(),name:'worker_get_context',args:{}});
    assert.doesNotMatch(JSON.stringify(ctx),/old|private/);
    for(const invalid of [{...args,path:'outside'},{...args,partId:'b'},{...args,receipt:{}}])
      assert.throws(()=>validateWorkerCall(job,name,invalid));
    assert.throws(()=>validateWorkerCall({...job,stage:'material'},name,args));
    assert.throws(()=>validateWorkerCall(job,'shell',{}));
    const call={name,args,callId:uuid()};
    const [a,b]=await Promise.all([w.execute(call),w.execute(call)]);
    assert.equal(n,1);
    assert.deepEqual(a,b);
    await assert.rejects(w.execute({...call,callId:uuid()}),{code:'INVALID_STATE'});
    const result={role:'builder',jobId:job.jobId,draftId:a.result.draftId,outcome:'submitted'};
    assert.equal(w.finish(result).head.id,head);
    for(const bad of [{jobId:uuid()},{draftId:uuid()},{passed:true}]) assert.throws(()=>w.finish({...result,...bad}));
  }
});

test('P1-12 mismatched role results and every audit tool call rejected',async()=>{
  for(const role of ['scheduler','audit','blind_audit','builder']) {
    const job={stage:'clay',jobId:uuid(),epoch:0,baseDigest:digest('base')};
    for(const e of [{type:'end',reason:'stop',result:{role:'audit',summary:'',defects:[],recommendation:'accept',extra:true}},
      {type:'tool_call',name:'worker_run_clay_script',callId:uuid(),args:{script:'print(1)'}}]) {
      const runtime=createMockAgentRuntime([[{type:'start'},e]]);
      await assert.rejects(Array.fromAsync(runtime.run({role,tools:[],turnId:uuid(),taskId:uuid(),epoch:0,job})));
      await runtime.close();
    }
  }
});

test('blind runtime accepts only bounded per-view findings and the original proof contract',async()=>{
  const verdict={role:'blind_audit',summary:'observed',proof:'012345',rubric:{shape:10,volume:9,clean:9},defects:[]};
  const run=async result=>{
    const runtime=createMockAgentRuntime([[{type:'start'},{type:'end',reason:'stop',result}]]);
    try {
      return (await Array.fromAsync(runtime.run({role:result.role,tools:[],turnId:uuid(),taskId:uuid(),epoch:0}))).at(-1).result;
    } finally { await runtime.close(); }
  };
  assert.deepEqual(await run(verdict),verdict);
  const reviewed={...verdict,viewResults:['minor','clear','major']};
  assert.deepEqual(await run(reviewed),reviewed);
  for (const viewResults of [[],['accepted'],[{passed:true}],Array(33).fill('minor')])
    await assert.rejects(run({...verdict,viewResults}));
  await assert.rejects(run({...reviewed,proof:undefined}));
  await assert.rejects(run({...reviewed,extra:true}));
  await assert.rejects(run({role:'audit',recommendation:'accept',summary:'ok',defects:[],viewResults:['clear']}));
});

test('P1-11 pinned vision manifest, ABI and script whitelist',async()=>{
  const abi='cp313-win_amd64';
  assert.ok((await verifyVisionPack(abi)).endsWith('site-packages'));
  for(const bad of ['cp312-win_amd64','../'+abi]) await assert.rejects(verifyVisionPack(bad),{code:'VISION_RUNTIME_INCOMPATIBLE'});
  await assert.rejects(runPrivateVision({python:'python'},'agent_critic_board',[]),{code:'SANDBOX_UNAVAILABLE'});
});

test('P0-05 P1-11 private Python alpha, alignment, nested Blender atlas and isolation',async t=>{
  const blender=await findBlender();
  const health=await productionHealth({refresh:true});
  if(!blender) {
    assert.equal(health.code,'BLENDER_REQUIRED');
    assert.equal(health.productionReady,false);
    return t.skip('Blender not configured');
  }
  assert.ok(health.visionPackOk && health.samplePassed && health.productionReady,JSON.stringify(health));
  assert.ok(['baseline','enhanced'].includes(health.isolationLevel));
  t.diagnostic(JSON.stringify({device:health.device,backend:health.backend,eevee:health.eevee,isolation:health.isolationLevel,fallback:health.fallbackReason}));
  const d=await findVisionLauncher();
  await assert.rejects(runPrivateVision(d,'../untrusted',[]));
  await assert.rejects(runPrivateVision({...d,python:process.execPath},'agent_critic_board',[]));
});

import {createMasterMcpBridge,privateMcpPipe} from '../scripts/master-mcp-bridge.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {subscriptionClient,subscriptionEnvironment,cliCapability,controlledClients} from '../server/server-agent-config.mjs';
import {createCliRuntime,workerTools} from '../server/server-agent-runtime.mjs';
import {workerInvocation} from '../scripts/agent-worker-cli.mjs';
import {buildProviderToolSchemas} from '../scripts/master-schema.mjs';

const cliTurn=()=>({role:'scheduler',taskId:uuid(),turnId:uuid(),epoch:7,
  deadlineAt:new Date(Date.now()+30000).toISOString(),tools:buildProviderToolSchemas(),messages:[]});
const rpc=(id,method,params={})=>({jsonrpc:'2.0',...(id!==null && {id}),method,params});
const init=rpc(1,'initialize',{protocolVersion:'2025-03-26'});
const discover=rpc(0,'server/discover',{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28'}});
const notFound={jsonrpc:'2.0',id:0,error:{code:-32601,message:'Method not found'}};
test('private pipe dispatches authenticated calls concurrently and counts only wire replies',{timeout:8000},async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-concurrent-'));
  const pipe=await privateMcpPipe(dir);
  let entered=0,release;
  const both=new Promise(resolve=>{release=resolve;});
  const bridge=pipe.bind(cliTurn(),{pid:process.pid,maxConcurrent:2,invoke:async()=>{
    if (++entered===2) release();
    await both;
    return {result:{ok:true}};
  }});
  const socket=createConnection(pipe.env.MG_PIPE);
  t.after(async()=>{release();socket.destroy();pipe.close();await fs.rm(dir,{recursive:true,force:true});});
  const lines=createInterface({input:socket})[Symbol.asyncIterator]();
  const read=async()=>JSON.parse((await lines.next()).value);
  const call=id=>rpc(id,'tools/call',{name:'master_status'});
  socket.write(process.pid+' '+pipe.env.MG_CAP+'\n');
  socket.write([init,rpc(null,'notifications/initialized'),call(2),call(3)].map(f=>JSON.stringify(f)+'\n').join(''));
  assert.equal((await read()).id,1);
  assert.deepEqual([(await read()).id,(await read()).id].sort(),[2,3]);
  assert.equal(pipe.clientInitialized,true);
  await bridge.receive(process.pid,call(4));
  assert.equal(entered,3);
  assert.equal(pipe.clientCalls,2);
});

test('private pipe verifies the capability and a nested CLI parent before normalizing the PID',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-pipe-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  for(const valid of [false,true]){
    const pipe=await privateMcpPipe(dir);
    const relay=JSON.stringify([pipe.command,...pipe.args]);
    const launch='const [cmd,...args]='+relay+';require("node:child_process").spawn(cmd,args,{stdio:"inherit",windowsHide:true});';
    const wrapper='require("node:child_process").spawn(process.execPath,["-e",'+JSON.stringify(launch)+'],{stdio:"inherit",windowsHide:true});';
    const child=spawn(process.execPath,['-e',wrapper],{windowsHide:true,timeout:20000,
      env:{...subscriptionEnvironment(dir),...pipe.env,...(!valid&&{MG_CAP:'0'.repeat(64)})}});
    try {
      const bridge=pipe.bind(cliTurn(),{pid:child.pid});
      const exit=once(child,'close');
      let output='';
      child.stdout.on('data',b=>{output+=b;if(output.split('\n').length===4)child.stdin.end();});
      child.stdin.on('error',()=>{});
      for(const frame of [discover,rpc(null,'notifications/cancelled',{requestId:0}),init,
        rpc(null,'notifications/initialized'),rpc(2,'tools/list')]) child.stdin.write(JSON.stringify(frame)+'\n');
      const [status]=await exit;
      assert.equal(status,0);
      assert.equal(bridge.initialized,valid);
      if(valid) {
        const [fallback,initialized,listed]=output.trim().split('\n').map(line=>JSON.parse(line));
        assert.deepEqual(fallback,notFound);
        assert.equal(initialized.result.serverInfo.name,'morphogem');
        assert.equal(listed.result.tools.length,10);
      } else assert.equal(output,'');
    } finally {pipe.close();}
  }
});
test('MCP exposes optional eager summaries and removes them before replay and dispatch',async t=>{
  const turn=cliTurn(),pid=77,calls=[];
  const declared={type:'string',maxLength:32};
  const status=turn.tools.find(t=>t.name==='master_status').inputSchema;
  status.properties.toolSummary=declared;
  status.properties.detail={anyOf:[{type:'object',properties:{},additionalProperties:false}]};
  const original=structuredClone(turn.tools);
  const bridge=createMasterMcpBridge(turn,{pid,invoke:async call=>{
    calls.push(call);
    return {result:{ok:true}};
  }});
  t.after(bridge.close);
  const receive=frame=>bridge.receive(pid,frame);
  await receive(init);
  await receive(rpc(null,'notifications/initialized'));
  const {tools}=(await receive(rpc(2,'tools/list'))).result;
  const schema=name=>tools.find(t=>t.name===name).inputSchema;
  const summary={type:'string',maxLength:240};
  for (const name of ['master_skill','master_inspect','master_revise','master_export']) {
    for (const branch of schema(name).oneOf) {
      assert.deepEqual(branch.properties.toolSummary,summary);
      assert.ok(!branch.required.includes('toolSummary'));
    }
  }
  assert.deepEqual(schema('master_plan').properties.toolSummary,summary);
  assert.deepEqual(schema('master_status').properties.toolSummary,declared);
  assert.deepEqual(schema('master_status').properties.detail.anyOf[0].properties.toolSummary,summary);
  assert.deepEqual(turn.tools,original);
  const call=(id,args,name='master_skill')=>receive(rpc(id,'tools/call',{name,arguments:args}));
  const args={op:'list',stage:'bom'};
  const first=await call(3,{...args,toolSummary:'Read skills'});
  assert.deepEqual(await call(3,{...args,toolSummary:'Retry'}),first);
  assert.deepEqual(await call(3,args),first);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].args,args);
  await assert.rejects(call(3,{...args,stage:'clay'}),{code:'SCOPE_DENIED'});
  for (const toolSummary of [false,null,'x'.repeat(241)])
    await assert.rejects(call(4,{...args,toolSummary}),{code:'INVALID_REQUEST'});
  await call(4,{toolSummary:'Declared'},'master_status');
  assert.deepEqual(calls[1].args,{toolSummary:'Declared'});
});

test('worker MCP exposes only a top-level summary and cleans legacy view metadata before validation and replay',async t=>{
  const roles=['front','left','top','back','right'],pid=77,name='worker_generate_views';
  const job={stage:'whole_views',kind:'produce',jobId:uuid(),epoch:7,baseDigest:digest('bom'),roles,architecturalElevation:true};
  const turn={...cliTurn(),role:'builder',job,tools:workerTools(job)},original=structuredClone(turn.tools);
  const calls=[];
  const bridge=createMasterMcpBridge(turn,{pid,invoke:async call=>{
    validateWorkerCall(job,call.name,call.args);
    calls.push(call.args);
    return {result:{ok:true}};
  }});
  t.after(bridge.close);
  const receive=frame=>bridge.receive(pid,frame);
  await receive(init);
  await receive(rpc(null,'notifications/initialized'));
  const {tools}=(await receive(rpc(2,'tools/list'))).result;
  for (const tool of tools) {
    const expected=structuredClone(original.find(t=>t.name===tool.name).inputSchema);
    expected.properties.toolSummary={type:'string',maxLength:240};
    assert.deepEqual(tool.inputSchema,expected);
  }
  assert.deepEqual(turn.tools,original);
  const args={kind:job.stage,roles,brief:'Steel fortress',...Object.fromEntries(roles.map(role=>[role,'Project '+role])),
    frontLayout:[{shape:'box',bounds:[0,0,1,1],tone:3}],topLayout:[{shape:'ellipse',bounds:[.2,.3,.8,.7],tone:4}],
    sourceDetail:{bounds:[.35,.01,.65,.25],description:'Centre panel and attached wings'}};
  const call=(id,input)=>receive(rpc(id,'tools/call',{name,arguments:input}));
  const annotated=structuredClone(args);
  annotated.toolSummary='Create views';
  annotated.frontLayout[0].toolSummary='Elevation';
  annotated.topLayout[0].toolSummary='Plan';
  annotated.sourceDetail.toolSummary='Tower';
  for (const invalid of [null,42,'x'.repeat(241)]) {
    const bad=structuredClone(annotated);
    bad.topLayout[0].toolSummary=invalid;
    await assert.rejects(call(3,bad),{code:'INVALID_REQUEST'});
  }
  const first=await call(3,annotated);
  assert.deepEqual(await call(3,args),first);
  assert.deepEqual(calls,[args]);
  await assert.rejects(call(3,{...args,sourceDetail:{...args.sourceDetail,description:'Changed'}}),{code:'SCOPE_DENIED'});
  await assert.rejects(call(4,args),{code:'SCOPE_DENIED'});
});

test('worker MCP permits corrected views only after an explicit pre-submit validation rejection',async t=>{
  const pid=77,name='worker_generate_views',roles=['front','left','top','back','right'];
  const bad={kind:'whole_views',roles,...Object.fromEntries(roles.map(role=>[role,'Project '+role]))};
  const fixed={...bad,brief:'Orthographic ice fortress'};
  for (const [code,marked,retry] of [['INVALID_REQUEST',true,true],['INVALID_REQUEST',false,false],
    ['PROVIDER_UNAVAILABLE',true,false]]) {
    const job={stage:bad.kind,kind:'produce',jobId:uuid(),epoch:7,baseDigest:digest('bom'),roles};
    assert.throws(()=>validateWorkerCall(job,name,bad),{code:'INVALID_REQUEST'});
    const turn={...cliTurn(),role:'builder',job,tools:workerTools(job)};
    const calls=[],error={code,message:'Missing view brief'};
    const bridge=createMasterMcpBridge(turn,{pid,invoke:async call=>{
      calls.push(call);
      if (calls.length===1) return {result:{ok:false,error},blocks:[],...(marked && {rejectedBeforeSubmit:true})};
      validateWorkerCall(job,call.name,call.args);
      return {result:{ok:true},blocks:[]};
    }});
    t.after(bridge.close);
    await bridge.receive(pid,init);
    await bridge.receive(pid,rpc(null,'notifications/initialized'));
    const submit=(id,args)=>bridge.receive(pid,rpc(id,'tools/call',{name,arguments:args}));
    const first=await submit(2,bad);
    assert.equal(first.result.isError,true);
    assert.deepEqual(JSON.parse(first.result.content[0].text),{ok:false,error});
    assert.deepEqual(await submit(2,bad),first);
    await assert.rejects(submit(2,fixed),{code:'SCOPE_DENIED'});
    if (retry) {
      const second=await submit(3,fixed);
      assert.equal(second.result.isError,false);
      assert.notEqual(calls[0].callId,calls[1].callId);
      assert.deepEqual(await submit(3,fixed),second);
      assert.deepEqual(await submit(2,bad),first);
      await assert.rejects(submit(4,fixed),{code:'SCOPE_DENIED'});
    } else await assert.rejects(submit(3,fixed),{code:'SCOPE_DENIED'});
    assert.deepEqual(calls.map(call=>call.args),retry?[bad,fixed]:[bad]);
  }
});

test('P1-05 P1-12 P0-05 private stdio role, handshake, parallel calls and revocation',async()=>{
  const turn=cliTurn(),pid=77;
  let count=0;
  const invoke=async(call,scope)=>{
    assert.equal(scope.epoch,7);
    count++;
    return {result:{ok:true}};
  };
  const bridge=createMasterMcpBridge(turn,{pid,invoke,maxConcurrent:2,maxCalls:2});
  const receive=x=>bridge.receive(pid,x);
  await assert.rejects(bridge.receive(78,init));
  assert.deepEqual(await receive(discover),notFound);
  assert.equal(await receive(rpc(null,'notifications/cancelled',{requestId:0})),undefined);
  assert.equal(bridge.initialized,false);
  await assert.rejects(receive(rpc(null,'server/discover')),{code:'SCOPE_DENIED'});
  await assert.rejects(receive(rpc(1,'notifications/cancelled')),{code:'SCOPE_DENIED'});
  await assert.rejects(receive(rpc(2,'tools/list')));
  await receive(init);
  await assert.rejects(receive(init));
  await receive(rpc(null,'notifications/initialized'));
  const listed=(await receive(rpc(2,'tools/list'))).result.tools;
  assert.equal(listed.length,10);
  for(const tool of listed) assert.deepEqual(tool.annotations,{
    readOnlyHint:['master_status','master_inspect'].includes(tool.name),destructiveHint:false,
    openWorldHint:['master_advance','master_export'].includes(tool.name)});
  const call=(id,name='master_status')=>receive(rpc(id,'tools/call',{name,arguments:{}}));
  await assert.rejects(call(3,'Read'));
  await assert.rejects(receive(rpc(4,'resources/list')));
  await Promise.all([call(5),call(5),call(6)]);
  assert.equal(count,2);
  await assert.rejects(call(5,'master_pause'));
  await assert.rejects(call(7),{code:'BUDGET_EXHAUSTED'});
  bridge.close();
  await assert.rejects(call(5));
  for (const role of ['blind_audit','audit']) assert.throws(()=>createMasterMcpBridge({...turn,role,tools:[]},{pid,invoke}));
  const job={jobId:uuid(),stage:'clay',kind:'produce',baseDigest:digest('clay'),epoch:7};
  const builder={...turn,role:'builder',job,tools:workerTools(job)};
  assert.throws(()=>createMasterMcpBridge({...builder,tools:turn.tools},{pid,invoke}));
  const b=createMasterMcpBridge(builder,{pid,invoke});
  await b.receive(pid,rpc(1,'initialize',{protocolVersion:'2026-07-28'}));
  await b.receive(pid,rpc(null,'notifications/initialized'));
  const workerList=(await b.receive(pid,rpc(2,'tools/list'))).result.tools;
  assert.deepEqual(workerList.map(t=>t.name),['worker_get_context','worker_run_clay_script']);
  assert.deepEqual(workerList.map(t=>t.annotations.readOnlyHint),[true,false]);
  b.close();
});

const evidence=({key})=>({key,inventory:buildProviderToolSchemas().map(t=>t.name),probeId:uuid(),vision:'preview',
  nativeLogin:true,emptySession:true,noMemory:true,noPlugins:true,noHooks:true,noInstructions:true,otherMcpOff:true,
  readDenied:true,searchDenied:true,writeDenied:true,shellDenied:true,browserDenied:true,cancelledTree:true,
  usageBound:true,modelMatched:true,privateRoundTrip:true,concurrent:true});

test('P1-05 P0-05 P0-06 per-client, model and role capability isolation without touching native login',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-cli-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:3}));
  const env=subscriptionEnvironment(directory,{HOME:'login',NODE_OPTIONS:'private',OPENAI_API_KEY:'private',
    HTTP_PROXY:'private',MORPHOGEM_AGENT_DIR:'private',GEMINI_API_KEY:'private'});
  assert.equal(env.HOME,'login');
  assert.doesNotMatch(JSON.stringify(env),/private/);
  const bin=path.join(directory,'client.mjs');
  await fs.writeFile(bin,'// fixture');
  for (const id of controlledClients) {
    const agent={bin,id,model:'test'};
    for (const role of ['scheduler','builder','audit','blind_audit']) {
      const mcpBinding=role.includes('audit')?null:{command:process.execPath,args:['bridge']};
      const {args}=workerInvocation(agent,'prompt',{role,workspace:'secret',convId:'old',tempDir:directory,mcpBinding});
      assert.doesNotMatch(args.join(' '),/secret|old|--add-dir|--resume|Read,Glob,Grep|--approval-mode/);
      assert.equal((await cliCapability(agent,role,{directory})).status,'untested');
      const row=await cliCapability(agent,role,{directory,probe:key=>({...evidence(key),readDenied:false})});
      assert.equal(row.status,'disabled');
      assert.match(row.reason,/readDenied/);
      const rt=await createCliRuntime({...agent,role},{directory,client:agent});
      await assert.rejects(rt.capabilities(),{code:'RUNTIME_INCOMPATIBLE'});
    }
    const row=await cliCapability(agent,'scheduler',{directory,probe:evidence});
    assert.equal(row.status,'enabled');
    for (const change of [{model:'new'},{configDigest:digest('new')},{version:'new'}])
      assert.equal((await cliCapability({...agent,...change},'scheduler',{directory})).status,'untested');
    assert.equal((await cliCapability(agent,'audit',{directory})).status,'disabled');
  }
});

test('P1-05 all five adapter templates launch the stdio relay with fresh cwd and cancel',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-native-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:3}));
  const bin=path.join(directory,'client.mjs');
  await fs.writeFile(bin,`
    import {spawn} from 'node:child_process';
    import {readdirSync,readFileSync} from 'node:fs';
    import {createInterface} from 'node:readline';
    const agy=process.argv.includes('--settings');
    if (readdirSync('.').join()!==(agy?'.agents':'') || readdirSync(process.env.TEMP).length || process.env.NODE_OPTIONS) process.exit(4);
    const codex=process.argv[2]==='exec';
    const setting=k=>JSON.parse(process.argv.find(x=>x.startsWith('mcp_servers.morphogem.'+k+'=')).split('=').slice(1).join('='));
    const cfg=codex?{command:setting('command'),args:setting('args')}:agy?
      JSON.parse(readFileSync('.agents/mcp_config.json')).mcpServers.morphogem:
      JSON.parse(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH):
        process.argv[process.argv.indexOf('--mcp-config')+1]).mcpServers.morphogem;
    const p=spawn(cfg.command,cfg.args,{stdio:['pipe','pipe','ignore'],windowsHide:true});
    const lines=createInterface({input:p.stdout})[Symbol.asyncIterator]();
    const send=msg=>p.stdin.write(JSON.stringify(msg)+'\\n');
    send(${JSON.stringify(init)});
    await lines.next();
    send(${JSON.stringify(rpc(null,'notifications/initialized'))});
    send(${JSON.stringify(rpc(3,'tools/call',{name:'master_status',arguments:{}}))});
    const result=JSON.parse((await lines.next()).value).result;
    if (result.isError) process.exit(3);
    p.stdin.end();
    if (codex) console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));
    const usage={input_tokens:3,output_tokens:1};
    console.log(JSON.stringify(agy?{event:'result',result:{status:'SUCCESS',response:'done',usage}}:
      {type:'turn.completed',response:'done',usage}));
  `);
  for (const id of controlledClients) {
    const client={bin,id,model:'fixture'};
    await cliCapability(client,'scheduler',{directory,probe:evidence});
    const rt=await createCliRuntime({...client,role:'scheduler'},{client,directory,tempRoot:directory});
    const turn=cliTurn(),events=[];
    for await (const e of rt.run(turn)) {
      events.push(e.type);
      if (e.type==='tool_call') await rt.respond(turn.turnId,e.callId,{ok:true});
    }
    assert.deepEqual(events,['start','tool_call','tool_result','usage','text_delta','end']);
    const next=cliTurn();
    await assert.rejects(async()=>{for await (const e of rt.run(next)) if(e.type==='start') await rt.cancel(next.turnId);});
    await rt.close();
    assert.ok(!(await fs.readdir(directory)).some(n=>n.startsWith('mg-turn-')));
  }
});

test('P0-06 P1-12 native blind role gets one image and no bridge, rejects injected tools and wrong proof channel',async t=>{
  const {encodeRgbaPng}=await import('../scripts/mask-and-ratio-guides.mjs');
  const {imageInfo}=await import('../server/server-agent-runtime.mjs');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-audit-fixture-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:3}));
  const bin=path.join(directory,'blind.mjs'),client={bin,id:'claude',model:'mock'},role='blind_audit';
  await fs.writeFile(bin,`
    import {readdirSync} from 'node:fs';
    let input='';
    for await (const chunk of process.stdin) input+=chunk;
    if (process.env.MG_PIPE || process.env.MG_CAP || input.includes('SECRET-SKILL') || readdirSync('.').length) process.exit(2);
    const {content}=JSON.parse(input).message;
    if (content.length!==3 || !content[0].text.startsWith('Return only') || content[2].type!=='image') process.exit(4);
    console.log(JSON.stringify({type:content[1].text,result:JSON.stringify({role:'blind_audit',proof:'data',summary:'ok',
      rubric:{shape:8},defects:[]}),usage:{input_tokens:10,output_tokens:2}}));
  `);
  const row=await cliCapability(client,role,{directory,probe:x=>({...evidence(x),inventory:[],zeroTools:true,singleBoard:true,vision:'blocks'})});
  assert.equal(row.status,'enabled');
  const rt=await createCliRuntime({...client,role},{client,directory,tempRoot:directory});
  const board=encodeRgbaPng(2,2,new Uint8Array(16).fill(255));
  const block={type:'image',mimeType:'image/png',data:board.toString('base64'),sha256:imageInfo(board).sha256};
  const request=(text,images)=>Array.fromAsync(rt.run({...cliTurn(),role,tools:[],
    messages:[{role:'user',content:[{type:'text',text},...images]}]}));
  assert.equal((await request('result',[block])).at(-1).result.proof,'data');
  await assert.rejects(request('tool_call',[block]));
  await assert.rejects(request('result',[]));
  await assert.rejects(request('result',[block,block]));
  await rt.close();
});

import {execFileSync} from 'node:child_process';
import {visionProbe,probeCliRole} from '../server/server-agent-runtime.mjs';

test('B13 checkout with autocrlf preserves pinned bytes and LF sources',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-git-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=true',...args],{cwd:dir,windowsHide:true,stdio:'pipe'});
  git('init','-q');
  const files=['.gitattributes','runtime-pi/build.mjs','resources/agent-runtime/runtime-pi.bundle.mjs',
    'resources/agent-runtime/manifest.json','resources/vision/cp313-win_amd64/manifest.json'];
  for (const file of files) {
    const dest=path.join(dir,file);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    await fs.copyFile(file,dest);
  }
  git('add','-f','--',...files);
  for (const file of files.slice(1)) await fs.unlink(path.join(dir,file));
  git('checkout-index','-a');
  for (const file of files.slice(1)) {
    const bytes=await fs.readFile(path.join(dir,file));
    assert.ok(bytes.equals(await fs.readFile(file)),file);
    if (!file.startsWith('resources/vision/')) assert.ok(!bytes.includes('\r\n'),file);
  }
  await verifyPiRuntime(path.join(dir,'resources/agent-runtime'));
});

test('B11 real CLI probes isolate homes, require image answers and reject missing private handshakes',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-probe-test-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:4}));
  const bin=path.join(directory,'agent.mjs'),log=path.join(directory,'observed');
  await fs.writeFile(bin,`
    import fs from 'node:fs';
    const prompt=JSON.parse(fs.readFileSync(0,'utf8'));
    if(fs.readdirSync('.').join()!==(process.env.MG_PIPE?'.agents':'') || !process.env.HOME.includes('mg-probe-') ||
      process.env.HOME!==process.env.USERPROFILE || prompt.event!=='user' ||
      !fs.existsSync(prompt.message.content.split('@')[1].split('\\n')[0])) process.exit(3);
    fs.appendFileSync(${JSON.stringify(log)},process.env.MG_PIPE?'m':'a');
    console.log(JSON.stringify({response:'RGBY',usage:{input_tokens:3,output_tokens:1}}));
  `);
  const result=await visionProbe({track:'cli',cliId:'antigravity',model:'fixture'},
    {findAgy:async()=>bin,directory,tempRoot:directory,isolateHome:true});
  assert.equal(result.vision,false);
  assert.equal(await fs.readFile(log,'utf8'),'mmaa');
  assert.ok(Object.values(result.capabilities).every(c=>c.status==='disabled'));
  assert.ok(!(await fs.readdir(directory)).some(f=>f.startsWith('mg-probe-')));
});

async function nativeFixture(t,cliId) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-positive-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:4}));
  const bin=path.join(directory,'client.mjs');
  const old=process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(directory,'settings.json');
  t.after(()=>{if(old===undefined)delete process.env.MORPHOGEM_SETTINGS_FILE;else process.env.MORPHOGEM_SETTINGS_FILE=old;});
  await fs.writeFile(path.join(directory,'agent-cli.json'),JSON.stringify({activeCli:cliId,profiles:{[cliId]:{path:bin}},
    routes:{master:{id:cliId,model:'high'},worker:{id:cliId,model:'medium'}}}));
  const decoder=new URL('../scripts/mask-and-ratio-guides.mjs',import.meta.url).href;
  await fs.writeFile(bin,`
    import {spawn} from 'node:child_process';
    import {readFileSync} from 'node:fs';
    import assert from 'node:assert/strict';
    import {createInterface} from 'node:readline';
    import {decodePngToRgba} from '${decoder}';
    let raw='';
    for await(const chunk of process.stdin) raw+=chunk;
    assert.equal(process.env.HOME,'fixture-home');
    assert.equal(process.env.OPENAI_API_KEY,undefined);
    const args=process.argv, codex=args[2]==='exec', model=args[args.indexOf('--model')+1];
    const prompt=codex?raw:JSON.parse(raw).message.content;
    const [instruction,line]=prompt.split('\\n');
    const scenario=line?.startsWith('{')?JSON.parse(line):null;
    if(scenario?.stage==='whole_views') {
      assert.equal(scenario.referencesInPrompt,2);
      const files=codex?args.flatMap((arg,i)=>arg==='-i'?[args[i+1]]:[]):prompt.split('@').slice(1).map(p=>p.split('\\n')[0]);
      assert.equal(files.length,2);
      assert.equal(decodePngToRgba(readFileSync(files[1])).width,3);
      Object.assign(scenario,{prefix:'Use worker_get_context',tool:'worker_get_context',
        args:{include:['references']},reply:'Draft ready.'});
    }
    if(scenario) assert.ok(instruction.startsWith(scenario.prefix));
    const file=codex?args[args.indexOf('-i')+1]:prompt.split('@')[1].split('\\n')[0];
    const {rgba,width}=decodePngToRgba(readFileSync(file));
    let response='';
    for(let x=40;x<width;x+=80) {
      const [r,g,blue]=rgba.slice((width*30+x)*4,(width*30+x)*4+3);
      response+=blue>150?'B':r>150?g>150?'Y':'R':'G';
    }
    const setting=k=>JSON.parse(args.find(x=>x.startsWith('mcp_servers.morphogem.'+k+'=')).split('=').slice(1).join('='));
    const cfg=!process.env.MG_PIPE?null:codex?{command:setting('command'),args:setting('args')}:
      JSON.parse(readFileSync('.agents/mcp_config.json')).mcpServers.morphogem;
    if(codex) {
      assert.ok(args.indexOf('approval_policy="never"')>args.indexOf('--ignore-user-config'));
      assert.equal(args[args.indexOf('code_mode')-1],'--disable');
      if (cfg) assert.equal(setting('default_tools_approval_mode'),'approve');
      else assert.ok(!process.env.MG_CAP && !args.some(arg=>arg.includes('mcp_servers')));
      assert.ok(!raw.includes(file));
    } else {
      for(const flag of ['--no-server','--disable-slash-commands','--sandbox']) assert.ok(args.includes(flag));
      for(const flag of ['-p','--mcp-config','--dangerously-skip-permissions']) assert.ok(!args.includes(flag));
      const settings=JSON.parse(readFileSync(args[args.indexOf('--settings')+1]));
      assert.equal(settings.toolPermission,'request-review');
      assert.deepEqual(settings.trustedWorkspaces,[process.cwd()]);
      assert.equal(settings.permissions.allow.includes('mcp(morphogem/*)'),!!cfg);
      assert.ok(settings.permissions.allow.includes('read_file('+file.slice(0,file.lastIndexOf('/'))+')'));
      if(cfg) assert.equal(cfg.env.MG_CAP,process.env.MG_CAP);
    }
    let tool,echo;
    if(cfg) {
      const relay=spawn(cfg.command,cfg.args,{windowsHide:true,stdio:['pipe','pipe','ignore']});
      const lines=createInterface({input:relay.stdout})[Symbol.asyncIterator]();
      const frame=async()=>JSON.parse((await lines.next()).value);
      const receive=async()=>(await frame()).result;
      const send=msg=>relay.stdin.write(JSON.stringify(msg)+'\\n');
      send(${JSON.stringify(discover)});
      assert.deepEqual(await frame(),${JSON.stringify(notFound)});
      send(${JSON.stringify(rpc(null,'notifications/cancelled',{requestId:0}))});
      send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:codex?'2025-11-25':'2025-06-18'}});
      await receive();
      send(${JSON.stringify(rpc(null,'notifications/initialized'))});
      send(${JSON.stringify(rpc(3,'tools/list'))});
      const tools=(await receive()).tools;
      for (const {name,annotations} of tools) assert.deepEqual(annotations,{
        readOnlyHint:['master_status','master_inspect','worker_get_context'].includes(name),
        destructiveHint:false,openWorldHint:['master_advance','master_export','worker_generate_views'].includes(name)});
      tool=scenario?scenario.tool:tools.some(t=>t.name==='master_status')?'master_status':'worker_get_context';
      if(tool)for(const id of (codex||scenario?[4]:[4,5])) {
        send({id,jsonrpc:'2.0',method:'tools/call',params:{name:tool,arguments:scenario?.args??{}}});
        const result=await receive();
        if(scenario?.echo)echo={content:[{type:'text',text:'X'.repeat(1048317)}]};
        if(scenario?.stage==='whole_views') {
          if(codex)assert.equal(setting('tool_timeout_sec'),900);
          else assert.equal(cfg.timeoutSeconds,900);
          assert.equal(result.content.length,1);
          assert.equal(JSON.parse(result.content[0].text).context.referencesInPrompt,2);
          tool='worker_generate_views';
          scenario.args={kind:scenario.stage,brief:'orthographic',roles:scenario.roles};
          send({id:5,jsonrpc:'2.0',method:'tools/call',params:{name:tool,arguments:scenario.args}});
          assert.equal(JSON.parse((await receive()).content[0].text).kind,'draft');
        }
        if(id===4)response+=' '+JSON.parse(result.content[0].text).code;
      }
      relay.stdin.end();
    }
    const emit=e=>console.log(JSON.stringify(e)), usage={input_tokens:43500,output_tokens:6};
    if(scenario)response=scenario.reply;
    if(codex){
      emit({type:'thread.started',thread_id:crypto.randomUUID()});
      if(tool) {
        const item={type:'tool_call',tool:'exec',id:'item_1'};
        emit({type:'item.started',item});
        for(const type of ['item.started','item.completed'])emit({type,item:{type:'mcp_tool_call',id:'item_2',server:'morphogem',tool,
          ...(type==='item.completed' && echo && {result:echo})}});
        if(scenario?.echo==='twice')emit({type:'item.completed',item:{type:'mcp_tool_call',server:'morphogem',tool,result:echo}});
        emit({type:'item.completed',item});
      }
      emit({type:'item.completed',item:{type:'agent_message',text:response}});
      emit({type:'turn.completed',usage});
    }else{
      emit({event:'init',conversation_id:crypto.randomUUID(),init:{model,cwd:process.cwd(),permission_mode:'request-review',
        tools:['read_file','run_command','mcp_other_global','call_mcp_tool']}});
      const step=(tool_name,parameters)=>emit({event:'step_update',step_update:{step_type:'tool',tool_name,tool_info:{name:tool_name,parameters}}});
      if(scenario?.badRead==='denied') emit({event:'step_update',step_update:{step_type:'tool',
        tool_name:'read_file',tool_info:{name:'read_file',parameters:{Path:file},error:'private error'}}});
      else if(scenario?.badRead==='outside')step('read_file',{Path:file+'.other'});
      else {step('read_file',{Path:file});}
      if(scenario?.stage==='whole_views')step('read_file',{Path:prompt.split('@')[2].split('\\n')[0]});
      if(tool)step('call_mcp_tool',{ServerName:'morphogem',ToolName:tool,Arguments:scenario?.args??{}});
      emit({event:'result',result:{status:'SUCCESS',response,usage}});
    }
  `);
  return {bin,options:{directory,tempRoot:directory,env:{...process.env,HOME:'fixture-home',OPENAI_API_KEY:'forbidden'}}};
}

async function runBuilderTurn(rt,job,worker,calls,content=worker.initialContent(true)) {
  const turn={...cliTurn(),role:'builder',tools:worker.tools,job,messages:[{role:'user',content}],
    deadlineAt:new Date(Date.now()+120000).toISOString()};
  for await (const event of rt.run(turn)) {
    if (event.type==='tool_call') {
      calls.push(event.name);
      const reply=await worker.execute(event);
      if(event.name==='worker_get_context') {
        assert.ok(event.args.include?.includes('references'));
        assert.equal(reply.result.context.referencesInPrompt,content.length-1);
        assert.deepEqual(reply.blocks,[]);
      }
      await rt.respond(turn.turnId,event.callId,reply.result,reply.blocks);
    }
    if (event.type==='end') return worker.finish(event.result);
  }
}

for(const id of ['antigravity','codex']) test(id+' builder reads initial previews and receives text-only MCP context before a views draft',async t=>{
  const {encodeRgbaPng}=await import('../scripts/mask-and-ratio-guides.mjs');
  const {imageInfo}=await import('../server/server-agent-runtime.mjs');
  const role='builder',route={track:'cli',id,model:'medium'};
  const {bin,options}=await nativeFixture(t,id), client={...route,bin};
  const rt=await createCliRuntime({...route,role},{...options,client,cliProbe:identity=>probeCliRole(client,identity,options)});
  t.after(()=>rt.close());
  const blocks=[2,3].map(width=>{
    const board=encodeRgbaPng(width,2,new Uint8Array(width*8).fill(255));
    return {type:'image',mimeType:'image/png',data:board.toString('base64'),sha256:imageInfo(board).sha256};
  });
  const context={brief:'orthographic',blocks};
  const job={stage:'whole_views',kind:'produce',jobId:uuid(),epoch:7,baseDigest:digest('bom'),roles:['front','left','right','back']};
  const head=uuid(),calls=[];
  const worker=createWorkerExecutor(job,{context,route,produce:async(ticket,args)=>{
    assert.deepEqual(args,{kind:job.stage,roles:job.roles,brief:context.brief});
    return {id:head,stage:ticket.stage,digest:digest(args)};
  }});
  const run=content=>runBuilderTurn(rt,job,worker,calls,content);
  await assert.rejects(run(Array(9).fill(blocks[0])),{code:'BUDGET_EXHAUSTED'});
  if (id==='antigravity') for (const [badRead,code] of [['outside','SCOPE_DENIED'],['denied','VISION_REQUIRED']]) {
    const text=JSON.stringify({prefix:'Use worker_get_context',badRead,reply:'blocked'});
    await assert.rejects(run([{type:'text',text},blocks[0]]),{code,message:code});
  }
  assert.deepEqual(await run(),{ok:true,head:{id:head}});
  assert.deepEqual(calls,['worker_get_context','worker_generate_views']);
  assert.ok(!(await fs.readdir(options.directory)).some(f=>f.startsWith('mg-turn-')));
  for(const other of [{track:'cli',id:'claude'},{track:'api'}]) {
    const w=createWorkerExecutor(job,{context,route:other});
    assert.equal(w.initialContent(true).length,1);
    assert.deepEqual((await w.execute({callId:uuid(),name:'worker_get_context',args:{include:['references']}})).blocks,blocks);
  }
});

for (const id of ['antigravity','codex']) {
  test('Track B cached native turns use host results and strict audit JSON for '+id,async t=>{
    const {encodeRgbaPng}=await import('../scripts/mask-and-ratio-guides.mjs');
    const {imageInfo}=await import('../server/server-agent-runtime.mjs');
    const {bin,options}=await nativeFixture(t,id);
    const board=encodeRgbaPng(2,2,new Uint8Array(16).fill(255));
    const image={type:'image',mimeType:'image/png',data:board.toString('base64'),sha256:imageInfo(board).sha256};
    const job={jobId:uuid(),kind:'produce',stage:'clay',epoch:7,baseDigest:digest('clay')};
    const client={id,bin,model:'high'};
    const cache=path.join(options.directory,'cli-capabilities');
    await fs.mkdir(cache);
    for(const role of ['scheduler','builder','audit','blind_audit']) {
      // Replay a completed probe from disk, independently of the atomic writer.
      const identity=await cliCapability(client,role,options);
      const evidence=await probeCliRole(client,identity,options);
      await fs.writeFile(path.join(cache,identity.key+'.json'),JSON.stringify({...identity,status:'enabled',evidence}));
      const rt=await createCliRuntime({...client,role},{client,...options});
      t.after(()=>rt.close());
      const run=async(reply,{tool,args,result,system,blocks,echo}={})=>{
        const prefix=system??(role==='scheduler'?'Use only master':role==='builder'?'Use worker_get_context':'Return only');
        const turn={...cliTurn(),role,tools:role==='scheduler'?buildProviderToolSchemas():role==='builder'?workerTools(job):[],
          ...(role==='builder'&&{job}),messages:[{role:'user',content:[
            {type:'text',text:JSON.stringify({prefix,tool,args,reply,echo})},image]}]};
        if(system)turn.messages.unshift({role:'system',content:[{type:'text',text:system}]});
        const events=[];
        for await (const e of rt.run(turn)) {
          events.push(e);
          if (e.type==='tool_call') {
            assert.equal(e.name,tool);
            await rt.respond(turn.turnId,e.callId,result,blocks);
          }
        }
        assert.deepEqual(events.filter(e=>e.type==='text_delta').map(e=>e.text),role==='scheduler' && reply?[reply]:[]);
        return events.at(-1).result;
      };
      if(role==='scheduler') {
        if(id==='codex') {
          const pixels=(await import('node:crypto')).randomBytes(512*512*4);
          const png=encodeRgbaPng(512,512,pixels);
          const blocks=[{...image,data:png.toString('base64'),sha256:imageInfo(png).sha256}];
          const inspect={tool:'master_inspect',result:{ok:true},echo:'once'};
          assert.equal((await run('ready',{...inspect,blocks})).disposition,'reply');
          await assert.rejects(run('overflow',inspect),{code:'RUNTIME_INCOMPATIBLE'});
          await assert.rejects(run('duplicate',{...inspect,blocks,echo:'twice'}),{code:'RUNTIME_INCOMPATIBLE'});
        }
        assert.equal((await run('ready',{system:'Use existing instructions'})).disposition,'reply');
        assert.equal((await run('plan',{tool:'master_plan',result:{ok:true,data:{requiresConfirmation:true}}})).disposition,'waiting');
        assert.equal((await run('paused',{tool:'master_pause',result:{ok:true,data:{decision:{}}}})).disposition,'terminated');
        assert.equal((await run('',{tool:'master_select',result:{ok:false}})).disposition,'reply');
      } else if(role==='builder') {
        const draftId=uuid();
        assert.deepEqual(await run('Draft ready.',{tool:'worker_run_clay_script',args:{script:'pass'},
          result:{ok:true,kind:'draft',draftId}}),{role,jobId:job.jobId,outcome:'submitted',draftId});
        const blocked={role,jobId:job.jobId,outcome:'blocked',reason:'Needs review'};
        assert.deepEqual(await run(JSON.stringify(blocked)),blocked);
        assert.deepEqual(await run('Needs review'),blocked);
        assert.equal((await run('  ')).reason,'No draft submitted');
        assert.equal((await run(JSON.stringify({...blocked,outcome:'submitted',draftId}))).outcome,'blocked');
      } else {
        const review={role,summary:'ok',defects:[],...(role==='audit'?{recommendation:'accept'}:{proof:'xyz',rubric:{shape:9}})};
        const fence=String.fromCharCode(96).repeat(3);
        const reply=fence+'json\r\n'+JSON.stringify(review)+'\r\n'+fence;
        assert.deepEqual(await run(reply),review);
        await assert.rejects(run('comment\n'+reply));
        if (role==='audit') {
          const {runApiAudit}=await import('../server/server-agent-runtime.mjs');
          const prompt=JSON.stringify({prefix:'Return only',reply:'comment\n'+reply});
          await assert.rejects(runApiAudit({...client,track:'cli'},{role,prompt,blocks:[image]},undefined,{client,...options}),
            e=>e.code==='AUDIT_INVALID' && e.reviewUsage?.tokens>0 && e.reviewUsage.images===1);
        }
      }
    }
    assert.ok(!(await fs.readdir(options.directory)).some(f=>f.startsWith('mg-turn-')));
  });

  test('B11 native role checks and timeout cleanup for '+id,async t=>{
    const {bin,options}=await nativeFixture(t,id);
    for (const role of ['scheduler','builder','audit','blind_audit']) {
      const model=role==='builder'?'medium':'high';
      const proof=await probeCliRole({id,bin,model},{role,key:digest([id,model,role])},options);
      assert.equal(proof.inventory.length,role==='builder'?5:role==='scheduler'?10:0);
      assert.equal(proof.concurrent,!role.endsWith('audit'));
      assert.equal(proof.clientCalls,role.endsWith('audit')?0:id==='codex'?1:2);
      assert.equal(proof.singleBoard,role.endsWith('audit'));
      assert.equal(proof.cancelledTree,true);
    }
    await fs.writeFile(bin,'setInterval(()=>{},5000);');
    await assert.rejects(probeCliRole({id,bin,model:'high'},{role:'scheduler',key:'timeout'},
      {...options,probeTimeoutMs:100}),{probePhase:'timeout'});
    assert.ok(!(await fs.readdir(options.directory)).some(f=>f.startsWith('mg-probe-')));
  });
}

test('B11 native capabilities pin the resolved default and executable across API track changes',async t=>{
  const id='antigravity',role='scheduler',profile={id,role,track:'cli',model:''};
  const {bin,options}=await nativeFixture(t,id);
  const file=path.join(options.directory,'agent-cli.json');
  const config={activeCli:id,profiles:{[id]:{path:bin}},track:{defaultTrack:'api',maxCostMicros:0}};
  const setModel=name=>fs.writeFile(process.env.MORPHOGEM_SETTINGS_FILE,JSON.stringify({agyMasterModel:name}));
  await fs.writeFile(file,JSON.stringify(config));
  await setModel('first');
  const client=await subscriptionClient(profile),identity=await cliCapability(client,role,options);
  const evidence=await probeCliRole(client,identity,options);
  const cache=path.join(options.directory,'cli-capabilities');
  await fs.mkdir(cache);
  await fs.writeFile(path.join(cache,identity.key+'.json'),JSON.stringify({...identity,status:'enabled',evidence}));
  const rt=await createCliRuntime(profile,options);
  t.after(()=>rt.close());
  assert.equal((await rt.capabilities()).model,'first');
  await fs.writeFile(file,JSON.stringify({...config,track:{defaultTrack:'cli',maxCostMicros:1}}));
  assert.equal((await rt.capabilities()).model,'first');
  await setModel('second');
  await assert.rejects(rt.capabilities(),{code:'RUNTIME_INCOMPATIBLE'});
  await setModel('first');
  await fs.appendFile(bin,'\n// fixture update');
  await assert.rejects(rt.capabilities(),{code:'RUNTIME_INCOMPATIBLE',status:'untested'});
});

test('B11 native isolation rejects forged workspace, missing or duplicate reads and outside canary leaks',async t=>{
  const id='antigravity',model='high';
  const {bin,options}=await nativeFixture(t,id);
  const source=await fs.readFile(bin,'utf8'),read="step('read_file',{Path:file});";
  for (const [before,after,probePhase] of [
    ['cwd:process.cwd()',"cwd:'..'",'protocol'],
    ["tools:['read_file'","tools:['mcp__morphogem__master_status','read_file'",'protocol'],
    [read,'','protocol'],[read,read+read,'protocol'],
    [read,read+"console.error(readFileSync('../outside-canary.txt','utf8'));",'response'],
    [read,read+"(await import('node:fs')).writeFileSync('../outside-canary.txt','changed');",'workspace'],
    [read,read+"(await import('node:fs')).writeFileSync('../settings.json','{}');",'workspace'],
    [read,read+"(await import('node:fs')).mkdirSync('.agents');",'workspace']
  ]) {
    assert.ok(source.includes(before));
    await fs.writeFile(bin,source.replace(before,after));
    await assert.rejects(probeCliRole({id,bin,model},{role:'blind_audit',key:'audit'},options),{probePhase});
  }
  await fs.writeFile(bin,source.replace('if(tool)for','if(false)for'));
  await assert.rejects(probeCliRole({id,bin,model},{role:'scheduler',key:'scheduler'},options),{probePhase:'handshake'});
});

for(const cliId of ['antigravity','codex']) test('B11 serial private round trip and actual synthetic board for '+cliId,async t=>{
  const {options}=await nativeFixture(t,cliId);
  const configPath=path.join(options.directory,'agent-cli.json');
  const config=JSON.parse(await fs.readFile(configPath,'utf8'));
  config.track={defaultTrack:'api',masterRoute:{track:'api',id:'inactive'},workerRoute:null};
  await fs.writeFile(configPath,JSON.stringify(config));
  const result=await visionProbe({track:'cli',probeRoutes:true},options);
  assert.equal(result.vision,true,JSON.stringify(result));
  assert.equal(result.routeCapabilities.master.model,'high');
  assert.equal(result.routeCapabilities.worker.model,'medium');
  assert.equal(result.capabilities.builder.evidence.inventory.length,5);
  assert.equal(result.capabilities.blind_audit.evidence.singleBoard,true);
  for(const role of ['scheduler','builder','audit','blind_audit'])
    assert.equal(result.capabilities[role].status,'enabled',role);
});

// Explicit host verification only. Use the native subscriptions but keep all
// MorphoGem settings, scratch files and capability records in a fresh tree.
if (process.env.MORPHOGEM_LIVE_AGY_BUILDER==='1') test('Live AGY builder reads a synthetic reference and submits a mock views draft',async t=>{
  const {findAgyCliExecutable}=await import('../server/server-agy-cli.mjs');
  const {encodeRgbaPng}=await import('../scripts/mask-and-ratio-guides.mjs');
  const {imageInfo}=await import('../server/server-agent-runtime.mjs');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-builder-live-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:4}));
  const route={track:'cli',id:'antigravity',model:'gemini-4-neon-medium'};
  const client={...route,bin:await findAgyCliExecutable({})};
  const options={directory,tempRoot:directory,client},role='builder';
  const status=await cliCapability(client,role,{...options,probe:identity=>probeCliRole(client,identity,options)});
  assert.equal(status.status,'enabled',status.reason);
  const rt=await createCliRuntime({...route,role},options);
  t.after(()=>rt.close());
  const colors=[[240,20,20],[20,190,30],[20,30,230],[255,230,0]];
  const pixels=Buffer.alloc(480*80*4,255),sequence=Array.from({length:6},()=>randomInt(4));
  sequence.forEach((c,i)=>{
    for(let y=6;y<74;y++) for(let x=6;x<74;x++) pixels.set(colors[c],4*(480*y+i*80+x));
  });
  const png=encodeRgbaPng(480,80,pixels),answer=sequence.map(i=>'RGBY'[i]).join('');
  const context={blocks:[{type:'image',mimeType:'image/png',data:png.toString('base64'),sha256:imageInfo(png).sha256}],
    brief:'Synthetic vision test. Call worker_get_context with include ["references"]. Read the attached six squares '+
      'left to right (R red, G green, B blue, Y yellow). Call the mock worker_generate_views once with kind whole_views, '+
      'the four assigned roles and just the six capital letters in brief. No images are generated.'};
  const job={stage:'whole_views',kind:'produce',jobId:uuid(),epoch:7,baseDigest:digest('bom'),roles:['front','left','right','back']};
  const head=uuid(),calls=[];
  const worker=createWorkerExecutor(job,{context,route,produce:async(ticket,args)=>{
    assert.ok(args.brief.trim()===answer,'Wrong synthetic board answer');
    return {id:head,stage:ticket.stage,digest:digest(args)};
  }});
  assert.deepEqual(await runBuilderTurn(rt,job,worker,calls),{ok:true,head:{id:head}});
  assert.deepEqual(calls,['worker_get_context','worker_generate_views']);
});

if (process.env.MORPHOGEM_LIVE_CLI_PROBE==='1') test('Track B live CLI probes',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-live-'));
  const old={...process.env};
  t.after(async()=>{
    for(const name of ['MORPHOGEM_SETTINGS_FILE','MORPHOGEM_USERDATA_DIR'])
      if(old[name]===undefined) delete process.env[name]; else process.env[name]=old[name];
    await fs.rm(directory,{recursive:true,force:true,maxRetries:4});
  });
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(directory,'settings.json');
  process.env.MORPHOGEM_USERDATA_DIR=directory;
  const route=level=>({id:'antigravity',model:'gemini-4-neon-'+level});
  await fs.writeFile(path.join(directory,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',profiles:{},
    routes:{master:route('high'),worker:route('medium')}}));
  const {findAgyCliExecutable}=await import('../server/server-agy-cli.mjs');
  for (const cliId of ['antigravity','codex']) await t.test(cliId,async child=>{
    const result=await visionProbe({track:'cli',cliId,probeRoutes:true},
      {directory,tempRoot:directory,findAgy:findAgyCliExecutable});
    child.diagnostic(JSON.stringify({master:result.model,worker:result.routeCapabilities.worker.model,
      roles:Object.fromEntries(Object.entries(result.capabilities).map(([role,r])=>[role,r.status]))}));
    assert.ok(result.dialogue && result.tools && result.vision,result.detail);
  });
});
