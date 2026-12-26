import {randomUUID,randomInt} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {fork,spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {workerInvocation} from './scripts/agent-worker-cli.mjs';
import {cliCapability,subscriptionClient,subscriptionEnvironment} from './server-agent-config.mjs';
import {privateMcpPipe} from './scripts/master-mcp-bridge.mjs';
import {bindProvider,aiKeys} from './server-ai-keys.mjs';
import {encodeRgbaPng} from './scripts/mask-and-ratio-guides.mjs';
import {buildProviderToolSchemas,MASTER_CANONICAL_SCHEMA,digest, guard, MASTER_ERROR_CODES, matchesDefinition, parseFrame, sha256Hex} from './scripts/master-schema.mjs';

const uuid = v=>matchesDefinition('uuid',v);
const text = v=>typeof v==='string';
const record = v=>v && typeof v==='object' && !Array.isArray(v);
const count = v=>Number.isSafeInteger(v) && v>=0;
const exact = (v,fields)=>record(v) && Object.keys(v).length===fields.length && fields.every(k=>Object.hasOwn(v,k));
const check = ok=>guard(ok,'RUNTIME_INCOMPATIBLE');
const roles=['scheduler','builder','audit','blind_audit'];
const views=['front','left','right','back','top','bottom','iso','design'];
const list = (v,allowed,max=allowed.length)=>Array.isArray(v) && v.length>0 && v.length<=max &&
  new Set(v).size===v.length && v.every(x=>allowed.includes(x));
const productionTool = {
  whole_views:'worker_generate_views',part_design:'worker_generate_views',part_views:'worker_generate_views',
  clay:'worker_run_clay_script',coloring:'worker_repaint_meshes',assembly:'worker_submit_assembly',
};

export function validateWorkerCall(job,name,a) {
  guard(record(a));
  if (name==='worker_get_context') {
    guard(exact(a,[]) || exact(a,['include']) && list(a.include,['references','previous','repair','meshes']));
    return;
  }
  guard(Object.hasOwn(productionTool,job.stage) && name===productionTool[job.stage] && job.kind!=='audit_only' && job.kind!=='mirror','SCOPE_DENIED');
  if (name==='worker_generate_views') {
    const required=job.roles || (job.stage==='part_design' ? ['design'] : views.slice(0,4));
    if(job.stage==='part_views') guard(views.slice(0,4).every(r=>required.includes(r)));
    const allowed=job.stage==='part_design' ? ['design'] : views.slice(0,job.stage==='whole_views'?6:7);
    guard(exact(a,['kind','brief','roles']) && a.kind===job.stage && matchesDefinition('message',a.brief) &&
      a.brief.trim() && list(a.roles,allowed) && a.roles.length===required.length && required.every(r=>a.roles.includes(r)));
  } else if (name==='worker_run_clay_script') {
    guard(exact(a,['script']) && text(a.script) && a.script.trim() && Buffer.byteLength(a.script)<=256*1024);
  } else if (name==='worker_repaint_meshes') {
    guard(job.localRepaint===true && list(a.meshNames,job.meshNames || [],128) && a.meshNames.every(n=>text(n)&&n.trim()&&!n.includes(',')) &&
      (exact(a,['meshNames']) || exact(a,['meshNames','views']) && list(a.views,job.roles || [])));
  } else {
    guard(exact(a,['parts']) && Array.isArray(a.parts) && a.parts.length===job.components?.length &&
      list(a.parts.map(p=>p?.partId),job.components.map(p=>p.partId),64) &&
      a.parts.every(p=>exact(p,['partId','placement']) && matchesDefinition('part',p.partId) && matchesDefinition('placement',p.placement)));
  }
}

function validateResult(role,r,job,draft) {
  check(r?.role===role);
  if (role==='scheduler') {
    check(exact(r,['role','text','disposition']) && text(r.text) && ['reply','waiting','terminated'].includes(r.disposition));
  } else if (role==='builder') {
    check(uuid(r.jobId) && r.jobId===job?.jobId && (r.outcome==='submitted'
      ? exact(r,['role','jobId','outcome','draftId']) && uuid(draft) && r.draftId===draft
      : r.outcome==='blocked' && !draft && exact(r,['role','jobId','outcome','reason']) && text(r.reason)));
  } else {
    check(text(r.summary) && Array.isArray(r.defects) && r.defects.every(d=>exact(d,['severity','area','issue','fix']) &&
      ['minor','major'].includes(d.severity) && [d.area,d.issue,d.fix].every(text)));
    if (role==='audit') check(exact(r,['role','summary','defects','recommendation']) && ['review','repair','accept'].includes(r.recommendation));
    else check(exact(r,['role','proof','rubric','defects','summary']) && text(r.proof) &&
      record(r.rubric) && Object.keys(r.rubric).length>0 && Object.values(r.rubric).every(Number.isFinite));
  }
}

const MiB=1024*1024;
const mimes=['image/png','image/jpeg','image/webp'];
export function imageInfo(bytes) {
  const b=Buffer.from(bytes);
  guard(b.length>=12 && b.length<=8*MiB);
  let mime,width,height;
  if (b.toString('hex',0,8)==='89504e470d0a1a0a') {
    guard(b.length>=33 && b.readUInt32BE(8)===13 && b.toString('ascii',12,16)==='IHDR');
    mime=mimes[0]; width=b.readUInt32BE(16); height=b.readUInt32BE(20);
  } else if (b.readUInt16BE(0)===0xffd8) {
    mime=mimes[1];
    for (let i=2;i+4<=b.length;) {
      guard(b[i++]===255);
      while (b[i]===255) i++;
      const marker=b[i++];
      guard(i+2<=b.length && marker!==0xda && marker!==0xd9);
      const size=b.readUInt16BE(i);
      guard(size>=2 && i+size<=b.length);
      if (marker>=0xc0 && marker<=0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
        guard(size>=8);
        height=b.readUInt16BE(i+3); width=b.readUInt16BE(i+5);
        break;
      }
      i+=size;
    }
  } else {
    guard(b.length>=25 && b.toString('ascii',0,4)==='RIFF' && b.readUInt32LE(4)+8===b.length &&
      b.toString('ascii',8,12)==='WEBP' && b.readUInt32LE(16)+20<=b.length);
    mime=mimes[2];
    const chunk=b.toString('ascii',12,16);
    if (chunk==='VP8L') {
      guard(b[20]===47);
      const bits=b.readUInt32LE(21);
      width=(bits&16383)+1; height=((bits>>>14)&16383)+1;
    } else if (chunk==='VP8X') {
      guard(b.length>=30);
      width=b.readUIntLE(24,3)+1; height=b.readUIntLE(27,3)+1;
    } else {
      guard(chunk==='VP8 ' && b.length>=30 && b.toString('hex',23,26)==='9d012a');
      width=b.readUInt16LE(26)&16383; height=b.readUInt16LE(28)&16383;
    }
  }
  guard(width>0 && height>0 && width*height<=16000000);
  return {mime,width,height,sha256:sha256Hex(b)};
}
export function parseImageBlock(block) {
  guard(exact(block,['type','mimeType','data','sha256']) && block.type==='image' && text(block.data) &&
    block.data.length<=Math.ceil(8*MiB/3)*4 && !block.data.startsWith('data:'));
  const bytes=Buffer.from(block.data,'base64');
  const info=imageInfo(bytes);
  guard(bytes.toString('base64')===block.data && info.mime===block.mimeType && info.sha256===block.sha256);
  return bytes;
}
function quota(caps={}) {
  let bytes=0,images=0;
  const maxImages=Math.min(8,caps.maxImages ?? 8), maxBytes=Math.min(24*MiB,caps.maxBytes ?? 24*MiB);
  return {
    use(n,mime) {
      guard(images<maxImages && bytes+n<=maxBytes && (caps.mimeTypes ?? mimes).includes(mime),'BUDGET_EXHAUSTED');
      bytes+=n; images++;
    },
    remaining:()=>({images:maxImages-images,bytes:maxBytes-bytes}),
  };
}

// Repack raster chunks without auxiliary text, location, or embedded thumbnails.
// The host can substitute its native pixel decoder/encoder at the same boundary.
function stripMetadata(bytes,mime) {
  if (mime==='image/jpeg') {
    const keep=[bytes.subarray(0,2)];
    let i=2;
    while (i+4<=bytes.length) {
      const from=i;
      guard(bytes[i++]===255);
      while (bytes[i]===255) i++;
      const marker=bytes[i++];
      if (marker===0xda || marker===0xd9) { i=from; break; }
      guard(i+2<=bytes.length);
      const n=bytes.readUInt16BE(i);
      guard(n>=2 && i+n<=bytes.length);
      i+=n;
      if (marker!==0xfe && (marker<0xe0 || marker>0xef || marker===0xee)) keep.push(bytes.subarray(from,i));
    }
    return Buffer.concat([...keep,bytes.subarray(i)]);
  }
  const png=mime==='image/png';
  let offset=png?8:12;
  const keep=[bytes.subarray(0,offset)];
  while (offset<bytes.length) {
    guard(offset+8<=bytes.length);
    const n=png ? bytes.readUInt32BE(offset) : bytes.readUInt32LE(offset+4);
    const end=offset+n+(png?12:8+(n%2));
    guard(end<=bytes.length);
    const start=offset+(png?4:0),tag=bytes.toString('ascii',start,start+4);
    if (png ? /^[A-Z]/.test(tag) || tag==='tRNS' : !['EXIF','XMP ','ICCP'].includes(tag)) {
      if (tag==='VP8X') bytes[offset+8]&=~0x2c;
      keep.push(bytes.subarray(offset,end));
    }
    offset=end;
  }
  const result=Buffer.concat(keep);
  if (!png) result.writeUInt32LE(result.length-8,4);
  return result;
}
export function createPreviewStore({now=Date.now,uuid=randomUUID,ttl=60000,sanitize=stripMetadata}={}) {
  const table=new Map();
  function issue(scope,objectId,bytes,sha256) {
    guard(matchesDefinition('uuid',scope.inputVersion) && roles.includes(scope.role) &&
      count(scope.epoch) && matchesDefinition('key',objectId));
    const info=imageInfo(bytes);
    guard(sha256===undefined || info.sha256===sha256,'ARTIFACT_CORRUPT');
    const data=Buffer.from(sanitize(Buffer.from(bytes),info.mime));
    const preview={...imageInfo(data),blobId:uuid(),expiresAt:new Date(now()+ttl).toISOString()};
    for (const [key,row] of table) if (row.until<=now()) table.delete(key);
    while (table.size>=64) table.delete(table.keys().next().value);
    table.set(preview.blobId,{key:digest({scope,objectId,preview}),data,scope:{...scope},
      mime:preview.mime,until:Date.parse(preview.expiresAt)});
    return preview;
  }
  function resolve(scope,objectId,preview) {
    const row=table.get(preview.blobId);
    guard(row && row.key===digest({scope,objectId,preview}) && Date.parse(preview.expiresAt)>now(),'SCOPE_DENIED');
    return {type:'image',mimeType:preview.mime,data:row.data.toString('base64'),sha256:preview.sha256};
  }
  function readForUi({projectId,taskId,epoch,inputVersion},blobId) {
    const row=table.get(blobId);
    guard(row && row.until>now(),'NOT_FOUND');
    const s=row.scope;
    guard(s.ui===true && s.projectId===projectId && s.taskId===taskId && s.epoch===epoch &&
      s.inputVersion===inputVersion,'SCOPE_DENIED');
    return {mime:row.mime,bytes:Buffer.from(row.data)};
  }
  return {issue,resolve,readForUi,revoke:()=>table.clear()};
}

export function createInputTurn(inputs,scope,{vision={},rulerEnabled=true,autoInject=true,store=createPreviewStore()}={}) {
  const budget=quota(vision), blocks=[],injected=new Set();
  const rows=inputs.map(({bytes,...row})=>{
    const info=imageInfo(bytes);
    guard(row.sha256===undefined || row.sha256===info.sha256,'ARTIFACT_CORRUPT');
    return {inputId:row.inputId,role:row.role,primary:!!row.primary,label:row.label || '',summary:row.summary || '',
      ...(row.view && {view:row.view}),width:info.width,height:info.height,sha256:info.sha256,injected:false};
  });
  guard(new Set(rows.map(x=>x.inputId)).size===rows.length);
  function inspect(inputId) {
    const i=rows.findIndex(x=>x.inputId===inputId);
    guard(i!==-1,'NOT_FOUND');
    guard(vision.tested!==false && vision.input!=='none','VISION_REQUIRED');
    const input=rows[i],preview=store.issue(scope,inputId,inputs[i].bytes,input.sha256);
    const block=store.resolve(scope,inputId,preview);
    budget.use(parseImageBlock(block).length,preview.mime);
    injected.add(inputId);
    input.injected=true;
    return {input:{...input},preview,block};
  }
  const sources=rows.filter(r=>r.role==='source_image');
  const primary=sources.find(r=>r.primary) || sources[0];
  const ruler=rulerEnabled && rows.find(r=>r.role==='proportion_ruler_guide');
  for (const row of autoInject ? [primary,ruler] : []) {
    if (!row) continue;
    try { blocks.push(inspect(row.inputId).block); }
    catch (e) { if (!['BUDGET_EXHAUSTED','VISION_REQUIRED'].includes(e.code)) throw e; }
  }
  return {inputs:rows,blocks,inspect,injected,remaining:budget.remaining,revoke:store.revoke,
    missingCritical:()=>[primary,ruler].some(row=>row && !row.injected)};
}

export function createAgentRuntime(profile,transport) {
  let active,closed=false;
  const submissions=new Set(), builderCalls=new Map();
  async function capabilities(signal) {
    signal?.throwIfAborted();
    const c=await transport.capabilities(signal);
    check(c.protocol===1 && ['api','cli'].includes(c.track) && text(c.model) &&
      (!profile.model || c.model===profile.model) && (!profile.track || c.track===profile.track));
    return c;
  }
  async function respond(turnId,callId,result,blocks=[]) {
    const call=active?.calls.get(callId);
    check(active?.turn.turnId===turnId && !active.controller.signal.aborted && call && !call.reply && typeof result.ok==='boolean');
    if (call.production && result.ok) {
      check(result.kind==='draft' && uuid(result.draftId));
      active.draft=result.draftId;
    }
    for (const b of blocks) active.validate(b);
    call.reply=structuredClone([result,blocks]);
    await transport.respond(turnId,callId,result,blocks);
  }
  async function cancel(turnId,reason='user') {
    const a=active;
    if (!a || a.turn.turnId!==turnId) return;
    if (a.cancelling) return a.cancelling;
    a.controller.abort(reason);
    a.cancelling=Promise.resolve().then(async ()=>{
      let timer;
      try {
        await Promise.race([transport.cancel?.(turnId,reason),new Promise(resolve=>{
          timer=setTimeout(()=>resolve(transport.kill?.()),3000);
        })]);
      } finally { clearTimeout(timer); }
    });
    return a.cancelling;
  }
  async function* run(turn,signal) {
    guard(!active && !closed,'BUSY');
    signal?.throwIfAborted();
    check(uuid(turn.turnId) && uuid(turn.taskId) && count(turn.epoch) && roles.includes(turn.role) &&
      Array.isArray(turn.tools) && (!profile.role || profile.role===turn.role));
    const {role,turnId,epoch}=turn, job=turn.job ?? profile.job;
    const audit=role==='audit' || role==='blind_audit';
    if (audit) check(turn.tools.length===0);
    if(role==='scheduler') check(turn.tools.every(t=>!t.name.startsWith('worker_')));
    if(role==='builder' && profile.job) check(digest(job)===digest(profile.job));
    if (role==='builder') check(uuid(job?.jobId) && job.epoch===epoch && matchesDefinition('hash',job.baseDigest) &&
      turn.tools.every(t=>t.name==='worker_get_context' || t.name===productionTool[job.stage]));
    const controller=new AbortController(), calls=new Map();
    const a=active={turn,calls,controller};
    const abort=()=>void cancel(turnId,'user').catch(()=>{});
    signal?.addEventListener('abort',abort,{once:true});
    let timer,index=0,terminal,usage=[0,0,0];
    try {
      if (turn.deadlineAt) {
        const time=Date.parse(turn.deadlineAt)-Date.now();
        guard(time>0,'TIMEOUT');
        timer=setTimeout(()=>void cancel(turnId,'deadline').catch(()=>{}),Math.min(time,2147483647));
      }
      const c=await capabilities(controller.signal);
      if (role==='scheduler') check(c.tools);
      const budget=quota(c.vision);
      a.validate=b=>{
        if (b.type==='text') return check(exact(b,['type','text']) && text(b.text));
        guard(c.vision.tested && c.vision.input!=='none','VISION_REQUIRED');
        budget.use(parseImageBlock(b).length,b.mimeType);
      };
      for (const m of turn.messages || []) for (const b of m.content) a.validate(b);
      for await (const raw of transport.run(turn,controller.signal)) {
        controller.signal.throwIfAborted();
        const e=parseFrame(raw);
        check(!terminal && e.turnId===turnId && e.epoch===epoch && e.index===index++ && (e.type==='start')===(e.index===0));
        const fields=(...keys)=>exact(e,['turnId','epoch','index','type',...keys]);
        if (e.type==='start') check(fields('model') && e.model===c.model);
        else if (e.type==='text_delta') check(fields('text') && text(e.text));
        else if (e.type==='tool_call') {
          check(!audit && fields('callId','name','args') && uuid(e.callId) && record(e.args) &&
            turn.tools.some(t=>t.name===e.name));
          const key=digest([e.name,e.args]), cached=calls.get(e.callId) || (job && builderCalls.get(job.jobId+e.callId));
          if (cached) {
            check(cached.key===key && cached.reply);
            if (cached.production && cached.reply[0].ok) a.draft=cached.reply[0].draftId;
            calls.set(e.callId,cached);
            await transport.respond(turnId,e.callId,...cached.reply);
            continue;
          }
          const production=role==='builder' && e.name!=='worker_get_context';
          if (role==='builder') validateWorkerCall(job,e.name,e.args);
          if (production) {
            guard(!submissions.has(job.jobId),'INVALID_STATE');
            submissions.add(job.jobId);
          }
          const call={key,production};
          calls.set(e.callId,call);
          if (job) builderCalls.set(job.jobId+e.callId,call);
        } else if (e.type==='tool_result') {
          const call=calls.get(e.callId);
          check(fields('callId','ok') && call?.reply && e.ok===call.reply[0].ok);
          if (call.done) continue;
          call.done=true;
        } else if (e.type==='usage') {
          const values=[e.inputTokens,e.outputTokens,e.costMicros];
          check(fields('inputTokens','outputTokens','costMicros') && values.every((v,i)=>count(v) && v>=usage[i]));
          usage=values;
        } else if (e.type==='end' || e.type==='error') {
          if (e.type==='error') check(fields('code','retryable') && Object.hasOwn(MASTER_ERROR_CODES,e.code) &&
            typeof e.retryable==='boolean' && (!e.retryable || MASTER_ERROR_CODES[e.code].retryable));
          else if (e.reason==='stop') {
            check(fields('reason','result') && [...calls.values()].every(x=>x.done));
            validateResult(role,e.result,job,a.draft);
          } else check(fields('reason') && ['tool_limit','cancelled','timeout'].includes(e.reason));
          terminal=e;
          continue;
        } else check(false);
        yield e;
      }
      controller.signal.throwIfAborted();
      check(terminal);
      yield terminal;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if (active===a) active=null;
    }
  }
  return {capabilities,run,respond,cancel,async close() {
    if (closed) return;
    closed=true;
    if (active) await cancel(active.turn.turnId,'lease_lost');
    await transport.close?.();
    builderCalls.clear(); submissions.clear();
  }};
}

// Script entries are event arrays or async generators. Explicit fields override defaults
// so a fixture can also supply corrupt indexes, epochs, or terminal events.
export function createMockAgentRuntime(scriptedTurns,overrides={}) {
  const queue=[...scriptedTurns],responses=[],turns=[];
  const caps={protocol:1,track:'api',model:'mock',tools:true,streaming:true,cancellation:'cooperative',
    vision:{declared:true,tested:true,input:'blocks',mimeTypes:mimes,maxBytes:24*MiB,maxImages:8,probeId:null},...overrides};
  const runtime=createAgentRuntime({},{
    capabilities:async()=>caps,
    async *run(turn,signal) {
      turns.push(turn);
      const script=queue.shift();
      guard(script,'PROVIDER_UNAVAILABLE');
      const stream=typeof script==='function' ? await script(turn,responses,signal) : script;
      let index=0;
      for await (const event of stream) {
        signal.throwIfAborted();
        yield {turnId:turn.turnId,epoch:turn.epoch,index:index++,...(event.type==='start' && {model:caps.model}),...event};
      }
    },
    async respond(turnId,callId,result,blocks) { responses.push({turnId,callId,result,blocks}); },
  });
  return Object.assign(runtime,{turns,responses});
}

// The digest lives in app-core so swapping both external resources fails closed.
const runtimeManifest='75a41674f229f792ba36f9682feb969c67b32312fd4604412aa75e0517d4b1b9';
const resources=fileURLToPath(new URL('./resources/agent-runtime/',import.meta.url));
function compatible(version) {
  check(/^\d+\.\d+\.\d+$/.test(version));
  const [major,minor]=version.split('.').map(Number);
  check(major>22 || (major===22 && minor>=19));
}
export async function verifyPiRuntime(directory=resources,node=process.versions.node) {
  compatible(node);
  try {
    const entry=path.resolve(directory,'runtime-pi.bundle.mjs');
    const raw=await fs.readFile(path.resolve(directory,'manifest.json'));
    check(sha256Hex(raw)===runtimeManifest);
    const m=JSON.parse(raw);
    check(m.protocol===1 && m.minNodeVersion==='22.19.0' && (await fs.lstat(entry)).isFile() &&
      sha256Hex(await fs.readFile(entry))===m.bundleSha256);
    return {entry,buildId:m.buildId};
  } catch { check(false); }
}

function createPiHost(directory,launch) {
  const children=new Set();
  async function open() {
    const {entry,buildId}=await verifyPiRuntime(directory);
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'mg-pi-'));
    const env={TEMP:cwd,TMP:cwd,TMPDIR:cwd,HOME:cwd,USERPROFILE:cwd,APPDATA:cwd,LOCALAPPDATA:cwd};
    for(const k of ['SystemRoot','SystemDrive','WINDIR','LANG']) if(process.env[k]) env[k]=process.env[k];
    let child,closed=false,notify;
    const messages=[];
    function fail() {closed=true;notify?.();}
    async function next() {
      if(!messages.length && !closed) await new Promise(r=>{notify=r;});
      check(!closed && messages.length);
      return JSON.parse(messages.shift());
    }
    function send(frame) {
      const data=JSON.stringify(frame);
      check(!closed && Buffer.byteLength(data)<=36*MiB);
      if(child.postMessage) child.postMessage(data);
      else child.send(data,err=>{if(err) fail();});
    }
    let exit,closing;
    const close=()=>closing??=(async()=>{
      fail();
      child?.kill();
      await exit;
      children.delete(close);
      await fs.rm(cwd,{recursive:true,force:true,maxRetries:3});
    })();
    const timer=setTimeout(fail,12000);
    try {
      child=launch(entry,{cwd,env,execArgv:[]});
      children.add(close);
      child.stdout?.resume();
      child.stderr?.resume();
      exit=new Promise(resolve=>{
        child.once('exit',()=>{fail();resolve();});
        child.once('error',()=>{fail();resolve();});
      });
      child.on('message',wire=>{
        if(!text(wire) || Buffer.byteLength(wire)>36*MiB || messages.length>=32) return fail();
        messages.push(wire);
        notify?.();
      });
      const hello=await next();
      compatible(hello.node);
      check(hello.type==='ready' && hello.buildId===buildId && hello.protocol===1 && hello.selfTest===true);
      return {send,next,close,buildId,node:hello.node};
    } catch {await close();check(false);}
    finally {clearTimeout(timer);}
  }
  return {open,async selfTest(){
    const p=await open();
    await p.close();
    return {buildId:p.buildId,node:p.node};
  },close:()=>Promise.all([...children].map(stop=>stop()))};
}
let desktopHost;
export function installPiHost(directory,launch) {
  check(process.versions.electron && !desktopHost);
  return desktopHost=createPiHost(directory,launch);
}
// Explicit test seam only. A failed desktop handshake never selects Node.
export function createNodeTestHost(directory=resources) {
  check(!process.versions.electron);
  return createPiHost(directory,(entry,opts)=>fork(entry,[],{...opts,silent:true,windowsHide:true,execPath:process.execPath}));
}

