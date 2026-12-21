import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgySessionManager} from '../server-agy-cli.mjs';
import {cliConfig} from '../server-agent-config.mjs';
import {aiKeys} from '../server-ai-keys.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';

// End-to-end process boundary, no real provider, login, secret or API call.
test('bound CLI receives its fake key only, output is filtered and original node master stays isolated', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-key-flow-'));
  const win=process.platform==='win32';
  const script=win ? path.join(dir,'node_modules','fake','entry.mjs') : path.join(dir,'codex');
  const env={MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),MORPHOGEM_AGY_CLI:path.join(dir,'mock-agy.mjs'),
    PATH:dir+path.delimiter+process.env.PATH,GEMINI_API_KEY:'mock-other-provider',OPENAI_API_KEY:''};
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(async()=>{
    for(const [key,value] of Object.entries(previous)) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    await fs.rm(dir,{recursive:true,force:true});
  });
  if(win) {
    await fs.mkdir(path.dirname(script),{recursive:true});
    await fs.writeFile(path.join(dir,'codex.cmd'),'@node "%~dp0node_modules\\fake\\entry.mjs" %*');
  }
  await fs.writeFile(script,`#!/usr/bin/env node
    process.stdin.resume();process.stdin.on('end',()=>{
      if(process.env.GEMINI_API_KEY || !process.env.OPENAI_API_KEY || process.argv[2]!=='exec') process.exit(1);
      console.log('received '+process.env.OPENAI_API_KEY+' <!-- MORPHOGEM_WAITING_USER -->');
    });`,{mode:0o700});
  await fs.writeFile(env.MORPHOGEM_AGY_CLI,`for await (const c of process.stdin) {}
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:process.env.OPENAI_API_KEY?'leaked':'node-only'}}));`);
  const apiKey='fake-echo-sensitive-value';
  const {activeLlm}=await aiKeys('save',{templateId:'openai_official',apiKey,enabled:true});
  await cliConfig('cli-save',{id:'codex',providerId:activeLlm},async()=>null);
  const project=createNewProject();
  const active={id:project.id,directory:dir,path:path.join(dir,'unit.mgem')};
  await fs.writeFile(active.path,(await packProject(project)).bytes);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  const agent=await mgr.runMasterSession({userMessage:'simulate',blenderAgent:true,goalMode:true,maxGoalRounds:1});
  assert.equal(agent.goalStatus,'waiting_user');
  assert.match(agent.session.lastResponse,/received \[redacted\]/);
  assert.ok(!JSON.stringify(agent).includes(apiKey));
  const node=await mgr.runMasterSession({userMessage:'node'});
  assert.equal(node.session.lastResponse,'node-only');
  assert.ok(!(await fs.readFile(path.join(dir,'work','agy-sessions.json'),'utf8')).includes(apiKey));
});
