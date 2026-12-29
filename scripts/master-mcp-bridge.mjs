import {randomUUID,randomBytes,timingSafeEqual} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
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

// agy adds toolSummary to eager calls. Only extend the schema sent to MCP clients.
function addToolSummary(node,nested=true) {
  if (!node || typeof node!=='object') return;
  if (node.additionalProperties===false && object(node.properties) && !Object.hasOwn(node.properties,'toolSummary'))
    node.properties.toolSummary={type:'string',maxLength:240};
  if (nested) for (const child of Object.values(node)) addToolSummary(child);
}
function declaresToolSummary(schema) {
  return Object.hasOwn(schema.properties??{},'toolSummary') ||
    ['oneOf','anyOf','allOf'].some(key=>schema[key]?.some(declaresToolSummary));
}

// Older bridge schemas offered summaries on every closed worker object.
// Remove only that metadata, never a declared field or arbitrary extra keys.
function stripSummary(args,properties) {
  if (Object.hasOwn(args,'toolSummary')) {
    guard(typeof args.toolSummary==='string' && Array.from(args.toolSummary).length<=240);
    delete args.toolSummary;
  }
  if (!properties) return;
  for (const [key,schema] of Object.entries(properties)) {
    if (!Object.hasOwn(args,key)) continue;
    const child=schema.type==='array'?schema.items:schema;
    if (child?.additionalProperties!==false || !object(child.properties) || declaresToolSummary(child)) continue;
    const values=schema.type==='array'?args[key]:[args[key]];
    if (Array.isArray(values)) for (const value of values) if (object(value)) stripSummary(value,child.properties);
  }
}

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
  const clientSummaries=new Map();
  const tools=turn.tools.map(({name,inputSchema,description})=>{
    requireScope(names.includes(name) && object(inputSchema));
    const exposed=structuredClone(inputSchema);
    if (!declaresToolSummary(inputSchema)) clientSummaries.set(name,role==='builder'?exposed.properties:null);
    addToolSummary(exposed,role!=='builder');
    // The client has no direct workspace access. Mutations are proposals
    // subject to the host's role, job, budget and approval checks.
    return {name,inputSchema:exposed,...(description && {description}),
      annotations:{
        readOnlyHint:['master_status','master_inspect','worker_get_context'].includes(name),
        destructiveHint:false,
        openWorldHint:['master_advance','master_export','worker_generate_views'].includes(name)
      }};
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
    if (method==='notifications/cancelled' && id===undefined) return;
    if (method==='notifications/initialized') {
      requireScope(phase===1 && id===undefined);
      phase=2;
      return;
    }
    requireScope(Number.isSafeInteger(id) || typeof id==='string' && id.length>0 && id.length<=128);
    // Discovery-capable clients retry initialize on this same connection.
    if (method==='server/discover') return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}};
    const reply=result=>({jsonrpc:'2.0',id,result});
    if (method==='initialize') {
      requireScope(!phase && ['2024-11-05','2025-03-26','2025-06-18','2025-11-25','2026-07-28'].includes(params.protocolVersion));
      phase=1;
      return reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'morphogem',version:'1'}});
    }
    requireScope(phase===2);
    if (method==='tools/list') return reply({tools:structuredClone(tools)});
    requireScope(method==='tools/call' && fields(params,['name','arguments','_meta']) &&
      allowed.has(params.name) && object(params.arguments??{}));
    const args=params.arguments??{};
    if (clientSummaries.has(params.name)) stripSummary(args,clientSummaries.get(params.name));
    const key=digest([params.name,args]);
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
      const {result,blocks=[],rejectedBeforeSubmit}=await new Promise((resolve,reject)=>{
        pending.add(reject);
        Promise.resolve().then(()=>invoke({name:params.name,args,callId},scope,controller.signal))
          .then(resolve,reject).finally(()=>pending.delete(reject));
      });
      requireScope(!controller.signal.aborted && now()<deadline);
      // The host alone can confirm validation failed before production.
      // Keep the single-submit lock for any provider failure or unknown result.
      if (role==='builder' && params.name==='worker_generate_views' && rejectedBeforeSubmit===true &&
          result.ok===false && result.error?.code==='INVALID_REQUEST') submitted=false;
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

