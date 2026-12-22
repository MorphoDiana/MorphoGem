import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {startMorphoGemServer} from '../server.mjs';
import {activeAgent,agentEnvironment,agentInvocation,cliConfig} from '../server-agent-config.mjs';
import {createAgySessionManager} from '../server-agy-cli.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {aiKeys} from '../server-ai-keys.mjs';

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

test('configuration endpoint stays local, filters unknown actions, has no account data and protects keys', async t=>{
  const dir = await temp(t);
  const {url,server} = await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')}});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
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
  assert.deepEqual(list.clis.map(x=>x.id),['antigravity','claude','codex','gemini','cursor','opencode','qwen','copilot','custom']);
  assert.equal(list.activeCli,'antigravity');
  assert.ok(!JSON.stringify(list).includes(key));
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

test('Blender master executes selected custom CLI with literal arguments and isolated environment', async t=>{
  const dir=await temp(t);
  const mock=path.join(dir,'mock client.mjs');
  await fs.writeFile(mock,`import fs from 'node:fs/promises';
    let input=''; for await(const c of process.stdin) input+=c;
    const ok = process.argv[2] === 'literal & keep' && process.argv[3] === 'model-1' &&
      process.argv[4].includes('User: 三维 & model') && !input && !!process.env.MORPHOGEM_AGENT_RUN && !process.env.OPENAI_API_KEY;
    console.log(ok?'custom-ok <!-- MORPHOGEM_WAITING_USER -->':'wrong');`);
  const data=await cliConfig('cli-save',{id:'custom',path:mock,model:'model-1',args:['literal & keep','{model}','{prompt}']},noAgy);
  assert.equal(data.activeCli,'custom');
  const project=createNewProject();
  const active={id:project.id,directory:dir,path:path.join(dir,'sample.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const manager=createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>manager.close());
  const res=await manager.runMasterSession({blenderAgent:true,userMessage:'三维 & model',goalMode:true,maxGoalRounds:1});
  assert.equal(res.goalStatus,'waiting_user');
  assert.match(res.session.lastResponse,/custom-ok/);
  assert.equal(res.session.lastModel,'model-1');
  assert.deepEqual(res.dispatches,[]);
});

test('explicit official CLI binding rejects arbitrary executables, disabled channels and unrelated keys', async t=>{
  const dir=await temp(t);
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
  for (const id of ['codex','claude','gemini','cursor','opencode','qwen','copilot','custom']) {
    const prompt='literal & < | %var% $(test)';
    const call=agentInvocation({id,model:'demo',args:[]},prompt);
    assert.equal([...call.args,call.stdin].filter(x=>x===prompt).length,1);
  }
});
