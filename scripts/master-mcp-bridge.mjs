import {randomUUID,randomBytes} from 'node:crypto';
import {createServer,createConnection} from 'node:net';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {MASTER_ACTIONS,digest,guard,matchesDefinition,parseFrame} from './master-schema.mjs';

const entry=fileURLToPath(import.meta.url);
const requireScope=ok=>guard(ok,'SCOPE_DENIED');
const productions={
  part_design:'worker_generate_views',part_views:'worker_generate_views',whole_views:'worker_generate_views',
  assembly:'worker_submit_assembly',clay:'worker_run_clay_script',coloring:'worker_repaint_meshes'
};
const object=v=>v && typeof v==='object' && !Array.isArray(v);
const fields=(o,keys)=>object(o) && Object.keys(o).every(k=>keys.includes(k));
const maxFrame=512*1024;

// A fresh instance owns one process, one handshake and one reply cache. No
// task address, role, local path or credential is taken from JSON-RPC params.
export function createMasterMcpBridge(turn,{pid,invoke,signal,now=Date.now,maxConcurrent=4,maxCalls=64}={}) {
  const {taskId,turnId,epoch,role,job}=turn;
  requireScope(Number.isSafeInteger(pid) && pid>0 && matchesDefinition('uuid',taskId) &&
    matchesDefinition('uuid',turnId) && Number.isSafeInteger(epoch) && epoch>=0);
  const deadline=Date.parse(turn.deadlineAt);
  requireScope(deadline>now() && !signal?.aborted);
  const scope=Object.freeze({pid,taskId,turnId,epoch,role,...(job && {jobId:job.jobId})});
  let names;
  if (role==='scheduler') names=MASTER_ACTIONS.filter(a=>!turn.allowedActions || turn.allowedActions.includes(a)).map(a=>'master_'+a);
  else {
    requireScope(role==='builder' && job?.epoch===epoch && matchesDefinition('uuid',job.jobId) &&
      Object.hasOwn(productions,job.stage) && job.kind==='produce' && (job.stage!=='coloring'||job.localRepaint));
    names=['worker_get_context',productions[job.stage]];
  }
  const tools=turn.tools.map(({name,inputSchema,description})=>{
    requireScope(names.includes(name) && object(inputSchema));
    return {name,inputSchema:structuredClone(inputSchema),...(description && {description})};
  });
  const allowed=new Set(tools.map(t=>t.name));
  requireScope(allowed.size===tools.length && (role!=='builder'||allowed.size===2));
  const controller=new AbortController(), calls=new Map();
  const pending=new Set();
  let phase=0,busy=0,count=0,frames=0,submitted=false;
  const limit=Math.min(64,maxCalls,turn.limits?.maxToolCalls??64);
  const timer=setTimeout(close,Math.min(2147483647,deadline-now()));
  timer.unref();
  signal?.addEventListener('abort',close,{once:true});
  function close() {
    clearTimeout(timer);
    signal?.removeEventListener('abort',close);
    controller.abort();
    for (const reject of pending) reject(Error('MCP lease revoked'));
    pending.clear();
    calls.clear();
  }
  async function receive(sender,frame) {
    requireScope(sender===pid && !controller.signal.aborted && now()<deadline && ++frames<=256);
    const size=typeof frame==='string'||frame instanceof Uint8Array?Buffer.byteLength(frame):Buffer.byteLength(JSON.stringify(frame));
    requireScope(size<=maxFrame);
    const req=parseFrame(frame);
    const {id,method,params={}}=req;
    requireScope(fields(req,['jsonrpc','id','method','params']) && req.jsonrpc==='2.0' && object(params));
    if (method==='notifications/initialized') {
      requireScope(phase===1 && id===undefined);
      phase=2;
      return;
    }
    requireScope(Number.isSafeInteger(id) || typeof id==='string' && id.length>0 && id.length<=128);
    const reply=result=>({jsonrpc:'2.0',id,result});
    if (method==='initialize') {
      requireScope(!phase && ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params.protocolVersion));
      phase=1;
      return reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'morphogem',version:'1'}});
    }
    requireScope(phase===2);
    if (method==='tools/list') return reply({tools:structuredClone(tools)});
    requireScope(method==='tools/call' && fields(params,['name','arguments','_meta']) &&
      allowed.has(params.name) && object(params.arguments??{}));
    const args=params.arguments??{}, key=digest([params.name,args]);
    const old=calls.get(id);
    if (old) {
      requireScope(key===old.key);
      return old.response;
    }
    guard(busy<Math.min(8,maxConcurrent),'BUSY');
    guard(++count<=limit,'BUDGET_EXHAUSTED');
    if (role==='builder' && params.name!=='worker_get_context') {
      requireScope(!submitted);
      submitted=true;
    }
    busy++;
    const callId=randomUUID();
    const response=Promise.resolve().then(async()=>{
      controller.signal.throwIfAborted();
      const {result,blocks=[]}=await new Promise((resolve,reject)=>{
        pending.add(reject);
        Promise.resolve().then(()=>invoke({name:params.name,args,callId},scope,controller.signal))
          .then(resolve,reject).finally(()=>pending.delete(reject));
      });
      requireScope(!controller.signal.aborted && now()<deadline);
      const content=[{type:'text',text:JSON.stringify(result)},...blocks.map(b=>b.type==='image'?
        {type:'image',mimeType:b.mimeType,data:b.data}:{type:'text',text:b.text})];
      const answer=reply({content,isError:!result.ok});
      requireScope(Buffer.byteLength(JSON.stringify(answer))<=34*1024*1024);
      return answer;
    }).finally(()=>busy--);
    calls.set(id,{key,response});
    return response;
  }
  return {receive,close,scope,signal:controller.signal,get initialized(){return phase===2;},get ready(){return phase===2 && !controller.signal.aborted;}};
}

