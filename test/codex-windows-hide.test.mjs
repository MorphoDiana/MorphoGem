import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {agentCommand,profileAgent} from '../server/server-agent-config.mjs';

test('native binaries and other JS clients keep their original command line',()=>{
  const args=['exec','--model','literal & %NAME% | value','-'];
  assert.deepEqual(agentCommand({id:'codex',bin:'codex.exe'},args,{}),{command:'codex.exe',args});
  assert.deepEqual(agentCommand({id:'custom',bin:'codex.js'},args,{}),
    {command:process.execPath,args:['codex.js',...args]});
  if (process.platform!=='win32') assert.deepEqual(agentCommand({id:'codex',bin:'codex.js'},args,{}),
    {command:process.execPath,args:['codex.js',...args]});
});

test('Windows Codex npm launcher hides the nested native client and keeps its arguments and stdio',
  {skip:process.platform!=='win32'},async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg codex & '));
    t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
    const shim=path.join(dir,'codex.cmd');
    const bin=path.join(dir,'node_modules','@openai','codex','bin','codex.js');
    await fs.mkdir(path.dirname(bin),{recursive:true});
    await fs.writeFile(shim,'@node "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
    await fs.writeFile(path.join(path.dirname(bin),'package.json'),'{"type":"module"}');
    // Observe the normalized options at Node's process boundary without
    // starting any account-backed CLI, shell or visible console.
    await fs.writeFile(bin,`
      import {spawn,ChildProcess} from 'node:child_process';
      ChildProcess.prototype.spawn=function({file,args,windowsHide,stdio,envPairs}) {
        console.log(JSON.stringify({file,args,windowsHide,stdio,marker:envPairs.includes('MARKER=kept')}));
      };
      for (const file of ['codex.exe','other.exe']) {
        spawn(file,process.argv.slice(2),{stdio:'inherit',env:{MARKER:'kept'}});
      }`);
    const settings=process.env.MORPHOGEM_SETTINGS_FILE;
    process.env.MORPHOGEM_SETTINGS_FILE=path.join(dir,'settings.json');
    t.after(()=>{
      if (settings===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
      else process.env.MORPHOGEM_SETTINGS_FILE=settings;
    });
    const agent=await profileAgent('codex',async()=>null,shim);
    assert.equal(agent.bin,bin);
    for (const args of [['app-server'],['exec','--model','literal & %NAME% | value','-']]) {
      const env={...process.env};
      const launch=agentCommand(agent,args,env);
      assert.equal(env.NODE_OPTIONS,process.env.NODE_OPTIONS);
      const {stdout}=await promisify(execFile)(launch.command,launch.args,{env,windowsHide:true,timeout:10000});
      const [client,other]=stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
      assert.deepEqual(client,{file:'codex.exe',args:['codex.exe',...args],windowsHide:true,stdio:'inherit',marker:true});
      assert.equal(other.windowsHide,false);
    }
  });
