import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {aiKeys,bindProvider,getProviderSecret,modelEndpoint} from '../server/server-ai-keys.mjs';
import {startMorphoGemServer} from '../server.mjs';
import {decodePngToRgba,encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {visionProbe,createApiRuntime,createNodeTestHost,runApiAudit} from '../server/server-agent-runtime.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {digest,sha256Hex} from '../scripts/master-schema.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {agentWorkspace} from '../server/server-blender-agent.mjs';
const providerId='test',model='test-vision',apiKey='fake-secret-do-not-echo';
const provider={model,apiKey,protocol:'openai',capability:'multimodal',enabled:true,baseUrl:'https://example.invalid/proxy/v4'};
const profile={providerId,model};
const lookup=async()=>provider;
const host=createNodeTestHost();
const reserve=async()=>({settle:()=>{}});
const status={name:'status',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}};
const text=v=>({type:'text',text:v});
const png=Buffer.from(encodeRgbaPng(48,48,Buffer.alloc(48*48*4,255)));
const image={type:'image',mimeType:'image/png',data:png.toString('base64'),sha256:sha256Hex(png)};
const message={model,systemPrompt:'',messages:[{role:'user',content:[text('hello')]}]};
const normal=content=>Response.json({model,choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5}});
function streamed(name,args) {
  const raw=JSON.stringify(args),cut=Math.ceil(raw.length/2);
  const frames=[{id:'call-1',function:{name,arguments:raw.slice(0,cut)}},{function:{arguments:raw.slice(cut)}}]
    .map((t,i)=>({model,choices:[{delta:{tool_calls:[{index:0,...t}]},finish_reason:i?'tool_calls':null}]}));
  const wire=frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')+'data: [DONE]\n\n';
  return new Response(wire,{headers:{'content-type':'text/event-stream'}});
}
function simulated(_,opts) {
  const req=JSON.parse(opts.body),[prompt,b]=req.messages.at(-1).content;
  let value=prompt.text.match(/\d{6}/)?.[0];
  if(b) {
    const {rgba,width}=decodePngToRgba(Buffer.from(b.image_url.url.split(',')[1],'base64'));
    value='';
    for(let i=40;i<width;i+=80) {
      const [r,g,blue]=rgba.slice((width*30+i)*4,(width*30+i)*4+3);
      value+=blue>150?'B':r>150?g>150?'Y':'R':'G';
    }
    assert.ok(!prompt.text.includes(value));
  }
  return req.tools?streamed('status',{value}):normal(value);
}

test('P1-06 channel binding, model, origin and permit checked before fetch',async()=>{
  for(const p of [null,{...provider,enabled:1},{...provider,apiKey:''},{...provider,capability:'model3d'},
    {...provider,capability:'image'},{...provider,protocol:'wrong'},{...provider,baseUrl:'http://example.org'}])
    await assert.rejects(bindProvider(profile,async()=>p));
  assert.equal(modelEndpoint({...provider,baseUrl:'https://test.invalid/abc/v1'}),'https://test.invalid/abc/v1/chat/completions');
  const p=await bindProvider(profile,lookup);
  assert.ok(!JSON.stringify(p).includes(apiKey));
  const fetchImpl=()=>assert.fail('not authorized');
  for(const frame of [{...message,url:'https://elsewhere.invalid'},{...message,model:'other'},message])
    await assert.rejects(p.request(frame,{fetchImpl}));
  const plain=await bindProvider(profile,async()=>({...provider,capability:'dialogue'}));
  await assert.rejects(plain.request({...message,messages:[{role:'user',content:[image]}]},
    {allowImages:true,fetchImpl,reserve}),{code:'VISION_REQUIRED'});
});

