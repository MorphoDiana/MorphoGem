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

export function workerInvocation(agent, prompt, {convId = '', audit = false, workspace} = {}) {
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
