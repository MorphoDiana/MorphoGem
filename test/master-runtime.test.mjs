import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID as uuid} from 'node:crypto';
import {createNodeTestHost,verifyPiRuntime,createWorkerExecutor,validateWorkerCall,createMockAgentRuntime} from '../server-agent-runtime.mjs';
import {findBlender,findVisionLauncher,productionHealth,verifyVisionPack} from '../server-blender.mjs';
import {runPrivateVision} from '../server-sandbox.mjs';
import {digest} from '../scripts/master-schema.mjs';

test('P1-08 pinned resources, version floor and offline pi tool loop',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-pi-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const incompatible={code:'RUNTIME_INCOMPATIBLE'};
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

import {createMasterMcpBridge} from '../scripts/master-mcp-bridge.mjs';
import {subscriptionEnvironment,cliCapability,controlledClients} from '../server-agent-config.mjs';
import {createCliRuntime,workerTools} from '../server-agent-runtime.mjs';
import {workerInvocation} from '../scripts/agent-worker-cli.mjs';
import {buildProviderToolSchemas} from '../scripts/master-schema.mjs';

const cliTurn=()=>({role:'scheduler',taskId:uuid(),turnId:uuid(),epoch:7,
  deadlineAt:new Date(Date.now()+30000).toISOString(),tools:buildProviderToolSchemas(),messages:[]});
const rpc=(id,method,params={})=>({jsonrpc:'2.0',...(id!==null && {id}),method,params});
const init=rpc(1,'initialize',{protocolVersion:'2025-03-26'});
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
  await assert.rejects(receive(rpc(2,'tools/list')));
  await receive(init);
  await assert.rejects(receive(init));
  await receive(rpc(null,'notifications/initialized'));
  assert.equal((await receive(rpc(2,'tools/list'))).result.tools.length,10);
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
  await b.receive(pid,init);
  await b.receive(pid,rpc(null,'notifications/initialized'));
  assert.deepEqual((await b.receive(pid,rpc(2,'tools/list'))).result.tools.map(t=>t.name),['worker_get_context','worker_run_clay_script']);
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
    if (readdirSync('.').length || readdirSync(process.env.TEMP).length || process.env.NODE_OPTIONS) process.exit(4);
    const codex=process.argv[2]==='exec';
    const setting=k=>JSON.parse(process.argv.find(x=>x.startsWith('mcp_servers.morphogem.'+k+'=')).split('=').slice(1).join('='));
    const cfg=codex?{command:setting('command'),args:setting('args')}:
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
    console.log(JSON.stringify({type:'turn.completed',response:'done',usage:{input_tokens:3,output_tokens:1}}));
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
    assert.deepEqual(events,['start','tool_call','tool_result','usage','end']);
    const next=cliTurn();
    await assert.rejects(async()=>{for await (const e of rt.run(next)) if(e.type==='start') await rt.cancel(next.turnId);});
    await rt.close();
    assert.ok(!(await fs.readdir(directory)).some(n=>n.startsWith('mg-turn-')));
  }
});