test('P1-06 split function arguments and images, errors settle once and stay redacted',async()=>{
  const p=await bindProvider(profile,lookup);
  let calls=0,settled=0;
  const run=reply=>p.request({...message,messages:[{role:'user',content:[text('test'),image]}]},{
    tools:[status],allowImages:true,reserve:async()=>({settle:()=>{settled++;}}),
    fetchImpl:async(url,o)=>{
      calls++;
      assert.equal(url,provider.baseUrl+'/chat/completions');
      assert.equal(o.headers.Authorization,'Bearer '+apiKey);
      assert.equal(o.redirect,'error');
      assert.equal(JSON.parse(o.body).messages[0].content[1].image_url.url,'data:image/png;base64,'+image.data);
      assert.ok(!o.body.includes(apiKey));
      return reply;
    }});
  assert.equal((await run(streamed('status',{value:'good'}))).content[0].arguments.value,'good');
  for(const bad of [normal(apiKey),new Response(apiKey,{status:401}),new Response(apiKey,{status:429}),Response.redirect('https://other.invalid'),
    new Response('<html>bad</html>'),Response.json({model:'wrong'}),new Response('data: {}\n\n',{headers:{'content-type':'text/event-stream'}})])
    await assert.rejects(run(bad),e=>['RATE_LIMITED','PROVIDER_UNAVAILABLE'].includes(e.code) && !e.message.includes(apiKey));
  assert.equal(calls,8);
  assert.equal(settled,calls);
});

test('P1-06 independent protocol mappings including local Ollama compatibility',async()=>{
  for(const protocol of ['openai','ollama','anthropic','gemini']) {
    const p=await bindProvider(profile,async()=>({...provider,protocol,baseUrl:protocol==='ollama'?'http://127.0.0.1:11434/v1':'https://example.invalid'}));
    const r=await p.request({...message,messages:[{role:'user',content:[text('hello'),image]}]},{
      reserve,tools:[status],allowImages:true,fetchImpl:async(url,o)=>{
        const body=JSON.parse(o.body);
        assert.ok(body.tools && o.body.includes(image.data));
        if(protocol==='anthropic') {
          assert.equal(o.headers['x-api-key'],apiKey);
          return Response.json({model,content:[text('hello')],stop_reason:'end_turn'});
        }
        if(protocol==='gemini') {
          assert.equal(o.headers['x-goog-api-key'],apiKey);
          assert.ok(url.endsWith('/v1beta/models/'+model+':generateContent'));
          return Response.json({modelVersion:model,candidates:[{finishReason:'STOP',content:{parts:[{text:'hello'}]}}]});
        }
        return normal('hello');
      }});
    assert.equal(r.content[0].text,'hello');
  }
});

test('P0-06 P0-16 image ignorance invalidates a live capability and audit receives only its board',async()=>{
  const opts={host,lookup,fetchImpl:simulated,reserve};
  const pass=await visionProbe(profile,opts);
  assert.ok(pass.vision && pass.probeId && pass.tools && pass.dialogue,JSON.stringify(pass));
  const result={role:'blind_audit',defects:[],summary:'ok',proof:'123456',rubric:{shape:7}};
  const request={role:result.role,blocks:[image],prompt:'board',env:{secret:'forbidden'},memory:'forbidden',tools:[]};
  const review=await runApiAudit(profile,request,undefined,{...opts,fetchImpl:async(_,o)=>{
    assert.ok(!o.body.includes('forbidden')&&!o.body.includes('tools'));
    return normal(JSON.stringify(result));
  }});
  assert.deepEqual(JSON.parse(review.response),result);
  const fail=await visionProbe(profile,{...opts,fetchImpl:(url,o)=>o.body.includes('image_url')?normal('I can see'):simulated(url,o)});
  assert.equal(fail.vision,false);
  assert.equal(fail.probeId,null);
  await assert.rejects(runApiAudit(profile,request,undefined,opts),{code:'VISION_REQUIRED'});
});

