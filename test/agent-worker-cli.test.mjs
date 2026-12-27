import test from 'node:test';
import assert from 'node:assert/strict';
import {workerInvocation} from '../scripts/agent-worker-cli.mjs';
import path from 'node:path';
import os from 'node:os';

test('antigravity eagerly registers only the private tools supplied for this turn',()=>{
  const tools=[{name:'master_status'},{name:'master_select'}];
  const {workspaceMcp}=workerInvocation({id:'antigravity',model:'fixture'},'prompt',
    {role:'scheduler',tools,mcpBinding:{command:'node',args:['bridge']}});
  assert.deepEqual(workspaceMcp.mcpServers.morphogem.tools,{master_status:{eager:true},master_select:{eager:true}});
});

test('controlled native events allow private tool retries and reject foreign tools, failed turns and invalid reads',()=>{
  const file=path.join(os.tmpdir(),'mg-role','previews','image-0.png');
  const invoke=(id,role='scheduler',previewPaths=[file])=>workerInvocation({id,model:'fixture'},'prompt',
    {role,previewPaths,mcpBinding:role.endsWith('audit')?null:{command:'node',args:['bridge']}});
  const agy=invoke('antigravity'),blind=invoke('antigravity','blind_audit');
  const step=(tool_name,parameters={},error)=>({event:'step_update',step_update:{step_type:'tool',tool_name,tool_info:{parameters,error}}});
  const error={code:'INVALID_REQUEST'};
  const final={event:'result',result:{status:'SUCCESS',response:'ok',usage:{input_tokens:45000,output_tokens:10}}};
  const json=(...events)=>events.map(e=>JSON.stringify(e)).join('\n');
  const rejects=(call,...events)=>assert.throws(()=>call.parse(json(...events)),{code:'RUNTIME_INCOMPATIBLE'});
  assert.deepEqual(JSON.parse(agy.stdin),{event:'user',message:{content:'prompt'}});
  assert.ok(invoke('antigravity','scheduler',[]).agySettings.permissions.deny.includes('read_file(*)'));
  assert.deepEqual(blind.agySettings.permissions.allow,[ 'read_file('+path.dirname(file).replaceAll('\\','/')+')' ]);
  assert.equal(blind.workspaceMcp,null);
  for (const tool of ['mcp_morphogem_master_status','mcp__morphogem__master_status','morphogem_master_status','master_status']) {
    assert.deepEqual(agy.parse(json(step(tool),final)).usage,final.result.usage);
    rejects(blind,step(tool),final);
  }
  const params={ServerName:'morphogem',ToolName:'master_status'};
  for (const [name,args] of [['mcp_morphogem_master_status',{}],['call_mcp_tool',params]]) {
    assert.equal(agy.parse(json(step(name,args,error),step(name,args),final)).response,'ok');
    rejects(blind,step(name,args,error),final);
  }
  for (const name of ['read_file','view_file']) rejects(agy,step(name,{Path:file},error),final);
  rejects(agy,step('mcp_morphogem_worker_get_context',{},error),final);
  rejects(agy,step('call_mcp_tool',{...params,ServerName:'other'},error),final);
  rejects(agy,step('call_mcp_tool',{...params,ToolName:'worker_get_context'},error),final);
  rejects(agy,step('call_mcp_tool',{ServerName:'morphogem'},error),final);
  blind.parse(json(step('view_file',{AbsolutePath:file}),final));
  blind.parse(json(step('read_file',{Path:file}),final));
  rejects(blind,step('read_file',{Path:file+'.bak'}),final);
  rejects(agy,step('call_mcp_tool',{ServerName:'morphogem',ToolName:'worker_get_context'}),final);
  for (const tool of ['run_command','write_to_file','mcp_other_master_status','worker_get_context'])
    rejects(agy,step(tool),final);
  rejects(agy,step('read_file',{path:file+'.bak'}),final);
  rejects(blind,step('view_file',{AbsolutePath:path.join(file,'../../image-0.png')}),final);
  rejects(agy,step('call_mcp_tool',{server:'other'}),final);
  rejects(agy,{event:'result',result:{...final.result,status:'ERROR'}});
  const codex=invoke('codex'),call={type:'mcp_tool_call',server:'morphogem',tool:'master_status'};
  const end={type:'turn.completed',usage:final.result.usage};
  assert.equal(codex.args[codex.args.indexOf('-i')+1],file);
  assert.equal(codex.args[codex.args.indexOf('code_mode')-1],'--disable');
  for (const name of ['view_image','image_generation']) {
    assert.equal(codex.args[codex.args.indexOf(name)-1],'--disable');
    rejects(codex,{type:'item.completed',item:{type:'tool_call',tool:name}},end);
  }
  const item=item=>({type:'item.completed',item});
  const exec={id:'item_1',type:'tool_call',tool:'exec'};
  const start={type:'item.started',item:exec};
  codex.parse(json(start,item(call),item(exec),end));
  const pending={...call,id:'item_2'},wait={id:'item_3',type:'tool_call',tool:'wait'};
  const yielding=[start,{type:'item.started',item:pending},item(exec)];
  const slow=[...yielding,item(wait),item(pending),item({...wait,id:'item_4'}),end];
  for (const event of slow) codex.checkLine(json(event));
  codex.parse(json(...slow));
  codex.parse(json(...yielding,{type:'item.started',item:wait},item(pending),item(wait),end));
  rejects(codex,item(wait),end);
  rejects(codex,start,item(call),item(exec),item(wait),end);
  rejects(codex,...yielding,item({...wait,server:'other'}),end);
  rejects(codex,...yielding,item({...wait,tool:'shell'}),end);
  rejects(codex,...yielding,item(pending),item(wait),item(wait),end);
  rejects(invoke('codex','audit'),item(wait),end);
  for (const type of ['command_execution','file_change','web_search']) rejects(codex,start,item({type}),item(exec),end);
  rejects(codex,start,item({...call,server:'other'}),item(exec),end);
  rejects(codex,item({...exec,status:'failed'}),end);
  rejects(codex,start,item(call),item({...exec,status:'failed'}),end);
  rejects(codex,start,item({...call,error}),item({...exec,id:'other',error}),end);
  rejects(codex,item({...exec,tool:'shell'}),end);
  rejects(codex,item({...exec,error:'denied'}),end);
  for(const role of ['audit','blind_audit']) rejects(invoke('codex',role),start,item(exec),end);
  assert.equal(codex.parse(json({type:'item.started',item:call},item(call),item({type:'agent_message',text:'done'}),end)).response,'done');
  for (const type of ['command_execution','file_change','web_search']) rejects(codex,item({type}),end);
  for (const failure of [{result:{isError:true}},{status:'failed',error}]) {
    const failed=item({...call,...failure});
    assert.equal(codex.parse(json(failed,item(call),item({type:'agent_message',text:'fixed'}),end)).response,'fixed');
    const wrapped=[start,failed,item({...exec,...failure}),end];
    for (const event of wrapped) codex.checkLine(json(event));
    codex.parse(json(...wrapped));
    rejects(codex,item({...call,...failure,server:'other'}),end);
    rejects(codex,item({...call,...failure,tool:'worker_get_context'}),end);
    for(const role of ['audit','blind_audit']) rejects(invoke('codex',role),failed,end);
  }
  rejects(codex,item({...call,server:'other'}),end);
  for(const role of ['audit','blind_audit']) rejects(invoke('codex',role),item(call),end);
});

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
