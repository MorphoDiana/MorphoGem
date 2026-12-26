import {runAgentLoop} from './node_modules/@mariozechner/pi-agent-core/dist/agent-loop.js';
import {AssistantMessageEventStream,validateToolArguments} from '@mariozechner/pi-ai';
import {randomUUID} from 'node:crypto';

const port=process.parentPort;
const max=36*1024*1024;
function send(frame) {
  const wire=JSON.stringify(frame);
  if(Buffer.byteLength(wire)>max) throw Error();
  if(port) port.postMessage(wire);
  else process.send(wire);
}
let pending,started=false;
function rpc(type,payload) {
  if(pending) throw Error();
  return new Promise(resolve=>{
    const id=randomUUID();
    pending={id,resolve};
    send({type,id,payload});
  });
}
const check=ok=>{if(!ok) throw Error();};
const text=value=>({type:'text',text:value});
async function loop(turn,exchange,emit) {
  const {role,model,jobId}=turn;
  let submitted,rounds=0,disposition='reply';
  const ids=new Map(),usage={inputTokens:0,outputTokens:0,costMicros:0};
  const tools=turn.tools.map(({name,inputSchema})=>({
    name,parameters:inputSchema,executionMode:'sequential',
    async execute(id,args) {
      const callId=ids.get(id);
      const {result,blocks}=await exchange('tool',{callId,name,args});
      if(result.ok && result.kind==='draft') submitted=result.draftId;
      if(result.ok && role==='scheduler') {
        if(result.data?.requiresConfirmation || result.data?.decision) disposition='waiting';
        if(['master_advance','master_pause','master_export','master_select'].includes(name)) disposition='terminated';
      }
      emit({type:'tool_result',callId,ok:result.ok});
      return {content:[text(JSON.stringify(result)),...blocks],details:{}};
    }
  }));
  const systemPrompt=turn.messages.filter(m=>m.role==='system').flatMap(m=>m.content).map(b=>b.text).join('\n');
  const messages=turn.messages.filter(m=>m.role!=='system');
  const stream=async(_,context)=>{
    check(++rounds<=32);
    const reply=await exchange('model',{model,systemPrompt,messages:context.messages});
    const calls=reply.content.filter(c=>c.type==='toolCall');
    for(const call of calls) {
      const tool=tools.find(t=>t.name===call.name);
      check(tool && call.id && typeof call.id==='string');
      const before=JSON.stringify(call.arguments);
      check(JSON.stringify(validateToolArguments(tool,call))===before);
      if(!ids.has(call.id)) ids.set(call.id,randomUUID());
    }
    for(const k of Object.keys(usage)) usage[k]+=reply.usage[k];
    emit({type:'usage',...usage});
    const response=new AssistantMessageEventStream();
    const message={role:'assistant',content:reply.content,stopReason:calls.length?'toolUse':'stop',model};
    response.push({type:'done',reason:message.stopReason,message});
    response.end();
    return response;
  };
  const history=await runAgentLoop(messages,{systemPrompt,messages:[],tools},
    {model:{id:model,provider:'host'},convertToLlm:v=>v,toolExecution:'sequential'},()=>{},undefined,stream);
  const last=history.at(-1);
  check(last?.role==='assistant' && last.stopReason==='stop');
  const answer=last.content.filter(c=>c.type==='text').map(c=>c.text).join('');
  if(role==='scheduler') {
    if(answer) emit({type:'text_delta',text:answer});
    return {role,text:answer,disposition};
  }
  if(role==='builder') return submitted ? {role,jobId,outcome:'submitted',draftId:submitted} :
    {role,jobId,outcome:'blocked',reason:answer};
  return JSON.parse(answer);
}

async function selfTest() {
  let calls=0;
  const result=await loop({model:'offline',role:'scheduler',messages:[{role:'user',content:[text('check')]}],
    tools:[{name:'ping',inputSchema:{type:'object',properties:{},additionalProperties:false}}]},(type,p)=>{
    if(type==='tool') {
      check(p.name==='ping' && !calls++);
      return {result:{ok:true},blocks:[]};
    }
    return {usage:{inputTokens:0,outputTokens:0,costMicros:0},content:calls?[text('pong')]:
      [{type:'toolCall',name:'ping',id:'1',arguments:{}}]};
  },()=>{});
  check(calls===1 && result.text==='pong');
}
async function receive(wire) {
  check(typeof wire==='string' && Buffer.byteLength(wire)<=max);
  const frame=JSON.parse(wire);
  if(pending) {
    check(frame.type==='reply' && frame.id===pending.id);
    const {resolve}=pending;
    pending=null;
    resolve(frame.payload);
    return;
  }
  check(!started && frame.type==='run');
  started=true;
  const emit=event=>send({type:'event',event});
  const result=await loop(frame.turn,rpc,emit);
  emit({type:'end',reason:'stop',result});
}
function failed(){send({type:'error'});}
await selfTest();
if(port) port.on('message',e=>receive(e.data).catch(failed));
else process.on('message',m=>receive(m).catch(failed));
send({type:'ready',protocol:1,buildId:__BUILD_ID__,node:process.versions.node,selfTest:true});
