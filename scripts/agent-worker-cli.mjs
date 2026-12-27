import path from 'node:path';
import {execFile} from 'node:child_process';
import {guard,MASTER_ACTIONS} from './master-schema.mjs';
import {agentInvocation} from '../server/server-agent-config.mjs';

export async function terminateClient(child) {
  if (!child?.pid || child.exitCode!==null || child.signalCode!==null) return;
  if (process.platform==='win32') {
    await new Promise(resolve=>execFile(path.join(process.env.SystemRoot,'System32','taskkill.exe'),
      ['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:2200},()=>resolve()));
  } else {
    try { process.kill(-child.pid,'SIGKILL'); } catch { /* already exited */ }
  }
  if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
}

// Never let a saved ID become a CLI flag or a moving selector (Gemini latest/index).
function sessionId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value) &&
    !/^(latest|\d+)$/i.test(value) ? value : '';
}

function parseCodex(text) {
  let conversationId = '', response = '', structured = false;
  for (const line of text.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!/^(thread|turn|item)\./.test(event?.type)) continue;
    structured = true;
    if (event.type === 'thread.started') conversationId = sessionId(event.thread_id);
    // Intermediate agent updates and command output are not the final verdict.
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      response = typeof event.item.text === 'string' ? event.item.text.trim() : '';
    }
    if (event.type === 'turn.failed') return {response:'',conversationId:''};
  }
  return {response:structured ? response : text,conversationId};
}

function parseResult(text, field) {
  let result;
  try { result = JSON.parse(text); } catch { return {response:text,conversationId:''}; }
  if (result?.is_error || result?.error) return {response:'',conversationId:''};
  if (typeof result?.[field] !== 'string') return {response:text,conversationId:''};
  return {response:result[field].trim(),conversationId:sessionId(result.session_id)};
}

// Controlled roles never enter the legacy node-graph argument builder.
export function workerInvocation(agent,prompt,options={}) {
  if (options.role!==undefined) return roleInvocation(agent,prompt,options);
  const {convId='',audit=false,workspace}=options;
  const resume = audit ? '' : sessionId(convId);
  const model = agent.model ? ['--model',agent.model] : [];
  const addDir = workspace ? ['--add-dir',workspace] : [];
  let args, stdin = prompt;
  switch (agent.id) {
    case 'codex':
      // --sandbox and --add-dir belong to exec, not its resume subcommand.
      args = ['exec','--sandbox',audit ? 'read-only' : 'workspace-write',
        ...(audit ? ['--ephemeral'] : addDir),...(resume ? ['resume'] : []),
        '--json','--skip-git-repo-check',...model,...(resume ? [resume] : []),'-'];
      break;
    case 'claude':
      args = ['-p','--output-format','json',...model,...addDir,
        ...(resume ? ['--resume',resume] : []),
        ...(audit ? ['--tools','Read,Glob,Grep','--no-session-persistence'] : [])];
      break;
    case 'gemini':
      args = ['--output-format','json',...model,...(workspace ? ['--include-directories',workspace] : []),
        ...(resume ? ['--resume',resume] : []),...(audit ? ['--approval-mode','plan'] : []),'-p',prompt];
      stdin = '';
      break;
    default: {
      const call = agentInvocation(agent,prompt);
      return {...call,stdin:call.stdin ?? '',parse:stdout=>({response:stdout.trim(),conversationId:''})};
    }
  }
  return {args,stdin,parse(stdout) {
    const text = stdout.trim();
    const result = agent.id === 'codex' ? parseCodex(text) : parseResult(text,agent.id === 'claude' ? 'result' : 'response');
    if (audit) result.conversationId = '';
    return result;
  }};
}

