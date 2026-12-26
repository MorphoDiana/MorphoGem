import {guard} from './master-schema.mjs';
import {agentInvocation} from '../server-agent-config.mjs';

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

function roleInvocation({id,model},prompt,{role,mcpBinding,sessionPolicy='fresh',tempDir}) {
  const audit=['audit','blind_audit'].includes(role);
  guard((audit || ['builder','scheduler'].includes(role)) && sessionPolicy==='fresh' &&
    (audit?!mcpBinding:!!mcpBinding) && typeof model==='string' && /^[^\s-][^\x00-\x1f]{0,199}$/.test(model),'RUNTIME_INCOMPATIBLE');
  const servers=audit?{}:{morphogem:{command:mcpBinding.command,args:mcpBinding.args}};
  const config=JSON.stringify({mcpServers:servers});
  const base=['--model',model];
  let args,stdin=prompt;
  // Templates are candidates only. A matching observed inventory and negative
  // calls are mandatory, even for clients with a read-only or plan mode.
  switch (id) {
    case 'antigravity':
      args=[...base,'--input-format','stream-json','--output-format','stream-json','--mcp-config',config];
      stdin=JSON.stringify({type:'user',message:{role:'user',content:prompt}})+'\n';
      break;
    case 'codex': {
      const server=servers.morphogem;
      const cli=server?['-c','mcp_servers.morphogem.command='+JSON.stringify(server.command),
        '-c','mcp_servers.morphogem.args='+JSON.stringify(server.args),
        '-c','mcp_servers.morphogem.env_vars=["MG_PIPE","MG_CAP"]']:[];
      args=['exec','--ephemeral','--json','--skip-git-repo-check','--sandbox','read-only',
        '--ignore-user-config','--disable','shell_tool','--disable','plugins',...cli,...base,'-'];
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
  return {args,stdin,tempDir,systemSettings,parse(stdout) {
    const raw=stdout.trim();
    const events=raw.split('\n').map(line=>JSON.parse(line));
    guard(!events.some(e=>e.error || e.is_error || /tool|command|failed/.test(e.type) ||
      e.item && !['agent_message','reasoning'].includes(e.item.type)),'RUNTIME_INCOMPATIBLE');
    const final=events.at(-1);
    const response=id==='codex'?parseCodex(raw).response:id==='antigravity'&&final.result?.status==='SUCCESS'?
      final.result.response:final.result??final.response;
    const usage=final.usage??final.stats?.tokens;
    return {response,usage,conversationId:''};
  }};
}