// npm wrappers and agy's language server can sit between the pinned client
// and stdio. Check the live parent chain before mapping it to the lease PID.
async function belongsToClient(pid,client) {
  if (pid===client) return true;
  const win=process.platform==='win32';
  const exe=win?path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'):'/bin/ps';
  const args=win?['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; $c=[System.Diagnostics.PerformanceCounterCategory]::new('Process').ReadCategory(); "+
    "foreach($p in $c['ID Process'].Values){if($p.RawValue){'{0} {1}' -f $p.RawValue,$c['Creating Process ID'][$p.InstanceName].RawValue}}"]:
    ['-A','-o','pid=,ppid='];
  const {stdout}=await promisify(execFile)(exe,args,{windowsHide:true,timeout:10000});
  const parents=new Map(stdout.trim().split(/\r?\n/).map(row=>row.trim().split(/\s+/).map(Number)));
  for (let i=0;i<32 && pid>0;i++) {
    pid=parents.get(pid);
    if (pid===client) return true;
  }
  return false;
}

// The CLI launches this file as an ordinary stdio MCP server. Only the
// single-use local pipe capability is inherited. There is no listening TCP port.
export async function privateMcpPipe(tempDir) {
  const address=process.platform==='win32'?'\\\\.\\pipe\\mg-'+randomUUID():path.join(tempDir,'mcp.sock');
  const token=randomBytes(32).toString('hex');
  let bridge,peer,closed=false,authenticated=false,clientInitialized=false,clientCalls=0;
  const server=createServer(socket=>{
    if (!bridge || closed || peer) return socket.destroy();
    peer=socket;
    server.close();
    let pending=Buffer.alloc(0);
    socket.on('error',close).on('close',close);
    // Pause only for the asynchronous parent check. After authentication
    // receive advances the handshake synchronously and limits in-flight calls.
    socket.on('data',chunk=>{
      consume(chunk).catch(close);
    });
    async function dispatch(line) {
      const answer=await bridge.receive(bridge.scope.pid,line);
      if (closed || !answer) return;
      if (!socket.write(JSON.stringify(answer)+'\n')) {
        socket.pause();
        await once(socket,'drain',{signal:bridge.signal});
        if (!closed) socket.resume();
      }
      // Only responses sent on this authenticated socket are client evidence.
      if (answer.result?.serverInfo) clientInitialized=true;
      if (clientInitialized && answer.result?.content && !answer.result.isError) clientCalls++;
    }
    async function consume(chunk) {
      if (closed) return;
      pending=Buffer.concat([pending,chunk]);
      let n;
      while ((n=pending.indexOf(10))>=0) {
        if (n>maxFrame) return close();
        const line=pending.subarray(0,n);
        pending=pending.subarray(n+1);
        if (!authenticated) {
          const match=/^([1-9]\d{0,9}) ([a-f0-9]{64})$/.exec(line.toString('utf8'));
          if (!match || !timingSafeEqual(Buffer.from(match[2]),Buffer.from(token))) return close();
          socket.pause();
          if (!await belongsToClient(Number(match[1]),bridge.scope.pid) || closed) return close();
          authenticated=true;
          socket.resume();
          continue;
        }
        dispatch(line).catch(close);
      }
      if (pending.length>maxFrame) close();
    }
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
  return {env:{MG_PIPE:address,MG_CAP:token,...(process.versions.electron && {ELECTRON_RUN_AS_NODE:'1'})},
    command:process.execPath,args:[entry,'--stdio'],
    get clientInitialized(){return authenticated && clientInitialized && bridge.initialized;},
    get clientCalls(){return clientCalls;},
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