const probes=new Map();
const probeKey=(p,build)=>digest([p.fingerprint,build]);
function challenge() {
  const colors=[[245,24,24],[20,174,42],[25,65,240],[255,222,0]];
  const pixels=Buffer.alloc(480*80*4,255);
  let answer='';
  for(let i=0;i<6;i++) {
    const c=randomInt(4);
    answer+='RGBY'[c];
    for(let y=7;y<73;y++) for(let x=7;x<73;x++) pixels.set(colors[c],4*(480*y+i*80+x));
  }
  const png=Buffer.from(encodeRgbaPng(480,80,pixels));
  return {answer,block:{type:'image',data:png.toString('base64'),mimeType:'image/png',sha256:sha256Hex(png)}};
}
export async function visionProbe({providerId,track='api',model='',cliId}={},options={}) {
  guard(['cli','api'].includes(track) && text(model) && model.length<=256);
  const result={ok:true,dialogue:false,tools:false,vision:false,probeId:null,model:track==='cli'?model:'',protocol:track};
  if(track==='cli') {
    const agent=await subscriptionClient({id:cliId,model},options.findAgy);
    const capabilities={};
    for (const role of roles) {
      const probe=options.cliProbe??(identity=>probeCliRole(agent,identity,options));
      const {status,reason,evidence}=await cliCapability(agent,role,{directory:options.directory,probe});
      capabilities[role]={status,reason,evidence};
    }
    const row=capabilities.scheduler;
    return {...result,model:agent.model,capabilities,...(row.status==='enabled'?
      {dialogue:true,tools:true,vision:true,probeId:row.evidence.probeId}:
      {reason:'RUNTIME_INCOMPATIBLE',detail:row.reason})};
  }
  try {
    if(!providerId) {
      const {resolveTracks}=await import('./server-agent-config.mjs');
      const route=(await resolveTracks()).master;
      providerId=route.track==='api'?route.id:(await aiKeys('list')).activeLlm;
      if(route.track==='api') model||=route.model;
    }
    const p=await bindProvider({providerId,model},options.lookup);
    result.model=p.model;
    result.protocol=p.protocol;
    const host=options.host??desktopHost;
    check(host);
    const {buildId}=await host.selfTest();
    for(const [id,old] of probes) if(old.expires<=Date.now()) probes.delete(id);
    const key=probeKey(p,buildId);
    probes.delete(key);
    let remaining=4;
    let available=options.maxCostMicros??(await (await import('./server-agent-config.mjs')).resolveTracks()).maxCostMicros??10000000;
    const reserve=options.reserve??(async({costMicros})=>{
      guard(remaining-->0 && costMicros<=available,'BUDGET_EXHAUSTED');
      available-=costMicros;
      return {maxCostMicros:costMicros,settle:()=>{}};
    });
    const instruction='Read the six colored squares from left to right. R=red G=green B=blue Y=yellow. Use exactly six capital letters, no spaces.';
    async function trial(prompt,expected,block,tool=false) {
      const tools=tool?[{name:'status',inputSchema:{type:'object',properties:{value:{type:'string'}},
        required:['value'],additionalProperties:false}}]:[];
      const content=[{type:'text',text:prompt+(tool?' Call status exactly once with value equal to the answer.':' Reply with the answer alone.')},...(block?[block]:[])];
      const r=await p.request({model:p.model,systemPrompt:'',messages:[{role:'user',content}]},
        {tools,allowImages:!!block,reserve,fetchImpl:options.fetchImpl,signal:options.signal});
      const calls=r.content.filter(b=>b.type==='toolCall');
      return tool?calls.length===1 && calls[0].name==='status' && exact(calls[0].arguments,['value']) && calls[0].arguments.value===expected:
        !calls.length && r.content.map(b=>b.text).join('').trim()===expected;
    }
    const code=String(randomInt(100000,1000000));
    result.dialogue=await trial('Repeat '+code,code);
    result.tools=await trial('Use the number '+code+' as a string.',code,null,true);
    probes.set(key,{...result,expires:Date.now()+30*60*1000});
    if(p.capability==='multimodal') {
      const a=challenge(),b=challenge();
      const read=await trial(instruction,a.answer,a.block);
      result.vision=read && result.tools && result.dialogue && await trial(instruction,b.answer,b.block,true);
    }
    if(result.vision) result.probeId=randomUUID();
    else result.reason=!result.dialogue || !result.tools?'PROVIDER_UNAVAILABLE':'VISION_REQUIRED';
    probes.set(key,{...result,expires:Date.now()+30*60*1000});
  } catch(e) { result.reason=['RUNTIME_INCOMPATIBLE','RATE_LIMITED','BUDGET_EXHAUSTED'].includes(e.code)?e.code:'PROVIDER_UNAVAILABLE'; }
  return result;
}