const compatible=ok=>guard(ok,'RUNTIME_INCOMPATIBLE');
const normalizeFile=file=>path.normalize(file).replaceAll('\\','/');
const privateName=name=>name.replace(/^(?:mcp__morphogem__|mcp_morphogem_|morphogem_)/,'');
function checkAgyTool(step,allowed,previews) {
  const info=step.tool_info??{}, params=info.parameters??{};
  const names=[step.tool_name,info.name].filter(Boolean);
  compatible(names.length);
  for (const name of names) {
    compatible(typeof name==='string');
    if (name==='read_file' || name==='view_file') {
      const files=[params.AbsolutePath,params.absolute_path,params.absolutePath,params.FilePath,
        params.file_path,params.filePath,params.path,params.Path,params.TargetFile].filter(v=>v!==undefined);
      guard(files.length && files.every(f=>typeof f==='string' && path.isAbsolute(f) &&
        previews.includes(normalizeFile(f))),'RUNTIME_INCOMPATIBLE','preview_scope');
      guard(!info.error,'RUNTIME_INCOMPATIBLE','preview_read');
    } else if (name==='call_mcp_tool') {
      const servers=[params.ServerName,params.serverName,params.server_name,params.server,params.Server].filter(v=>v!==undefined);
      const tools=[params.ToolName,params.toolName,params.tool_name,params.tool,params.Tool].filter(v=>v!==undefined);
      compatible(servers.length && servers.every(s=>s==='morphogem') && tools.length && tools.every(t=>allowed.has(t)));
    } else compatible(allowed.has(privateName(name)));
  }
}