test('P0-06 P1-12 native blind role gets one image and no bridge, rejects injected tools and wrong proof channel',async t=>{
  const {encodeRgbaPng}=await import('../scripts/mask-and-ratio-guides.mjs');
  const {imageInfo}=await import('../server-agent-runtime.mjs');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-audit-fixture-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:3}));
  const bin=path.join(directory,'blind.mjs'),client={bin,id:'claude',model:'mock'},role='blind_audit';
  await fs.writeFile(bin,`
    import {readdirSync} from 'node:fs';
    let input='';
    for await (const chunk of process.stdin) input+=chunk;
    if (process.env.MG_PIPE || process.env.MG_CAP || input.includes('SECRET-SKILL') || readdirSync('.').length) process.exit(2);
    const {content}=JSON.parse(input).message;
    if (content.length!==2 || content[1].type!=='image') process.exit(4);
    console.log(JSON.stringify({type:content[0].text,result:JSON.stringify({role:'blind_audit',proof:'data',summary:'ok',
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
import {visionProbe} from '../server-agent-runtime.mjs';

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
    if(fs.readdirSync('.').length || !process.env.HOME.includes('mg-probe-') || process.env.HOME!==process.env.USERPROFILE ||
      !prompt.message.content.some(b=>b.type==='image')) process.exit(3);
    fs.appendFileSync(${JSON.stringify(log)},process.env.MG_PIPE?'m':'a');
    console.log(JSON.stringify({response:'RGBY',usage:{input_tokens:3,output_tokens:1}}));
  `);
  const result=await visionProbe({track:'cli',cliId:'antigravity',model:'fixture'},
    {findAgy:async()=>bin,directory,tempRoot:directory});
  assert.equal(result.vision,false);
  assert.equal(await fs.readFile(log,'utf8'),'mmaa');
  assert.ok(Object.values(result.capabilities).every(c=>c.status==='disabled'));
  assert.ok(!(await fs.readdir(directory)).some(f=>f.startsWith('mg-probe-')));
});

test('B11 successful native probe requires a private round trip and the actual synthetic board for each role',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-positive-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:4}));
  const bin=path.join(directory,'client.mjs');
  const decoder=new URL('../scripts/mask-and-ratio-guides.mjs',import.meta.url).href;
  await fs.writeFile(bin,`
    import {spawn} from 'node:child_process';
    import {createInterface} from 'node:readline';
    import {decodePngToRgba} from '${decoder}';
    let raw='';
    for await(const chunk of process.stdin) raw+=chunk;
    const b=JSON.parse(raw).message.content[1];
    const {rgba,width}=decodePngToRgba(Buffer.from(b.source.data,'base64'));
    let response='';
    for(let x=40;x<width;x+=80) {
      const [r,g,blue]=rgba.slice((width*30+x)*4,(width*30+x)*4+3);
      response+=blue>150?'B':r>150?g>150?'Y':'R':'G';
    }
    const cfg=JSON.parse(process.argv[process.argv.indexOf('--mcp-config')+1]).mcpServers.morphogem;
    let tools=[];
    if(cfg) {
      const relay=spawn(cfg.command,cfg.args,{windowsHide:true,stdio:['pipe','pipe','ignore']});
      const lines=createInterface({input:relay.stdout})[Symbol.asyncIterator]();
      const receive=async()=>JSON.parse((await lines.next()).value).result;
      const send=msg=>relay.stdin.write(JSON.stringify(msg)+'\\n');
      send(${JSON.stringify(init)});
      await receive();
      send(${JSON.stringify(rpc(null,'notifications/initialized'))});
      send(${JSON.stringify(rpc(3,'tools/list'))});
      tools=(await receive()).tools.map(t=>t.name);
      for(const id of [4,5]) send({id,jsonrpc:'2.0',method:'tools/call',params:{
        name:tools.includes('master_status')?'master_status':'worker_get_context',arguments:{}}});
      response+=' '+JSON.parse((await receive()).content[0].text).code;
      await receive();
      relay.stdin.end();
    }
    console.log(JSON.stringify({type:'system',subtype:'init',model:'fixture',resumed:false,session_id:crypto.randomUUID(),
      apiKeySource:'none',plugins:[],hooks:[],instructions:[],memory:[],tools,
      mcp_servers:cfg?[{name:'morphogem',status:'connected'}]:[]}));
    console.log(JSON.stringify({response,usage:{input_tokens:35,output_tokens:6}}));
  `);
  const result=await visionProbe({track:'cli',cliId:'antigravity',model:'fixture'},
    {findAgy:async()=>bin,directory,tempRoot:directory});
  assert.equal(result.vision,true,JSON.stringify(result));
  for(const role of ['scheduler','builder','audit','blind_audit'])
    assert.equal(result.capabilities[role].status,'enabled',role);
});