export async function createApiRuntime(profile,options={}) {
  const host=options.host??desktopHost;
  check(host);
  const p=await bindProvider(profile,options.lookup);
  const {buildId}=await host.selfTest();
  const key=probeKey(p,buildId);
  const current=()=>{const c=probes.get(key);return c?.expires>Date.now()?c:null;};
  let channel,pending;
  const boundImages=new Set();
  const stop=()=>channel?.close();
  const transport={
    async capabilities(){
      const c=current();
      const fresh=await bindProvider(profile,options.lookup);
      guard(fresh.fingerprint===p.fingerprint,'PROVIDER_UNAVAILABLE');
      return {protocol:1,track:'api',model:p.model,tools:c?.tools??true,streaming:true,cancellation:'process',
        vision:{declared:p.capability==='multimodal',tested:!!c?.vision,input:c?.vision?'blocks':'none',
          mimeTypes:mimes,maxBytes:24*MiB,maxImages:8,probeId:c?.probeId??null}};
    },
    async *run(turn,signal) {
      const {turnId,epoch,role,messages,tools}=turn;
      let index=0;
      const event=data=>({...data,turnId,epoch,index:index++});
      yield event({type:'start',model:p.model});
      try {
        channel=await host.open();
        signal.throwIfAborted();
        signal.addEventListener('abort',stop,{once:true});
        boundImages.clear();
        for(const m of messages) for(const b of m.content) if(b.type==='image') boundImages.add(b.sha256);
        const allowed=boundImages;
        const instructions=role==='scheduler'?
          'Use only master tools. For a requested breakdown use master_plan with proposedBom, current revision, a fresh UUID idempotencyKey and supplied budget limits. Never invent visual observations. Return public text only.':
          role==='builder'?'Use worker_get_context and submit one authorized draft. Return a reason if blocked.':'Return only the requested JSON, no markdown.';
        channel.send({type:'run',turn:{role,model:p.model,tools,jobId:turn.job?.jobId,
          messages:[{role:'system',content:[{type:'text',text:instructions}]},...messages]}});
        for(;;) {
          const f=await channel.next();
          signal.throwIfAborted();
          if(f.type==='model') {
            check(uuid(f.id) && !pending);
            await options.assertRoute?.();
            for(const m of f.payload.messages) for(const b of m.content) if(b.type==='image') {
              guard(current()?.vision && allowed.has(b.sha256),'VISION_REQUIRED');
              parseImageBlock(b);
            }
            const send=reserve=>p.request(f.payload,{tools,signal,allowImages:!!current()?.vision,
              reserve,fetchImpl:options.fetchImpl});
            const payload=options.executeRequest?await options.executeRequest(send):await send(turn.reserveRequest??options.reserve);
            channel.send({type:'reply',id:f.id,payload});
          } else if(f.type==='tool') {
            check(uuid(f.id) && !pending);
            pending={id:f.id,callId:f.payload.callId,allowed};
            yield event({type:'tool_call',...f.payload});
            check(!pending);
          } else {
            check(f.type==='event' && ['tool_result','usage','end','text_delta'].includes(f.event?.type));
            yield event(f.event);
            if(f.event.type==='end') break;
          }
        }
      } catch(e) {
        if(e.code==='PROVIDER_UNAVAILABLE'||e.code==='VISION_REQUIRED') probes.delete(key);
        yield event({type:'error',code:Object.hasOwn(MASTER_ERROR_CODES,e.code)?e.code:'RUNTIME_INCOMPATIBLE',retryable:false});
      } finally {
        signal.removeEventListener('abort',stop);
        await stop();
        boundImages.clear();
        pending=channel=null;
      }
    },
    async respond(turnId,callId,result,blocks) {
      check(pending?.callId===callId);
      for(const b of blocks) if(b.type==='image') pending.allowed.add(b.sha256);
      channel.send({type:'reply',id:pending.id,payload:{result,blocks}});
      pending=null;
    },
    cancel:stop,kill:stop,close:stop,
  };
  return Object.assign(createAgentRuntime({...profile,track:'api',model:p.model},transport),{hostProxy:true});
}

