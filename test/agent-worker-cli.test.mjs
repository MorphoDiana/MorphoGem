import test from 'node:test';
import assert from 'node:assert/strict';
import {workerInvocation} from '../scripts/agent-worker-cli.mjs';

const prompt = '审核 & keep | $(literal)';
const workspace = 'D:/project with spaces/worker';
const convId = '0193dc0d-b716-7767-ae7c-a9ed104c1ea9';
const codexOutput = [
  {type:'thread.started',thread_id:convId},
  {type:'item.completed',item:{type:'agent_message',text:'preliminary'}},
  {type:'item.completed',item:{type:'command_execution',aggregated_output:'not the answer'}},
  {type:'item.completed',item:{type:'agent_message',text:'完成'}},
  {type:'turn.completed',usage:{}}
].map(event=>JSON.stringify(event)).join('\r\n');
const outputs = {
  codex:codexOutput,
  claude:JSON.stringify({type:'result',is_error:false,session_id:convId,result:'完成'}),
  gemini:JSON.stringify({session_id:convId,response:'完成',stats:{}},null,2)
};

for (const [id,output] of Object.entries(outputs)) {
  const agent = {id,model:'demo'};
  const flag = id === 'codex' ? 'resume' : '--resume';
  test(`${id}: resume only the returned part session with a literal prompt`,()=>{
    const first = workerInvocation(agent,prompt,{workspace});
    assert.ok(!first.args.includes(flag));
    const parsed = first.parse(output);
    assert.deepEqual(parsed,{response:'完成',conversationId:convId});
    const next = workerInvocation(agent,prompt,{workspace,convId:parsed.conversationId});
    for (const {args,stdin} of [first,next]) {
      assert.equal([...args,stdin].filter(x=>x===prompt).length,1);
      assert.equal(args[args.indexOf('--model')+1],'demo');
      assert.equal(args[args.indexOf(id==='gemini'?'--include-directories':'--add-dir')+1],workspace);
    }
    assert.ok(next.args.includes(flag));
    if (id==='codex') {
      assert.ok(next.args.indexOf('--add-dir') < next.args.indexOf('resume'));
      assert.ok(next.args.indexOf('workspace-write') < next.args.indexOf('resume'));
      assert.equal(next.args[next.args.indexOf('resume')+1],'--json');
      assert.deepEqual(next.args.slice(-2),[convId,'-']);
    } else assert.equal(next.args[next.args.indexOf(flag)+1],convId);
    assert.deepEqual(next.parse(' raw reply\n'),{response:'raw reply',conversationId:''});
    for (const invalid of ['--last','latest','3','a\nb']) {
      assert.ok(!workerInvocation(agent,prompt,{convId:invalid}).args.includes(flag));
    }
  });

  test(`${id}: audit cannot consume or replace the part session`,()=>{
    const {args,parse} = workerInvocation(agent,prompt,{workspace,convId,audit:true});
    assert.ok(!args.includes(flag) && !args.includes(convId));
    assert.deepEqual(parse(output),{response:'完成',conversationId:''});
    if (id==='codex') {
      assert.ok(args.includes('read-only') && !args.includes('--add-dir'));
    } else if (id==='claude') assert.equal(args[args.indexOf('--tools')+1],'Read,Glob,Grep');
    else assert.equal(args[args.indexOf('--approval-mode')+1],'plan');
  });
}

test('Codex tool events and failed turns do not become answers',()=>{
  const {parse} = workerInvocation({id:'codex'},prompt);
  assert.equal(parse('{"type":"item.completed","item":{"type":"command_execution"}}').response,'');
  assert.equal(parse(codexOutput+'\n{"type":"turn.failed"}').response,'');
});

test('custom and unadapted protocols preserve raw output and ignore session options',()=>{
  for (const id of ['custom','cursor','qwen','opencode','copilot']) {
    const agent = {id,args:['literal','{prompt}']};
    const {args,stdin,parse} = workerInvocation(agent,prompt,{convId,workspace,audit:true});
    assert.ok(!args.includes(convId) && !args.includes(workspace));
    assert.equal([...args,stdin].filter(a=>a===prompt).length,1);
    assert.deepEqual(parse(outputs.claude),{response:outputs.claude,conversationId:''});
  }
});
