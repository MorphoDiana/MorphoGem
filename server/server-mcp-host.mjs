import http from 'node:http';
import path from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {guard,publicError,parseFrame,matchesDefinition,sha256Hex,buildProviderToolSchemas,
  MASTER_ACTIONS,MAX_FRAME,MASTER_ERROR_CODES} from '../scripts/master-schema.mjs';

const host='127.0.0.1';
const tools=buildProviderToolSchemas();
const auth=ok=>guard(ok,'AUTH_REVOKED');
const localProject=a=>a?.id && a.path && JSON.stringify([a.id,path.resolve(a.path)]);
const failure=e=>({ok:false,error:publicError(e)});
async function frame(req) {
  let size=0;
  const chunks=[];
  for await (const b of req) {
    size+=b.length;
    guard(size<MAX_FRAME);
    chunks.push(b);
  }
  return parseFrame(Buffer.concat(chunks));
}

// Stateless Streamable HTTP. No browser cookies, CORS grant, persistent secrets,
// session recovery or event endpoint. The authority always stays in the host.
export function createMcpHost({active,dispatch,now=Date.now,instanceId=randomUUID()}) {
  const grants=new Map();
  let server=null,port=null,changing=false;
  const endpoint=()=>server?'http://'+host+':'+port+'/mcp':null;
  function revoke(id) {
    const grant=grants.get(id);
    if (!grant) return;
    grants.delete(id);
    grant.controller.abort();
    clearTimeout(grant.timer);
  }
  function revokeAll() { for (const id of grants.keys()) revoke(id); }
  function close() {
    revokeAll();
    server?.close();
    server?.closeIdleConnections();
    server=null;
    port=null;
  }
  function valid(g) {
    return g && server && grants.get(g.info.tokenId)===g && g.until>now() &&
      g.info.instanceId===instanceId && localProject(active())===g.project;
  }
  function status() {
    for (const [id,g] of grants) if (!valid(g)) revoke(id);
    return {ok:true,enabled:!!server,host,port,endpoint:endpoint(),instanceId,tokens:[...grants.values()].map(g=>({...g.info}))};
  }
  async function manage(a) {
    guard(!changing,'BUSY');
    guard(a.host===undefined || a.host===host,'FORBIDDEN');
    switch (a.action) {
      case 'status': break;
      case 'toggle': {
        guard(typeof a.enabled==='boolean');
        if (!a.enabled) close();
        else if (!server) {
          const target=a.port??0;
          guard(Number.isInteger(target) && target>=0 && target<=65535);
          changing=true;
          try {
            const listener=http.createServer(handle);
            listener.requestTimeout=15000;
            listener.headersTimeout=10000;
            await new Promise((resolve,reject)=>{
              listener.once('error',reject);
              listener.listen({host,port:target,exclusive:true},resolve);
            });
            server=listener;
            port=listener.address().port;
          } finally { changing=false; }
        }
        break;
      }
      case 'issue-token': {
        const project=active(),{projectId=project?.id,taskId,label='',ttlSeconds=3600}=a;
        guard(server,'INVALID_STATE');
        guard(localProject(project) && project.id===projectId,'SCOPE_DENIED');
        guard(matchesDefinition('key',projectId) && (taskId==null || matchesDefinition('uuid',taskId)) &&
          typeof label==='string' && label.length<=128 && Number.isSafeInteger(ttlSeconds) && ttlSeconds>0 && ttlSeconds<=2147483);
        const tokenId=randomUUID(),token=randomBytes(32).toString('base64url'),until=now()+ttlSeconds*1000;
        const info={tokenId,instanceId,projectId,taskId:taskId??null,label,expiresAt:new Date(until).toISOString()};
        grants.set(tokenId,{info,project:localProject(project),until,hash:sha256Hex(token),controller:new AbortController(),
          timer:setTimeout(()=>revoke(tokenId),ttlSeconds*1000).unref(),seen:new Set(),turnId:randomUUID()});
        const config={mcpServers:{'morphogem-mcp':{type:'http',url:endpoint(),headers:{Authorization:'Bearer '+token}}}};
        return {...status(),...info,token,mcpConfigJson:JSON.stringify(config,null,2)};
      }
      case 'revoke-token': guard(grants.has(a.tokenId),'NOT_FOUND');revoke(a.tokenId);break;
      case 'revoke-all': revokeAll();break;
      default: guard(false);
    }
    return status();
  }

  async function invoke(g,request) {
    const checkAuthorization=()=>auth(valid(g));
    checkAuthorization();
    const rpc=request.jsonrpc==='2.0',id=request.id;
    if (rpc) {
      if (request.method==='notifications/initialized') return null;
      guard(Number.isSafeInteger(id) || typeof id==='string' && id.length<=200);
      if (request.method==='initialize') return {jsonrpc:'2.0',id,result:{
        protocolVersion:['2025-03-26','2025-06-18','2025-11-25'].includes(request.params?.protocolVersion)?
          request.params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'morphogem-mcp',version:'1.0.0'}}};
      if (request.method==='ping') return {jsonrpc:'2.0',id,result:{}};
      if (request.method==='tools/list') return {jsonrpc:'2.0',id,result:{tools}};
      guard(request.method==='tools/call','FORBIDDEN');
    }
    const params=rpc?request.params:request;
    const name=params?.name;
    guard(typeof name==='string' && tools.some(t=>t.name===name),'FORBIDDEN');
    const action=name.slice(7);
    guard(MASTER_ACTIONS.includes(action),'FORBIDDEN');
    const {instanceId:claimed,projectId,taskId,...args}=params.arguments??{};
    for (const context of [request,params,{instanceId:claimed,projectId,taskId}]) {
      guard((context.instanceId===undefined || context.instanceId===instanceId) &&
        (context.projectId===undefined || context.projectId===g.info.projectId) &&
        (!g.info.taskId || context.taskId===undefined || context.taskId===g.info.taskId),'SCOPE_DENIED');
    }
    if (rpc) {
      guard(!g.seen.has(id),'IDEMPOTENCY_CONFLICT');
      g.seen.add(id);
    }
    const result=await dispatch({projectId:g.info.projectId,taskId:g.info.taskId??taskId??params.taskId??request.taskId,
      turnId:g.turnId,action,args,checkAuthorization,signal:g.controller.signal});
    checkAuthorization();
    if (result.ok && ['advance','pause','verify'].includes(action)) g.turnId=randomUUID();
    return rpc?{jsonrpc:'2.0',id,result:{isError:!result.ok,structuredContent:result,
      content:[{type:'text',text:JSON.stringify(result)}]}}:result;
  }
  async function handle(req,res) {
    const send=(code,data)=>{
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(data===null?'':JSON.stringify(data));
    };
    let g,request;
    const cancel=()=>send(401,failure({code:'AUTH_REVOKED'}));
    try {
      guard(req.socket.remoteAddress===host && req.headers.host===host+':'+port &&
        !req.headers.origin && !req.headers['sec-fetch-site'],'FORBIDDEN');
      guard(req.url==='/mcp' && req.method==='POST' && /^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''));
      const bearer=/^Bearer ([\w-]{43})$/.exec(req.headers.authorization??'');
      auth(bearer);
      const hash=sha256Hex(bearer[1]);
      g=[...grants.values()].find(x=>x.hash===hash);
      auth(valid(g));
      g.controller.signal.addEventListener('abort',cancel,{once:true});
      request=await frame(req);
      const answer=await invoke(g,request);
      auth(valid(g));
      send(answer===null?202:200,answer);
    } catch (e) {
      if (g && !valid(g)) return cancel();
      const err=failure(e);
      const code=MASTER_ERROR_CODES[err.error.code].http??400;
      send(code,request?.jsonrpc==='2.0'?{jsonrpc:'2.0',id:request.id??null,
        error:{code:-32600,message:err.error.code,data:err.error}}:err);
    } finally { g?.controller.signal.removeEventListener('abort',cancel); }
  }
  return {manage,status,close};
}