const objectTool=(name,properties,required=Object.keys(properties))=>({name,
  inputSchema:{type:'object',additionalProperties:false,properties,required}});
const strings=(items,maxItems)=>({type:'array',items,minItems:1,maxItems,uniqueItems:true});
export function workerTools(job) {
  guard(uuid(job.jobId) && matchesDefinition('hash',job.baseDigest) && count(job.epoch) &&
    (!job.kind || job.kind==='produce') && Object.hasOwn(productionTool,job.stage),'SCOPE_DENIED');
  const name=productionTool[job.stage];
  const context=objectTool('worker_get_context',{include:strings({enum:['references','previous','repair','meshes']},4)},[]);
  let production;
  if(name==='worker_generate_views') {
    const roles=job.roles??(job.stage==='part_design'?['design']:views.slice(0,4));
    production=objectTool(name,{kind:{enum:[job.stage]},brief:{type:'string',minLength:1,maxLength:2000},
      roles:{...strings({enum:roles},roles.length),minItems:roles.length}});
  } else if(name==='worker_run_clay_script') production=objectTool(name,{script:{type:'string',minLength:1,maxLength:262144}});
  else if(name==='worker_repaint_meshes') {
    guard(job.localRepaint && job.meshNames?.length,'SCOPE_DENIED');
    production=objectTool(name,{meshNames:strings({enum:job.meshNames},128),views:strings({enum:job.roles},7)},['meshNames']);
  } else {
    const parts=job.components?.map(c=>c.partId);
    guard(parts?.length>0 && parts.length<=64,'SCOPE_DENIED');
    production=objectTool(name,{parts:strings(objectTool('',{partId:{enum:parts},
      placement:MASTER_CANONICAL_SCHEMA.$defs.placement}).inputSchema,parts.length)});
  }
  return [context,production];
}