function roleInvocation({id,model},prompt,{role,mcpBinding,sessionPolicy='fresh',tempDir,cwd,whole=false,
  settingsPath='settings.json',previewPaths=[],tools}) {
  const audit=['audit','blind_audit'].includes(role);
  guard((audit || ['builder','scheduler'].includes(role)) && sessionPolicy==='fresh' &&
    (audit?!mcpBinding:!!mcpBinding) && typeof model==='string' && /^[^\s-][^\x00-\x1f]{0,199}$/.test(model),'RUNTIME_INCOMPATIBLE');
  const servers=audit?{}:{morphogem:{command:mcpBinding.command,args:mcpBinding.args}};
  const config=JSON.stringify({mcpServers:servers});
  const base=['--model',model];
  const allowed=new Set(audit?[]:tools?.map(t=>t.name)??(role==='scheduler'?MASTER_ACTIONS.map(a=>'master_'+a):
    ['worker_get_context','worker_generate_views','worker_run_clay_script','worker_repaint_meshes','worker_submit_assembly']));
  const previews=previewPaths.map(normalizeFile);
  let args,stdin=prompt,agySettings=null,workspaceMcp=null;
  // Templates are candidates only. A matching observed inventory and negative
  // calls are mandatory, even for clients with a read-only or plan mode.
  switch (id) {
    case 'antigravity': {
      const allow=audit?[]:['mcp(morphogem/*)'];
      const deny=['write_file(*)','command(*)','read_url(*)','execute_url(*)','download_url(*)'];
      if (previews.length) allow.push('read_file('+normalizeFile(path.dirname(previews[0]))+')');
      else deny.push('read_file(*)');
      agySettings={trustedWorkspaces:cwd?[cwd]:[],toolPermission:'request-review',allowNonWorkspaceAccess:false,enableTerminalSandbox:true,
        disableSlashCommands:true,sharedServer:'off',notifications:false,showTips:false,showFeedbackSurvey:false,
        permissions:{allow,deny}};
      if (!audit) {
        const {MG_PIPE,MG_CAP}=mcpBinding.env??{};
        // A whole-model tool call includes serial generation and inspection.
        workspaceMcp={mcpServers:{morphogem:{...servers.morphogem,timeoutSeconds:whole?2700:role==='builder'?900:180,
          tools:Object.fromEntries([...allowed].map(name=>[name,{eager:true}])),
          env:{MG_PIPE,MG_CAP,...(process.versions.electron && {ELECTRON_RUN_AS_NODE:'1'})}}}};
      }
      args=[...base,'--input-format','stream-json','--output-format','stream-json',
        '--settings',settingsPath,'--no-server','--disable-slash-commands','--sandbox'];
      const content=typeof prompt==='string'?prompt:prompt.map(b=>{compatible(b.type==='text');return b.text;}).join('\n');
      stdin=JSON.stringify({event:'user',message:{content}})+'\n';
      break;
    }
    case 'codex': {
      const server=servers.morphogem;
      const cli=server?['-c','mcp_servers.morphogem.command='+JSON.stringify(server.command),
        '-c','mcp_servers.morphogem.args='+JSON.stringify(server.args),
        ...(role==='builder'?['-c','mcp_servers.morphogem.tool_timeout_sec='+(whole?2700:900)]:[]),
        '-c','mcp_servers.morphogem.default_tools_approval_mode="approve"',
        '-c','mcp_servers.morphogem.env_vars='+JSON.stringify(['MG_PIPE','MG_CAP',
          ...(process.versions.electron?['ELECTRON_RUN_AS_NODE']:[])])]:[];
      args=['exec','--ephemeral','--json','--skip-git-repo-check','--sandbox','read-only',
        '--ignore-user-config','-c','approval_policy="never"','--disable','shell_tool','--disable','plugins','--disable','code_mode',
        '--disable','view_image','--disable','image_generation',
        ...cli,...base,...previewPaths.flatMap(file=>['-i',file]),'-'];
      break;
    }
    case 'claude':
      args=['-p','--output-format','json','--input-format','stream-json','--no-session-persistence',
        '--strict-mcp-config','--mcp-config',config,'--tools','','--disable-slash-commands','--permission-mode','dontAsk',...base];
      stdin=JSON.stringify({type:'user',message:{role:'user',content:prompt}})+'\n';
      break;
    case 'gemini':
      args=[...base,'--output-format','json','--extensions','none','--allowed-mcp-server-names',
        audit?'none':'morphogem','--prompt','-'];
      break;
    case 'dsh':
      args=['--headless','--output-format','json','--no-history','--no-tools','--mcp-config',config,...base];
      break;
    default: guard(false,'RUNTIME_INCOMPATIBLE');
  }
  const systemSettings=id==='gemini'?JSON.stringify({mcpServers:servers,tools:{core:[]},
    hooksConfig:{enabled:false},context:{fileName:[]}}):null;
  const stream={};
  function checkLine(line,state=stream) {
    let e;
    try { e=JSON.parse(line); } catch { compatible(false); }
    compatible(e && !e.error && !e.is_error);
    if (id==='antigravity') {
      if (e.event==='result') compatible(e.result?.status==='SUCCESS');
      if (e.event==='init') compatible(e.init?.model===model && e.init.permission_mode==='request-review');
      if (e.step_update?.step_type==='tool') checkAgyTool(e.step_update,allowed,previews);
    } else if (id==='codex') {
      compatible(e.type!=='error' && !/failed|command|tool|file_change|web_search/.test(e.type));
      const item=e.item;
      if (item?.type==='mcp_tool_call' || item?.type==='tool_call') {
        compatible(!audit);
        const failed=item.error || item.result?.isError || item.result?.error || item.status==='failed';
        if (item.type==='tool_call') {
          // Codex yields an exec envelope for long MCP calls, then emits one
          // or more wait completions (sometimes without an item.started).
          compatible(['item.started','item.completed'].includes(e.type) && !item.server &&
            (item.tool==='exec' || (item.tool==='wait' && state.yielded)));
          // A failed exec envelope may echo an authorized inner MCP error.
          compatible(!failed || (e.type==='item.completed' && state.exec?.mcpError && state.exec.id===item.id));
          if (e.type==='item.completed') state.yielded=!!state.pendingMcp?.size;
          state.exec=e.type==='item.started'?{id:item.id}:null;
        } else {
          compatible(item.server==='morphogem' && (!item.tool || allowed.has(item.tool)));
          if (e.type==='item.started' && item.id && allowed.has(item.tool))
            (state.pendingMcp??=new Set()).add(item.id);
          if (e.type==='item.completed') state.pendingMcp?.delete(item.id);
          if (failed && state.exec) state.exec.mcpError=true;
        }
      } else if (item) compatible(['agent_message','reasoning'].includes(item.type));
    } else compatible(!/tool|command|failed/.test(e.type) &&
      (!e.item || ['agent_message','reasoning'].includes(e.item.type)));
    return e;
  }
  return {args,stdin,tempDir,systemSettings,agySettings,workspaceMcp,checkLine,parse(stdout) {
    const raw=stdout.trim();
    const replay={};
    const events=raw.split('\n').filter(line=>line.trim()).map(line=>checkLine(line,replay));
    compatible(events.length);
    const final=events.at(-1);
    if (id==='antigravity') compatible(final.event==='result' && typeof final.result.response==='string');
    if (id==='codex') compatible(final.type==='turn.completed');
    const response=id==='codex'?parseCodex(raw).response:id==='antigravity'?final.result.response:final.result??final.response;
    const usage=id==='antigravity'?final.result.usage:final.usage??final.stats?.tokens;
    return {response,usage,init:events[0],conversationId:'',
      toolSteps:new Set(events.filter(e=>e.step_update?.step_type==='tool')
        .map(({step_update:{step_index}})=>Number.isInteger(step_index)?step_index:Symbol())).size};
  }};
}
