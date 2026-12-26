import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {PassThrough} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {createAgySessionManager} from '../server/server-agy-cli.mjs';
import {cliConfig} from '../server/server-agent-config.mjs';
import {aiKeys} from '../server/server-ai-keys.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';

// Windows CI may run without a loaded CurrentUser profile. Only replace the
// DPAPI pipe in that case. Disk contains random handles to this test's fake
// values. The real provider binding, CLI pin, subprocess and filters stay live.
export function useTestVault(t) {
  if (process.platform !== 'win32') return;
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const flags = ['-NoProfile','-NonInteractive','-Command'];
  const probe = childProcess.spawnSync(exe, [...flags,
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; [void][Security.Cryptography.ProtectedData]::Protect([byte[]](1),$null,'CurrentUser')"],
    {windowsHide:true,timeout:10000,stdio:'ignore'});
  if (probe.status === 0) return;
  t.diagnostic('DPAPI CurrentUser unavailable, using a test-local in-memory vault');
  const entries = new Map(), spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess,'spawn',(file,args,opts)=>{
    const operation = file === exe && flags.every((flag,i)=>args[i]===flag) &&
      args[3]?.match(/\[Security\.Cryptography\.ProtectedData\]::(Protect|Unprotect)\(/)?.[1];
    if (!operation) return spawn(file,args,opts);
    const child = new PassThrough();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    let data = '';
    child.stdin.on('data',chunk=>{data+=chunk;});
    child.stdin.on('end',()=>{
      if (operation === 'Protect') {
        const handle = randomBytes(32).toString('base64');
        entries.set(handle,data);
        child.stdout.end(handle);
      } else child.stdout.end(entries.get(data));
      child.emit('close',operation==='Protect' || entries.has(data) ? 0 : 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();entries.clear();});
}

// End-to-end process boundary, no real provider, login, secret or API call.
if (!new URL(import.meta.url).searchParams.has('fixture')) test('bound CLI receives its fake key only, output is filtered and original node master stays isolated', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-key-flow-'));
  useTestVault(t);
  const invoked=path.join(dir,'codex-invoked');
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
    import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(invoked)},'called');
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
  assert.equal(agent.goalStatus,'runtime_incompatible');
  assert.deepEqual(agent.dispatches,[]);
  assert.ok(!JSON.stringify(agent).includes(apiKey));
  await assert.rejects(fs.stat(invoked),{code:'ENOENT'});
  const node=await mgr.runMasterSession({userMessage:'node',blenderAgent:false});
  assert.equal(node.session.lastResponse,'node-only');
  await assert.rejects(fs.stat(invoked),{code:'ENOENT'});

  await cliConfig('cli-routes',{master:{id:'codex'}},async()=>null);
  const routed=await mgr.runMasterSession({userMessage:'bound node',blenderAgent:false,goalMode:false});
  assert.equal(await fs.readFile(invoked,'utf8'),'called');
  assert.equal(routed.session.lastCli,'codex');
  assert.match(routed.session.lastResponse,/received \[redacted\]/);
  assert.ok(!JSON.stringify(routed).includes(apiKey));
  assert.ok(!(await fs.readFile(path.join(dir,'ai-keys.json'),'utf8')).includes(apiKey));
  assert.ok(!(await fs.readFile(path.join(dir,'work','agy-sessions.json'),'utf8')).includes(apiKey));
});