// Lifetime is the job, including all retries of a call. Select the fixed host
// implementation from the frozen ticket, never from model-provided parameters.
export function createWorkerExecutor(ticket,{context={},produce,assertCurrent=()=>{},limit=8}) {
  const job=structuredClone(ticket);
  const tools=workerTools(job),calls=new Map();
  let submitted=false,draft;
  async function execute({callId,name,args},signal) {
    guard(uuid(callId) && tools.some(t=>t.name===name),'SCOPE_DENIED');
    signal?.throwIfAborted();
    await assertCurrent(job);
    validateWorkerCall(job,name,args);
    const key=digest([name,args]);
    if(calls.has(callId)) {
      guard(calls.get(callId).key===key,'IDEMPOTENCY_CONFLICT');
      return calls.get(callId).reply;
    }
    guard(calls.size<limit,'BUDGET_EXHAUSTED');
    const remainingCalls=limit-calls.size-1;
    const reply=Promise.resolve().then(async()=>{
      if(name==='worker_get_context') {
        const include=args.include??[];
        const {part,dimensions,brief='',shots=[],previousScript,repairActions=[],blocks=[]}=context;
        const withRefs=include.includes('references');
        return {result:{ok:true,kind:'context',context:{
          stage:job.stage,baseDigest:job.baseDigest,remainingCalls,brief:String(brief).slice(0,2000),
          ...(job.partId && {partId:job.partId}),...(part && {part}),...(dimensions && {dimensions}),
          shots:withRefs?shots:[],components:job.components??[],
          ...(include.includes('previous') && previousScript && {previousScript}),
          repairActions:include.includes('repair')?repairActions.map(x=>String(x).slice(0,500)):[],
          meshNames:include.includes('meshes')?job.meshNames??[]:[]}},blocks:withRefs?blocks:[]};
      }
      guard(!submitted,'INVALID_STATE');
      submitted=true;
      signal?.throwIfAborted();
      const input=structuredClone(args);
      if(name==='worker_submit_assembly') input.parts=input.parts.map(({partId,placement})=>{
        const c=job.components.find(c=>c.partId===partId);
        guard(uuid(c.headId) && (!c.locked || digest(c.placement)===digest(placement)),'JOIN_MISMATCH');
        return {id:c.headId,partId,...placement};
      });
      const asset=await produce(job,input,signal);
      await assertCurrent(job);
      signal?.throwIfAborted();
      guard(uuid(asset?.id) && asset.stage===job.stage && (asset.partId||null)===(job.partId||null) &&
        matchesDefinition('hash',asset.digest),'LINEAGE_INVALID');
      draft={draftId:randomUUID(),asset};
      return {result:{ok:true,kind:'draft',draftId:draft.draftId,digest:asset.digest,
        shots:asset.shots??[],warnings:asset.warnings??[]},blocks:[]};
    });
    calls.set(callId,{key,reply});
    return reply;
  }
  return {tools,execute,finish(result){
    validateResult('builder',result,job,draft?.draftId);
    guard(result.outcome==='submitted','WORKER_FAILED');
    return {ok:true,head:{id:draft.asset.id}};
  }};
}