test('P1-11 pi saves the first image-based BOM with no CLI or production runtime',async t=>{
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-bom-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const taskId=randomUUID(),projectId='test';
  const budget={maxDecisionTurns:4,maxModelRequests:8,maxToolCalls:8,maxJobs:4,maxParallel:1,maxAttemptsPerStage:3,
    maxTokens:100000,maxImages:8,maxTripoCalls:0,maxCostMicros:5000000,maxActiveMs:60000};
  const c=createMasterController({projectDir,taskId,projectId,budget,policy:{feeAuthorized:true},inputs:[{inputId:'ref',role:'source_image',bytes:png}],
    preflight:()=>assert.fail('no production')});
  assert.ok((await visionProbe(profile,{host,lookup,fetchImpl:simulated})).vision);
  let n=0;
  const runtime=await createApiRuntime(profile,{host,lookup,fetchImpl:async(_,o)=>{
    const req=JSON.parse(o.body);
    assert.ok(o.body.includes('image_url'));
    if(n++===0) return streamed('master_plan',{expectedRevision:0,idempotencyKey:randomUUID(),
      goal:'plan',intent:'analysis_only',target:'bom',wholeViews:'skip',budget,bomConfirmation:'required',
      proposedBom:{parts:[{id:'body',name:'body',surfaceType:'hard_surface'}]}});
    assert.ok(JSON.parse(req.messages.at(-1).content).ok);
    return normal('ready');
  }});
  t.after(()=>runtime.close());
  const end=await c.runDecisionTurn(runtime,{projectId,taskId,epoch:0,role:'scheduler'});
  assert.equal(end.reason,'stop',JSON.stringify(end));
  const s=await c.ledger.state();
  assert.equal(s.bom.parts[0].id,'body');
  assert.equal(s.meter.used.modelRequests,2);
  assert.equal(s.meter.used.tokens,15);
  assert.ok(s.meter.used.costMicros>0);
  assert.equal(s.meter.used.jobs,0);
  assert.ok(!JSON.stringify(s).includes(image.data));
  assert.ok(!JSON.stringify(s).includes(apiKey));
});

test('P1-06 four new config actions and redacted group import preserve existing secret',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-config-')),env={...process.env};
  Object.assign(process.env,{MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),BLENDER:'',MORPHOGEM_TOOLS_DIR:dir});
  process.env.CODEX_HOME=dir;
  const cli=path.join(dir,'offline.mjs');
  await fs.writeFile(cli,'process.exit(1)');
  await fs.writeFile(path.join(dir,'config.toml'),'model = "offline-fixture"\n');
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({activeCli:'codex',profiles:{codex:{path:cli}}}));
  t.after(async()=>{for(const k of Object.keys(process.env)) if(!(k in env)) delete process.env[k];
    Object.assign(process.env,env);await fs.rm(dir,{recursive:true,force:true});});
  const {server,url}=await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')}});
  t.after(()=>server.close());
  const post=async(action,body={})=>(await fetch(url+'/api/ai-config',{method:'POST',headers:{origin:url,'content-type':'application/json'},
    body:JSON.stringify({action,...body})})).json();
  // Import must leave even an opaque credential from another login untouched.
  await aiKeys('save',{...provider,id:providerId,name:'Studio',apiKey:''});
  const vault=path.join(dir,'ai-keys.json');
  const before=JSON.parse(await fs.readFile(vault));
  before.entries[0].sealed='opaque-fixture';
  await fs.writeFile(vault,JSON.stringify(before));
  const routes={masterRoute:{track:'api',id:providerId},workerRoute:{track:'cli',id:'codex'},defaultTrack:'api',
    confirmBeforeProduction:false,maxCostMicros:100,projectGroupId:'group'};
  assert.deepEqual(await post('track-config',{op:'save',...routes}),{ok:true,...routes});
  assert.deepEqual(await post('track-config',{op:'get'}),{ok:true,...routes});
  assert.equal((await post('production-health')).code,'BLENDER_REQUIRED');
  const probe=await post('vision-probe',{track:'cli',cliId:'codex'});
  assert.equal(probe.model,'offline-fixture');
  assert.equal(probe.vision,false);
  assert.equal((await post('track-config',{op:'save',masterRoute:{track:'other',id:'sk-fake-secret'}})).error,'Invalid route');
  const list=await post('cli-list');
  for (const cli of list.clis) for (const role of ['scheduler','builder','audit','blind_audit']) {
    assert.equal(cli.roleStatus[role],list.capabilities[cli.id][role].status);
    assert.notEqual(cli.roleStatus[role],'enabled');
  }
  const {template}=await post('group-template',{op:'export'});
  assert.ok(!/apiKey|sealed|fake-secret/i.test(JSON.stringify(template)));
  const imported=await post('group-template',{op:'import',template});
  assert.ok(imported.ok);
  assert.notEqual(imported.masterRoute.id,providerId);
  assert.equal(await getProviderSecret(imported.masterRoute.id),null);
  assert.deepEqual(JSON.parse(await fs.readFile(vault)).entries[0],before.entries[0]);
});