// The CLI launches this file as an ordinary stdio MCP server. Only the
// single-use local pipe capability is inherited. There is no listening TCP port.
export async function privateMcpPipe(tempDir) {
  const address=process.platform==='win32'?'\\\\.\\pipe\\mg-'+randomUUID():path.join(tempDir,'mcp.sock');
  const token=randomBytes(32).toString('hex');
  let bridge,peer,closed=false;
  const server=createServer(socket=>{
    if (!bridge || closed || peer) return socket.destroy();
    peer=socket;
    server.close();
    let pending=Buffer.alloc(0),authenticated=false;
    socket.on('error',close).on('close',close);
    socket.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      let n;
      while ((n=pending.indexOf(10))>=0) {
        if (n>maxFrame) return close();
        const line=pending.subarray(0,n);
        pending=pending.subarray(n+1);
        if (!authenticated) {
          if (!line.equals(Buffer.from(bridge.scope.pid+' '+token))) return close();
          authenticated=true;
          continue;
        }
        bridge.receive(bridge.scope.pid,line).then(answer=>{
          if (!closed && answer && !socket.write(JSON.stringify(answer)+'\n')) socket.pause().once('drain',()=>socket.resume());
        }).catch(close);
      }
      if (pending.length>maxFrame) close();
    });
  });
  server.listen({path:address,readableAll:false,writableAll:false});
  await once(server,'listening');
  function close() {
    if (closed) return;
    closed=true;
    server.close();
    peer?.destroy();
    bridge?.close();
  }
  return {env:{MG_PIPE:address,MG_CAP:token},command:process.execPath,args:[entry,'--stdio'],
    bind(turn,opts) {
      requireScope(!bridge && !closed);
      bridge=createMasterMcpBridge(turn,opts);
      bridge.signal.addEventListener('abort',close,{once:true});
      return bridge;
    },close};
}

if (process.argv[1] && path.resolve(process.argv[1])===entry && process.argv[2]==='--stdio') {
  const {MG_PIPE,MG_CAP}=process.env;
  requireScope(/^[a-f0-9]{64}$/.test(MG_CAP??'') && (process.platform==='win32'?
    /^\\\\\.\\pipe\\mg-[a-f0-9-]{36}$/.test(MG_PIPE):MG_PIPE?.endsWith('/mcp.sock')));
  const socket=createConnection(MG_PIPE);
  socket.on('error',()=>process.exit(1)).on('close',()=>process.exit(0));
  socket.write(process.ppid+' '+MG_CAP+'\n');
  process.stdin.pipe(socket).pipe(process.stdout);
}