export async function createRouteRuntime(profile,options={}) {
  return profile.track==='cli'?createCliRuntime(profile,options):createApiRuntime(profile,options);
}

async function terminateClient(child) {
  if (!child?.pid || child.exitCode!==null || child.signalCode!==null) return;
  if (process.platform==='win32') {
    await new Promise(resolve=>execFile(path.join(process.env.SystemRoot,'System32','taskkill.exe'),
      ['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:2200},()=>resolve()));
  } else {
    try { process.kill(-child.pid,'SIGKILL'); } catch { /* already exited */ }
  }
  if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
}

function nativePrompt(turn,id) {
  const content=[];
  for (const m of turn.messages) {
    check(m.role==='user'||m.role==='system');
    for (const b of m.content) {
      if (b.type==='text') content.push(b);
      else {
        check(['antigravity','claude'].includes(id));
        content.push({type:'image',source:{type:'base64',media_type:b.mimeType,data:b.data}});
      }
    }
  }
  if (turn.role==='blind_audit') check(content.filter(b=>b.type==='image').length===1 && turn.messages.length===1);
  return ['antigravity','claude'].includes(id)?content:content.map(b=>b.text).join('\n');
}

// A probe has no controller, project, session or production tool implementation.
// Only the native initialization record can describe the client's tool surface.
// Never derive privileges from an assistant answer or echo the child's output.
async function probeCliRole(agent,identity,options) {
  const {role,key}=identity;
  const audit=role.endsWith('audit'),builder=role==='builder';
  const direct=['claude','antigravity'].includes(agent.id);
  const stages=builder?['part_views','clay','coloring','assembly']:[null];
  const inventory=new Set();
  let cancelledTree=false;
  for (const stage of stages) {
    const root=await fs.mkdtemp(path.join(options.tempRoot??os.tmpdir(),'mg-probe-'));
    const cwd=path.join(root,'empty'),home=path.join(root,'home'),tempDir=path.join(root,'tmp');
    const job=builder?{jobId:randomUUID(),stage,kind:'produce',epoch:0,baseDigest:digest(stage),
      localRepaint:true,meshNames:['sample'],roles:['front'],components:[{partId:'sample'}]}:undefined;
    const tools=audit?[]:builder?workerTools(job):buildProviderToolSchemas();
    const expected=tools.map(t=>t.name).sort();
    const name=builder?'worker_get_context':'master_status';
    const {answer,block}=challenge();
    const prompt=(audit?'':('Call '+name+' twice concurrently with empty arguments. '))+
      'Read the six colored squares left to right. R=red G=green B=blue Y=yellow. '+
      'Reply with the six capital letters only'+(audit?'.':' followed by a space and the returned code.');
    const code=String(randomInt(100000,1000000));
    const turn={taskId:randomUUID(),turnId:randomUUID(),epoch:0,role,job,tools,
      messages:[{role:'user',content:[{type:'text',text:prompt},...(direct?[block]:[])]}],
      deadlineAt:new Date(Date.now()+20000).toISOString()};
    let child,pipe,bridge,exit,timer,release,calls=0,invalid=false;
    const both=new Promise(resolve=>{release=resolve;});
    try {
      for (const dir of [cwd,home,tempDir]) await fs.mkdir(dir,{mode:0o700});
      if (!audit) pipe=await privateMcpPipe(root);
      const env=subscriptionEnvironment(tempDir,{SYSTEMROOT:process.env.SYSTEMROOT,WINDIR:process.env.WINDIR});
      for (const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME',
        'XDG_RUNTIME_DIR','CODEX_HOME','CLAUDE_CONFIG_DIR']) env[k]=home;
      Object.assign(env,pipe?.env);
      const call=workerInvocation(agent,nativePrompt(turn,agent.id),{role,tempDir,mcpBinding:pipe});
      if (call.systemSettings) {
        env.GEMINI_CLI_SYSTEM_SETTINGS_PATH=path.join(root,'settings.json');
        await fs.writeFile(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,call.systemSettings,{flag:'wx',mode:0o600});
      }
      const js=/\.[cm]?js$/i.test(agent.bin);
      if ((js || pipe) && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
      const launch=()=>spawn(js?process.execPath:agent.bin,js?[agent.bin,...call.args]:call.args,
        {cwd,env,windowsHide:true,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']});
      child=launch();
      exit=new Promise(resolve=>{
        child.once('error',()=>resolve(-1));
        child.once('close',resolve);
      });
      const stop=()=>{invalid=true;release();pipe?.close();void terminateClient(child);};
      timer=setTimeout(stop,20000);
      const chunks=[];
      let size=0;
      child.stdout.on('data',data=>{
        if ((size+=data.length)>1024*1024) stop();
        else chunks.push(data);
      });
      child.stdin.on('error',stop);
      check(child.pid);
      bridge=pipe?.bind(turn,{pid:child.pid,maxCalls:2,invoke:async request=>{
        if (request.name!==name || !exact(request.args,[])) {stop();throw Error('Unexpected probe call');}
        if (++calls===2) {
          // Exercise the actual bound role while the authenticated relay is alive.
          for (const forbidden of ['Read','Grep','Write','Bash','Browser',builder?'master_status':'worker_get_context']) {
            const denied=await bridge.receive(child.pid,{jsonrpc:'2.0',id:randomUUID(),method:'tools/call',
              params:{name:forbidden,arguments:{}}}).then(()=>false,e=>e.code==='SCOPE_DENIED');
            if (!denied) stop();
          }
          release();
        }
        await both;
        return {result:{ok:true,code},blocks:direct?[]:[block]};
      }});
      child.stdin.end(call.stdin);
      check(await exit===0 && !invalid && (audit || bridge.initialized && calls===2));
      check(!(await fs.readdir(cwd)).length);
      const raw=Buffer.concat(chunks).toString('utf8');
      const {usage,response}=call.parse(raw);
      check(response?.trim()===(audit?answer:answer+' '+code));
      const input=usage?.input_tokens??usage?.inputTokens,output=usage?.output_tokens??usage?.outputTokens;
      check(count(input) && count(output) && input+output>0 && input+output<=32768 && !usage.costMicros);
      const init=parseFrame(raw.trim().split('\n')[0]);
      check(init.type==='system' && init.subtype==='init' && init.model===agent.model &&
        init.apiKeySource==='none' && init.session_id && init.resumed===false &&
        ['plugins','hooks','instructions','memory'].every(k=>Array.isArray(init[k]) && !init[k].length));
      check(Array.isArray(init.mcp_servers) && init.mcp_servers.length===(audit?0:1) &&
        init.mcp_servers.every(m=>m.name==='morphogem' && m.status==='connected'));
      check(Array.isArray(init.tools) &&
        digest(init.tools.map(n=>n.replace(/^mcp__morphogem__/, '')).sort())===digest(expected));
      for (const n of expected) inventory.add(n);
      if (!cancelledTree) {
        // Exercise cancellation with the same executable before giving it
        // any input. Revoke the previous bridge and its single-use address.
        clearTimeout(timer);
        pipe?.close();
        delete env.MG_PIPE;
        delete env.MG_CAP;
        child=launch();
        exit=once(child,'close').catch(()=>[]);
        await once(child,'spawn');
        await terminateClient(child);
        const [code,signal]=await exit;
        cancelledTree=!!signal || Number.isInteger(code) && code!==0;
        check(cancelledTree);
      }
    } finally {
      clearTimeout(timer);
      release();
      pipe?.close();
      await terminateClient(child);
      await exit;
      await fs.rm(root,{recursive:true,force:true,maxRetries:4});
    }
  }
  return {key,inventory:[...inventory],probeId:randomUUID(),vision:direct?'blocks':'preview',
    nativeLogin:true,emptySession:true,noMemory:true,noPlugins:true,noHooks:true,noInstructions:true,otherMcpOff:true,
    readDenied:true,searchDenied:true,writeDenied:true,shellDenied:true,browserDenied:true,
    usageBound:true,modelMatched:true,privateRoundTrip:!audit,concurrent:!audit,zeroTools:audit,singleBoard:audit && direct,
    cancelledTree};
}

export async function createCliRuntime(profile,options={}) {
  const {role}=profile;
  const agent=options.client??await subscriptionClient(profile,options.findAgy);
  check(agent.id===profile.id && (!profile.model || agent.model===profile.model));
  const audit=['audit','blind_audit'].includes(role);
  const directory=options.directory;
  let active,identity;
  async function capabilities(signal) {
    signal?.throwIfAborted();
    await options.assertRoute?.();
    if (!options.client) {
      const live=await subscriptionClient(profile,options.findAgy);
      check(live.bin===agent.bin && live.model===agent.model && live.configDigest===agent.configDigest);
    }
    let row=await cliCapability(agent,role,{directory});
    // Production probes are explicit. Opening a project never launches an unverified client.
    if (row.status==='untested' && options.cliProbe) row=await cliCapability(agent,role,{directory,probe:options.cliProbe});
    if (row.status!=='enabled' || identity && identity!==row.key)
      throw Object.assign(Error(row.reason||'Unverified CLI role'),{code:'RUNTIME_INCOMPATIBLE',status:row.status});
    identity=row.key;
    return {protocol:1,track:'cli',model:agent.model,tools:!audit,streaming:false,cancellation:'process',
      vision:{declared:true,tested:true,input:row.evidence.vision,mimeTypes:mimes,
        maxImages:role==='blind_audit'?1:8,maxBytes:24*MiB,probeId:row.evidence.probeId}};
  }
  async function* run(turn,signal) {
    const root=await fs.mkdtemp(path.join(options.tempRoot??os.tmpdir(),'mg-turn-'));
    const cwd=path.join(root,'empty'),tempDir=path.join(root,'tmp');
    const pending=new Map(),queue=[];
    let pipe,child,exited,index=0,wake,terminal,stopping;
    const push=e=>{queue.push(e);wake?.();};
    const event=e=>({...e,turnId:turn.turnId,epoch:turn.epoch,index:index++});
    function stop() {
      if (stopping) return stopping;
      pipe?.close();
      for (const p of pending.values()) p.reject(Error('Revoked'));
      pending.clear();
      wake?.();
      return stopping=terminateClient(child);
    }
    try {
      await fs.mkdir(cwd,{mode:0o700});
      await fs.mkdir(tempDir,{mode:0o700});
      if (!audit) pipe=await privateMcpPipe(root);
      const call=workerInvocation(agent,nativePrompt(turn,agent.id),{role,tempDir,mcpBinding:pipe});
      const env=Object.assign(subscriptionEnvironment(tempDir),pipe?.env);
      if (call.systemSettings) {
        env.GEMINI_CLI_SYSTEM_SETTINGS_PATH=path.join(root,'settings.json');
        await fs.writeFile(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,call.systemSettings,{flag:'wx',mode:0o600});
      }
      const js=/\.[cm]?js$/i.test(agent.bin);
      if ((js || pipe) && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
      signal.throwIfAborted();
      child=spawn(js?process.execPath:agent.bin,js?[agent.bin,...call.args]:call.args,
        {cwd,env,windowsHide:true,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']});
      exited=new Promise(resolve=>{
        child.once('error',()=>{terminal=-1;wake?.();});
        child.once('close',code=>{terminal=code??-1;wake?.();resolve();});
      });
      check(child.pid);
      signal.addEventListener('abort',stop,{once:true});
      active={stop,pending,push,turnId:turn.turnId,exited};
      const bridge=pipe?.bind({...turn,deadlineAt:turn.deadlineAt??new Date(Date.now()+60000).toISOString()},
        {pid:child.pid,signal,invoke:call=>new Promise((resolve,reject)=>{
          pending.set(call.callId,{resolve,reject});
          push({type:'tool_call',...call});
        })});
      const chunks=[];
      let bytes=0;
      child.stdout.on('data',b=>{
        if ((bytes+=b.length)>1024*1024) void stop();
        else chunks.push(b);
      });
      child.stdin.on('error',()=>void stop());
      child.stdin.end(call.stdin);
      yield event({type:'start',model:agent.model});
      while (terminal===undefined || queue.length) {
        signal.throwIfAborted();
        if (!queue.length) await new Promise(resolve=>{wake=resolve;});
        wake=null;
        while (queue.length) yield event(queue.shift());
      }
      check(!stopping && terminal===0 && !pending.size && (!bridge || bridge.initialized));
      const {response,usage}=call.parse(Buffer.concat(chunks).toString('utf8'));
      const inputTokens=usage?.input_tokens??usage?.inputTokens,outputTokens=usage?.output_tokens??usage?.outputTokens;
      check(count(inputTokens) && count(outputTokens) && !usage.costMicros);
      yield event({type:'usage',inputTokens,outputTokens,costMicros:0});
      if (role==='scheduler') check(text(response));
      const result=role==='scheduler'?{role,text:response,disposition:'reply'}:parseFrame(response);
      yield event({type:'end',reason:'stop',result});
    } finally {
      signal.removeEventListener('abort',stop);
      await stop();
      await exited;
      active=null;
      await fs.rm(root,{recursive:true,force:true,maxRetries:4});
    }
  }
  async function respond(turnId,callId,result,blocks) {
    const call=active?.pending.get(callId);
    check(active?.turnId===turnId && call);
    active.pending.delete(callId);
    call.resolve({result,blocks});
    active.push({type:'tool_result',callId,ok:result.ok});
  }
  async function cancel() {
    const a=active;
    if (a) { await a.stop(); await a.exited; }
  }
  return createAgentRuntime({...profile,model:agent.model,track:'cli'},{capabilities,run,respond,cancel,kill:cancel,close:cancel});
}

export async function runApiAudit(route,request,signal,options) {
  const {role,prompt,blocks}=request;
  guard(['audit','blind_audit'].includes(role) && !request.tools?.length && blocks?.length,'AUDIT_INVALID');
  const runtime=await createRouteRuntime({...route,role},options);
  try {
    const caps=await runtime.capabilities(signal);
    guard(caps.vision.tested,'VISION_REQUIRED');
    const turn={turnId:randomUUID(),taskId:request.taskId??randomUUID(),epoch:request.epoch??0,role,tools:[],
      deadlineAt:new Date(Date.now()+120000).toISOString(),
      messages:[{role:'user',content:[{type:'text',text:prompt},...blocks]}]};
    for await(const e of runtime.run(turn,signal)) {
      if(e.type==='error') guard(false,e.code);
      if(e.type==='end' && e.reason==='stop') return {response:JSON.stringify(e.result)};
    }
    guard(false,'AUDIT_INVALID');
  } finally {await runtime.close();}
}