test('B06 paid requests reserve positive bounds before fetch and settle unquoted usage',async t=>{
  const p=await bindProvider(profile,lookup);
  let sent=0;
  const fetchImpl=async()=>{sent++;return normal('ok');};
  const zero=async()=>({maxCostMicros:0,settle:({notSent})=>assert.ok(notSent)});
  await assert.rejects(p.request(message,{fetchImpl,reserve:zero}),{code:'BUDGET_EXHAUSTED'});
  const projectDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-cost-')),taskId=randomUUID(),projectId='test';
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true}));
  const budget={maxDecisionTurns:2,maxModelRequests:2,maxToolCalls:2,maxJobs:2,maxParallel:1,maxAttemptsPerStage:1,
    maxTokens:100000,maxImages:8,maxTripoCalls:0,maxCostMicros:0,maxActiveMs:60000};
  const c=createMasterController({projectDir,taskId,projectId,budget,policy:{feeAuthorized:true}});
  const runtime=await createApiRuntime(profile,{host,lookup,fetchImpl});
  t.after(()=>runtime.close());
  const event=await c.runDecisionTurn(runtime,{projectId,taskId,epoch:0,role:'scheduler'});
  assert.equal(event.code,'BUDGET_EXHAUSTED');
  assert.equal(sent,0);
  let cost;
  const r=await p.request(message,{fetchImpl,reserve:async bound=>{
    assert.ok(bound.tokens>8192 && bound.costMicros>0);
    return {maxCostMicros:bound.costMicros,settle:({usage})=>{cost=usage.costMicros;}};
  }});
  assert.equal(cost,r.usage.costMicros);
  assert.ok(cost>0);
  const local=await bindProvider(profile,async()=>({...provider,protocol:'ollama',baseUrl:'http://127.0.0.1:11434'}));
  assert.equal((await local.request(message,{fetchImpl,reserve})).usage.costMicros,0);
});

