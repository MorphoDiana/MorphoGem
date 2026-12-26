import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {discoverModels} from '../server/server-cli-models.mjs';

async function fixture(t, id, source) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg models & '));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const bin = path.join(dir, 'fake cli.cjs');
  await fs.writeFile(bin, source);
  return {id, bin, args:['ignored'], model:'ignored', secret:null};
}

test('agy uses fixed arguments and only the bound key; output excludes diagnostics and credentials', async t => {
  const agent = await fixture(t, 'antigravity', `
    const key = process.env.GEMINI_API_KEY;
    if (process.argv.slice(2).join() !== 'models' || process.env.OPENAI_API_KEY || key !== 'fake-key') process.exit(1);
    console.error('stderr\\tNot a model');
    console.log('Please login');
    console.log('gemini-4-neon-high\\tGemini Neon (High)');
    console.log('gemini-4-neon-high\\tDuplicate');
    console.log('echo-' + key + '\\tSecret');
    console.log('bad id\\tBad');
    process.stdout.write('other.v2\\tOther');
  `);
  const old = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'must-not-inherit';
  try {
    agent.secret = {name:'GEMINI_API_KEY', value:'fake-key'};
    assert.deepEqual(await discoverModels(agent), ['gemini-4-neon-high', 'other.v2']);
    assert.equal(process.env.OPENAI_API_KEY, 'must-not-inherit');
  } finally {
    if (old === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = old;
  }
});

test('Codex initializes, ignores notifications, follows cursors and closes stdin', async t => {
  const agent = await fixture(t, 'codex', `
    if (process.argv.slice(2).join() !== 'app-server') process.exit(1);
    const methods = ['initialize','initialized','model/list','model/list'];
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,id,params} = JSON.parse(line);
      if (method !== methods.shift()) process.exit(2);
      const reply = result => console.log(JSON.stringify({id,result}));
      if (method === 'initialize' && params.clientInfo.name) reply({});
      if (method !== 'model/list') return;
      console.log(JSON.stringify({method:'status/changed'}));
      if (!params.cursor) reply({data:[{id:'first'},{id:'hidden',hidden:true}],nextCursor:'next'});
      else if (params.cursor === 'next') reply({data:[{id:'first'},{id:'second'},null],nextCursor:null});
      else process.exit(3);
    });
  `);
  assert.deepEqual(await discoverModels(agent), ['first','second']);
});

test('OpenCode accepts only provider/model lines; unsupported protocols never run', async t => {
  const agent = await fixture(t, 'opencode', `
    if (process.argv.slice(2).join() !== 'models') process.exit(1);
    console.log('info\\nopenai/gpt-x\\nlocal/llama:8b\\nproxy/org/model\\nhttps://example.org\\n' + 'a/'.repeat(101) + 'b');
  `);
  assert.deepEqual(await discoverModels(agent), ['openai/gpt-x','local/llama:8b','proxy/org/model']);
  assert.deepEqual(await discoverModels({id:'custom', get bin() { assert.fail('unexpected binary lookup'); }}), []);
});

test('timeout terminates a stalled CLI and discards partial output', {timeout:15000}, async t => {
  const agent = await fixture(t, 'opencode', `
    require('node:fs').writeFileSync(__filename + '.pid', String(process.pid));
    console.log('provider/model');
    setInterval(()=>{},1000);
  `);
  assert.deepEqual(await discoverModels(agent), []);
  const pid = Number(await fs.readFile(agent.bin + '.pid', 'utf8'));
  for (let i = 0; i < 20; i++) {
    try { process.kill(pid, 0); } catch (err) { assert.equal(err.code, 'ESRCH'); return; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('CLI still running after discovery');
});

test('errors, incomplete replies and excessive output discard partial models', async t => {
  for (const [id, source] of [
    ['opencode', `console.log('provider/model'); process.exitCode=1;`],
    ['codex', `console.log(JSON.stringify({id:1,error:{message:'fake-key'}}));`],
    ['codex', `console.log(JSON.stringify({id:1,result:{}}));`],
    ['opencode', `console.log('provider/model'); console.log('a'.repeat(1100000)); setInterval(()=>{},1000);`],
  ]) assert.deepEqual(await discoverModels(await fixture(t,id,source)), []);
  assert.deepEqual(await discoverModels({id:'codex',bin:path.resolve('nonexistent-model-tool.exe')}), []);
});
