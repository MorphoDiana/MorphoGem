import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {startMorphoGemServer} from '../server.mjs';
import {generateCodexImage} from '../scripts/codex-image.mjs';
import {withBanana} from '../server-banana.mjs';
import {createAgySessionManager, findAgyCliExecutable} from '../server-agy-cli.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {getNode, frontPhase, nodeInputStamp, registerGraphDocument} from '../public/node-graph.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {styleFields} from '../public/style-policy.mjs';
import {prepareViewsAuditForNode, writeViewsAuditToProject} from '../scripts/node-graph-cli.mjs';

async function sandbox(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-banana 测试-'));
  const bin = path.join(dir,'BananaWebMCP.exe');
  await fs.writeFile(bin,'fixture');
  const prev = process.env.MORPHOGEM_SETTINGS_FILE;
  const settingsFile = process.env.MORPHOGEM_SETTINGS_FILE = path.join(dir,'settings.json');
  const settings = {imageProvider:'banana',bananaPath:dir,bananaMaxCredits:0,bananaResolution:'2K'};
  t.after(async () => {
    if (prev === undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE = prev;
    await fs.rm(dir,{recursive:true,force:true});
  });
  return {dir,bin,settings,settingsFile};
}

test('system settings: default agy, directory or EXE, per-image cap, invalid paths, switch back',async t => {
  const {dir,bin,settings} = await sandbox(t);
  const srv = await startMorphoGemServer({port:0,sessionOptions:{directory:path.join(dir,'Projects'),stateFile:path.join(dir,'session.json')}});
  t.after(()=>srv.server.close());
  const get = async () => (await fetch(srv.url+'/api/system/settings')).json();
  const post = body => fetch(srv.url+'/api/system/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await get()).imageProvider,'agy');
  for(const override of [{bananaMaxCredits:-1},{bananaMaxCredits:101},{bananaMaxCredits:1.5},{bananaResolution:'4K'}, {imageProvider:'unknown'},{bananaPath:process.execPath}]) {
    assert.equal((await post({...settings,...override})).status,400);
  }
  assert.equal((await get()).imageProvider,'agy');
  assert.equal((await post({imageProvider:'codexcli'})).status,200);
  assert.equal((await get()).imageProvider,'codexcli');
  assert.equal((await post(settings)).status,200);
  assert.equal((await get()).bananaPath,await fs.realpath(bin));
  assert.equal((await post({bananaPath:bin,bananaMaxCredits:5})).status,200);
  assert.equal((await get()).bananaMaxCredits,5);
  assert.equal((await post({imageProvider:'agy-flow'})).status,200);
  assert.equal((await get()).imageProvider,'agy-flow');
  assert.equal((await post({imageProvider:'agy'})).status,200);
  assert.equal((await get()).imageProvider,'agy');
});

const mock = `
import {createInterface} from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const out=process.cwd();
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (id==null) continue;
  let result;
  if(method==='initialize') result={capabilities:{tools:{}}};
  else if(method==='tools/list') result={tools:[{name:'status'},{name:'generate_image',inputSchema:{properties:{reference_images:{},aspect_ratio:{},provider:{},max_credits:{},resolution:{}}}}]};
  else if(params.name==='status') result={content:[{type:'text',text:JSON.stringify({profile_created:true,busy:false,output:out})}]};
  else {
    const args=params.arguments;
    fs.appendFileSync('calls.jsonl',JSON.stringify(args)+'\\n');
    if(fs.existsSync('fail') || (fs.existsSync('fail-back') && args.prompt.includes('180° 正后方'))) result={isError:true,content:[{type:'text',text:'Flow price unknown or over limit'}]};
    else result={structuredContent:{path:path.join(out,'result.png'),provider:'flow',reference_count:args.reference_images.length,price_label:'0 credits'}};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}`;

async function fixture(t,connection,codexGenerate) {
  const env = await sandbox(t);
  const {dir,settings,settingsFile} = env;
  await fs.writeFile(settingsFile,JSON.stringify(settings));
  const script=path.join(dir,'fake-server.mjs');
  await fs.writeFile(script,mock);
  const connect = (exe,action,opts)=>withBanana(exe,action,{...opts,launch:(_exe,args,options)=>{
    assert.deepEqual(args,['serve']);
    return spawn(process.execPath,[script],options);
  }});
  const project=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map();
  const g=project.nodeGraph, first=type=>g.nodes.find(n=>n.type===type);
  const whole=first('balance_views'), pd=first('part_design'), bom=first('auto_split');
  whole.params.viewCount=3;
  whole.params.resolution=pd.params.resolution=96;
  const data=new Uint8Array(96*96*4);
  for(let y=12;y<84;y++) for(let x=22;x<74;x++) data.set([28,57,133,255],(y*96+x)*4);
  const png=encodeRgbaPng(96,96,data);
  first('source_image').data.image=await registerGraphDocument(project,files,'reference.png',png);
  await fs.writeFile(path.join(dir,'result.png'),png);
  const active={directory:dir,path:path.join(dir,'test.mgem'),id:project.id};
  const save=async(p,f)=>fs.writeFile(active.path,(await packProject(p,f)).bytes);
  await save(project,files);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},bananaConnect:connection || connect,codexGenerate});
  t.after(()=>mgr.close());
  const run=(id=whole.id,stage='views')=>mgr.runStageSession({stage,targetNodeIds:[id],userMessage:'保留蓝色涂装'});
  const read=async()=>unpackProject(await fs.readFile(active.path));
  const calls=async()=> (await fs.readFile(path.join(dir,'calls.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  return {...env,read,save,run,calls,mgr,active,whole,pd,bom};
}

test('stdio mock → real aligner and .mgem: front, locked side/back, then isolated part design',async t=>{
  const {run,calls,read,save,dir,active,whole,pd,bom}=await fixture(t);
  const first=await run();
  assert.equal(first.model,'BananaWebMCP / Flow');
  assert.equal(first.session.conversationId,'');
  let current=await read();
  const g=current.project.nodeGraph;
  assert.equal(frontPhase(g,getNode(g,whole.id)),'audit');
  const [call]=await calls();
  assert.equal(call.resolution,'2K');
  assert.equal(call.max_credits,0);
  assert.equal(call.aspect_ratio,'1:1');
  assert.equal(call.provider,'flow');
  assert.equal(call.reference_images.length,1);
  assert.match(call.prompt,/保留蓝色涂装/);
  assert.ok(!call.prompt.includes(dir));
  await assert.rejects(run(),/Review existing front/);
  assert.equal((await calls()).length,1);
  const prepared=await prepareViewsAuditForNode(active.path,whole.id,path.join(dir,'audit'));
  const audit=path.join(dir,'review.json');
  await fs.writeFile(audit,JSON.stringify({signature:prepared.quantMetrics.signature,viewEvidence:{front:'blue upright panel'},
    frontChecks:{orthographic:100,regions:Object.fromEntries(['upper','middle','lower'].map(k=>[k,{source:'blue',candidate:'blue',fidelity:100,counts:[]}]))},
    styleScores:{front:Object.fromEntries(styleFields.map(k=>[k,100]))}}));
  const result=await writeViewsAuditToProject(active.path,whole.id,audit,{metricsPath:prepared.metrics_path});
  assert.equal(result.frontAudit.passed,true);
  await fs.writeFile(path.join(dir,'fail-back'),'1');
  const before=await fs.readFile(active.path);
  await assert.rejects(run(),/back.*1\/2/);
  assert.deepEqual(await fs.readFile(active.path),before);
  await fs.unlink(path.join(dir,'fail-back'));
  const resumed=await run();
  assert.ok(resumed.session.logs.some(line=>line.text.includes('resumed')));
  const requests=await calls();
  assert.equal(requests.length,4);
  assert.equal(requests.filter(r=>r.prompt.includes('严格 90° 侧视')).length,1);
  assert.deepEqual(await fs.readdir(path.join(dir,'work','flow-pending')),[]);
  for(const q of requests.slice(1)) assert.ok(q.reference_images.some(p=>p.endsWith('_front.png')));
  current=await read();
  const graph=current.project.nodeGraph;
  const v=getNode(graph,whole.id);
  assert.ok(v.data.views.back && v.data.views.side);
  v.params.enableViewsAudit=false;
  v.data.confirmed=true;
  getNode(graph,bom.id).data.completedStamp=nodeInputStamp(graph,bom.id);
  await save(current.project,current.files);
  await run(pd.id,'split');
  const part=getNode((await read()).project.nodeGraph,pd.id);
  assert.equal(part.data.revisions.length,1);
  assert.match((await calls())[4].prompt,/单件设计母版/);
});

test('agy capacity routes once only with opt-in, never for manual queue, stale output or unknown result',async t=>{
  const {run,calls,active,dir,settingsFile,settings,read,whole}=await fixture(t);
  const mockCli=path.join(dir,'mock-agy.mjs');
  await fs.writeFile(mockCli, `import fs from 'node:fs/promises';
    let input=''; for await (const line of process.stdin) input+=line;
    const prompt=JSON.parse(input).message.content;
    await fs.writeFile('args.json',JSON.stringify({args:process.argv.slice(2),prompt}));
    const response=await fs.readFile('native-result.txt','utf8');
    if(response==='MORPHOGEM_IMAGE_HTTP_503' && await fs.stat('partial').catch(()=>null)) {
      await fs.writeFile(prompt.trim().split('\\n').at(-1)+'/partial.png','partial');
    }
    console.log(JSON.stringify({event:'result', result:{status:'SUCCESS',response,conversation_id:'test'}}));`);
  const prev=process.env.MORPHOGEM_AGY_CLI;
  process.env.MORPHOGEM_AGY_CLI=mockCli;
  t.after(()=>{if(prev===undefined) delete process.env.MORPHOGEM_AGY_CLI; else process.env.MORPHOGEM_AGY_CLI=prev;});
  assert.equal(await findAgyCliExecutable(),mockCli,'Never run an installed model during offline tests');
  const setMode=async imageProvider=>fs.writeFile(settingsFile,JSON.stringify({...settings,imageProvider}));
  const result=text=>fs.writeFile(path.join(dir,'native-result.txt'),text);
  await setMode('agy');
  await result('MORPHOGEM_IMAGE_HTTP_503');
  await assert.rejects(run(),{code:'IMAGE_CAPACITY'});
  const {args,prompt}=JSON.parse(await fs.readFile(path.join(dir,'args.json'),'utf8'));
  const policy=JSON.parse(args[args.indexOf('--settings')+1]);
  assert.ok(policy.permissions.deny.includes('mcp(api-image-gen_gateway/api_generate_image)'));
  assert.match(prompt,/work\/agy_dsp_[a-f0-9]+\/balance_views_.*_raw_front/);
  await setMode('agy-flow');
  await result('HTTP 503 已推送至 Google Flow 协同队列 flow-8d8a72');
  await assert.rejects(run(),{code:'IMAGE_HANDOFF'});
  await result('HTTP 503 - status uncertain');
  await assert.rejects(run(),{code:'IMAGE_CAPACITY'});
  await result('SUCCESS but no image');
  await assert.rejects(run(),{code:'IMAGE_MISSING'});
  await result('MORPHOGEM_IMAGE_HTTP_503');
  await fs.writeFile(path.join(dir,'partial'),'1');
  await assert.rejects(run(),{code:'IMAGE_CHANGED'});
  await fs.unlink(path.join(dir,'partial'));
  await assert.rejects(fs.stat(path.join(dir,'calls.jsonl')),{code:'ENOENT'});
  const out=await run();
  assert.equal(out.model,'BananaWebMCP / Flow');
  assert.equal((await calls()).length,1);
  assert.ok(getNode((await read()).project.nodeGraph,whole.id).data.views.front.sha256);
});

test('manual Flow handoff cannot be recorded as a successful dispatch or advance the Goal',async t=>{
  const {settingsFile,dir,active,whole}=await fixture(t);
  const mockCli=path.join(dir,'mock-agy.mjs');
  await fs.writeFile(settingsFile,JSON.stringify({imageProvider:'agy'}));
  await fs.writeFile(mockCli,`let input=''; for await (const chunk of process.stdin) input+=chunk;
    const master=JSON.parse(input).message.content.includes('Master Studio AI Orchestrator');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'test',response:
      master?'<!-- MORPHOGEM_GOAL_COMPLETE -->':'HTTP 503 已推送至 Google Flow 协同队列 flow-8d8a72'}}));`);
  const prev=process.env.MORPHOGEM_AGY_CLI;
  process.env.MORPHOGEM_AGY_CLI=mockCli;
  t.after(()=>{if(prev===undefined) delete process.env.MORPHOGEM_AGY_CLI; else process.env.MORPHOGEM_AGY_CLI=prev;});
  assert.equal(await findAgyCliExecutable(),mockCli);
  const state={getState:()=>({active})};
  const mgr=createAgySessionManager({sessionMgr:state});
  t.after(()=>mgr.close());
  state.syncActiveFromDiskIfChanged=async()=>{
    delete state.syncActiveFromDiskIfChanged;
    const request=()=>mgr.runStageSession({stage:'views',targetNodeIds:[whole.id],dispatchedBy:'master'});
    await assert.rejects(request(),{code:'IMAGE_HANDOFF'});
    await assert.rejects(request(),{statusCode:409});
  };
  const result=await mgr.runMasterSession({goalMode:true,maxGoalRounds:3,locale:'en',intentStage:'views',targetNodeIds:[whole.id]});
  assert.equal(result.goalStatus,'waiting_user');
  assert.equal(result.goalRoundsRan,1);
  assert.equal(result.dispatches.length,1);
  assert.equal(result.dispatches[0].status,'error');
  assert.doesNotMatch(result.session.lastResponse,/GOAL_COMPLETE/);
});

test('Codex CLI: isolated JSONL thread, reference attachment, missing image stops, real alignment and registration',async t=>{
  let attempts = 0;
  const mock = `import fs from 'node:fs/promises';
    import path from 'node:path';
    import {randomUUID} from 'node:crypto';
    const home=process.env.CODEX_HOME, thread=randomUUID();
    let prompt=''; for await (const chunk of process.stdin) prompt+=chunk;
    await fs.writeFile(path.join(home,'request.json'),JSON.stringify({prompt,args:process.argv.slice(1)}));
    console.log(JSON.stringify({type:'thread.started',thread_id:thread}));
    console.log(JSON.stringify({type:'item.completed',item:{text:path.join(home,'result.png')}}));
    if (process.env.OUTPUT==='yes') {
      const dir=path.join(home,'generated_images',thread);
      await fs.mkdir(dir,{recursive:true});
      await fs.copyFile(path.join(home,'result.png'),path.join(dir,'image.png'));
    }
    console.log(JSON.stringify({type:'turn.completed'}));`;
  const {run,read,dir,settingsFile,active,whole}=await fixture(t,()=>assert.fail('unexpected Flow'),(input,options)=>
    generateCodexImage(input,{...options,home:dir,executable:process.execPath,launch:(exe,args,opts)=>{
      assert.equal(args[0],'exec');
      opts.env.OUTPUT=++attempts===1?'no':'yes';
      return spawn(exe,['--input-type=module','-e',mock,'--',...args],opts);
    }}));
  await fs.writeFile(settingsFile,JSON.stringify({imageProvider:'codexcli'}));
  const before=await fs.readFile(active.path);
  await assert.rejects(run(),/Expected one new Codex PNG/);
  assert.equal(attempts,1);
  assert.deepEqual(await fs.readFile(active.path),before);
  assert.equal((await run()).model,'Codex CLI');
  const {args,prompt}=JSON.parse(await fs.readFile(path.join(dir,'request.json'),'utf8'));
  assert.match(prompt,/保留蓝色涂装/);
  assert.ok(args.includes('--json') && args.includes('read-only'));
  assert.ok(args.includes('--image'));
  assert.match(args[args.indexOf('--image')+1],/graph_inputs/);
  assert.ok(getNode((await read()).project.nodeGraph,whole.id).data.views.front.sha256);
});

test('Flow error does not retry, fall back, or write the project',async t=>{
  const {run,active,dir,calls}=await fixture(t);
  const before=await fs.readFile(active.path);
  await fs.writeFile(path.join(dir,'fail'),'1');
  await assert.rejects(run(),/Flow price unknown.*未回落/);
  assert.equal((await calls()).length,1);
  assert.deepEqual(await fs.readFile(active.path),before);
});

test('stop cancels pending image work without writing the archive',async t=>{
  const ready=Promise.withResolvers();
  const {mgr,run,active}=await fixture(t,async (_exe,_action,{signal})=>{
    ready.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const before=await fs.readFile(active.path);
  const stopped=assert.rejects(run(),/已停止/);
  await ready.promise;
  await mgr.stopActiveRun();
  await stopped;
  assert.deepEqual(await fs.readFile(active.path),before);
});