test('B06 HTTP master applies live fee limits across cached and reopened tasks and resumes a trusted fee approval',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mg-live-fee-'));
  const env={...process.env},sent=[];
  Object.assign(process.env,{MORPHOGEM_SETTINGS_FILE:path.join(directory,'settings.json'),MORPHOGEM_USERDATA_DIR:directory});
  const sessionOptions={directory,stateFile:path.join(directory,'session.json')};
  let app,nextResponse;
  const close=async()=>{
    if (!app) return;
    await app.agyMgr.close();
    app.sessionMgr.close();
    app.server.closeAllConnections();
    await new Promise(resolve=>app.server.close(resolve));
    app=null;
  };
  t.after(async()=>{
    await close();
    for(const k of ['MORPHOGEM_SETTINGS_FILE','MORPHOGEM_USERDATA_DIR'])
      if (env[k]===undefined) delete process.env[k]; else process.env[k]=env[k];
    await fs.rm(directory,{recursive:true,force:true});
  });
  const start=async()=>{
    await close();
    const fetchImpl=async(_,opts)=>{
      sent.push(JSON.parse(opts.body));
      const respond=nextResponse;
      nextResponse=null;
      return respond?respond():normal('fee test reply');
    };
    app=await startMorphoGemServer({port:0,sessionOptions,masterOptions:{runtimeOptions:{host,lookup,fetchImpl}}});
  };
  const project=async name=>app.sessionMgr.saveArchiveBytes((await packProject(createNewProject({name}))).bytes);
  const request=async(route,body,expected=200)=>{
    const response=await fetch(app.url+'/api/'+route,{headers:{origin:app.url,'content-type':'application/json'},
      ...(body && {method:'POST',body:JSON.stringify(body)})});
    const reply=await response.json();
    assert.equal(response.status,expected,route+' '+JSON.stringify(reply).slice(0,240));
    return reply;
  };
  const masterRoute={track:'api',id:providerId,model};
  const cap=maxCostMicros=>request('ai-config',{action:'track-config',op:'save',defaultTrack:'api',masterRoute,
    workerRoute:null,confirmBeforeProduction:true,maxCostMicros,projectGroupId:null});
  const status=()=>request('master/status');
  const run=(userMessage,extra,expected)=>request('agy/master/run',{blenderAgent:true,goalMode:false,userMessage,...extra},expected);
  const chat=async message=>{
    const before=sent.length,reply=await run(message);
    assert.equal(reply.goalStatus,'single_turn');
    assert.equal(reply.session.lastResponse,'fee test reply');
    assert.equal(sent.length,before+1);
  };
  const blocked=async()=>{
    const before=sent.length;
    assert.equal((await run('blocked',{},400)).code,'BUDGET_EXHAUSTED');
    assert.equal(sent.length,before);
  };
  await start();
  await request('ai-config',{action:'save',...provider,id:providerId,name:'Studio',apiKey:''});
  await cap(null);
  await project('live');
  await chat('blank cap');
  const initial=await status();
  assert.equal(initial.data.budget.limit.maxCostMicros,10000000);
  assert.ok(initial.data.budget.used.costMicros>0);
  assert.equal(initial.data.userGate,null);
  await cap(1000000);
  await chat('one dollar');
  await cap(0);
  await blocked();
  const stopped=await status();
  assert.equal(stopped.data.budget.limit.maxCostMicros,0);
  assert.equal(stopped.data.budget.reserved.costMicros,0);
  await cap(1000000);
  await chat('restored');
  const restored=await status();
  assert.equal(restored.taskId,initial.taskId);
  assert.equal(restored.data.epoch,initial.data.epoch);
  assert.equal(restored.data.budget.limit.maxCostMicros,1000000);
  await cap(restored.data.budget.used.costMicros+1);
  await blocked();
  await cap(0);
  await start();
  await blocked();
  assert.equal((await status()).taskId,initial.taskId);
  await cap(1000000);
  await chat('after restart');

  // Saving zero during the first response must block the tool continuation
  // without a new task open or a route change.
  const beforeTool=sent.length;
  nextResponse=async()=>{
    await cap(0);
    return streamed('master_status',{});
  };
  assert.equal((await run('check status',{},400)).code,'BUDGET_EXHAUSTED');
  assert.equal(sent.length,beforeTool+1);
  assert.equal((await status()).data.budget.reserved.costMicros,0);

  // A task created while spending is disabled must not inherit a permanent zero.
  await project('zero');
  await blocked();
  await cap(1000000);
  await chat('enabled');

  // Reproduce the previous host's blank-cap policy and original UI event.
  const {active}=await project('legacy');
  const w=await agentWorkspace(active.path,{initialize:true});
  const taskId=randomUUID(),eventId=randomUUID(),projectId=active.id;
  const legacy=createMasterController({projectDir:active.directory,projectId,taskId,settings:w.settings,
    inputDigest:w.inputDigest,inputVersion:w.inputVersion,workspaceKey:w.workspaceKey,semanticDigest:w.semanticDigest,
    runtimeProfileId:digest([masterRoute,masterRoute,null]),budget:initial.data.budget.limit,
    policy:{feeAuthorized:false,allowExport:true,allowVetoed:true,confirmBeforeProduction:true,intent:'production'}});
  const original={type:'UserMessageReceived',eventId,message:'old blank cap',locale:'zh-CN'};
  await legacy.deliverTrustedEvent({source:'ui',trusted:true,projectId,taskId,epoch:0},
    {type:original.type,eventId,expectedRevision:0,text:original.message,locale:original.locale,uiDigest:digest(original)});
  const claim=await legacy.claimWake();
  await legacy.consumeWake(claim.wakeId,claim.turnId);
  await chat('restore existing authorization');
  assert.equal((await status()).taskId,taskId);

  await project('approval');
  const before=sent.length;
  assert.equal((await run('needs consent',{feeAuthorized:false})).goalStatus,'waiting_user');
  await cap(null);
  await start();
  assert.equal((await run('still pending')).goalStatus,'waiting_user');
  const pending=await status(),gate=pending.data.userGate;
  assert.equal(pending.data.state,'WAITING_USER');
  assert.equal(pending.data.budget.limit.maxCostMicros,1000000);
  assert.equal(pending.data.gates.length,1);
  assert.equal(gate.kind,'fee');
  assert.equal(sent.length,before);
  await request('master/event',{type:'UserDecision',taskId:pending.taskId,scope:'fee',option:'approve',
    revision:pending.revision,gateId:gate.gateId,decisionId:gate.decisionId,evidenceDigest:gate.evidenceDigest,maxCostMicros:1000000});
  let approved;
  for (let n=0;n<100;n++) {
    approved=await status();
    if (approved.data.budget.used.costMicros>0) break;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.ok(approved.data.budget.used.costMicros>0);
  assert.equal(approved.data.budget.reserved.costMicros,0);
  assert.equal(approved.data.userGate,null);
  assert.equal(sent.length,before+1);
  assert.match(JSON.stringify(sent.at(-1).messages),/needs consent/);
});
