import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {agentEnvironment,imageRoutes,profileAgent,subscriptionClient,subscriptionEnvironment} from '../server/server-agent-config.mjs';
import {terminateClient} from './agent-worker-cli.mjs';
import {aiKeys,getProviderSecret} from '../server/server-ai-keys.mjs';
import {productionTempRoot, runVisionScript, withFileWriteLock} from '../server/server-blender.mjs';

const maxBytes = 25*1024*1024;
const protocols = new Map([['codex','openai_image'],['antigravity','gemini_image']]);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Never scan the prompt, progress messages, request IDs or arbitrary stdout for numbers.
export function capacityError(error) {
  const status = error?.statusCode ?? error?.code ?? error?.status;
  if (/^\d{3}$/.test(status)) return ['429','503'].includes(String(status)) ? String(status) : '';
  const text = String(error?.message ?? error ?? '').trim();
  if (/\b(?:invalid (?:argument|request)|content policy|safety filter|unauthorized|forbidden)\b/i.test(text)) return '';
  const http = text.match(/(?:^|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|code|error)[: =]+)(\d{3})\b/i);
  if (http) return ['429','503'].includes(http[1]) ? http[1] : '';
  if (/\b(?:quota (?:has been |is )?(?:exceeded|exhausted|depleted)|exceeded (?:your |the )?(?:current )?quota|insufficient_quota|resource_exhausted|rate[_ ]limit[_ ](?:exceeded|reached)|too many requests|hit your usage limit|usage_limit_reached|no capacity available for model)\b|(?:配额|额度)(?:已)?(?:用尽|耗尽|不足|超限)/i.test(`${status || ''} ${text}`)) return 'quota';
  return '';
}

async function configured(protocol) {
  const {providers} = await aiKeys('list');
  const entry = providers.find(p=>p.capability==='image' && p.protocol===protocol && p.enabled && p.configured && p.model);
  if (!entry) return null;
  const channel = await getProviderSecret(entry.id);
  return channel?.enabled && channel.protocol===protocol && channel.capability==='image' && channel.apiKey?.trim() ? channel : null;
}

class ImageHttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

// A path may appear before the writer closes it. Check the container
// boundary only. The trusted decoder still verifies and loads the pixels.
const jpegEnd=Buffer.from([0xff,0xd9]);
function completeImage(bytes) {
  if (bytes.length<12 || bytes.length>maxBytes) return false;
  if (bytes.toString('hex',0,8)==='89504e470d0a1a0a')
    return bytes.toString('hex',bytes.length-12)==='0000000049454e44ae426082';
  if (bytes.readUInt16BE(0)===0xffd8) return bytes.lastIndexOf(jpegEnd)>2;
  return bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP' &&
    bytes.readUInt32LE(4)+8===bytes.length;
}

// A completed response can contain text, reasoning, and the final image.
// Read only inline payloads. Never follow a provider-supplied URL or retry
// a completed, potentially chargeable request on another route.
function apiImageResult(protocol,json) {
  const parts=protocol==='openai_image'?json?.data:json?.candidates?.[0]?.content?.parts;
  let remote=false;
  for (const part of Array.isArray(parts)?parts:[]) {
    if (!part || part.thought===true) continue;
    const inline=part.inlineData??part.inline_data;
    const mime=inline?.mimeType??inline?.mime_type;
    if (mime && !/^image\//i.test(mime)) continue;
    const url=part.url??part.fileData?.fileUri??part.file_data?.file_uri;
    const dataUri=typeof url==='string' && /^data:image\/(?:png|jpeg|webp);base64,/i.test(url);
    if (url && !dataUri) remote=true;
    const data=protocol==='openai_image' ? part.b64_json??(dataUri?url:null) : inline?.data;
    if (typeof data!=='string' || !data.trim()) continue;
    const bytes=Buffer.from(data.replace(/^data:image\/(?:png|jpeg|webp);base64,/i,''),'base64');
    if (completeImage(bytes)) return {bytes};
  }
  return {reason:remote?'api_url':'api_no_image',error:Error('Image API returned no inline image')};
}

async function viaApi({protocol,baseUrl,model,apiKey},prompt,refs,signal) {
  const headers = {};
  let url, body;
  if (protocol==='openai_image') {
    url = `${baseUrl}/images/${refs.length ? 'edits' : 'generations'}`;
    headers.Authorization = `Bearer ${apiKey}`;
    if (refs.length) {
      body = new FormData();
      body.set('model',model);
      body.set('prompt',prompt);
      for (const ref of refs) body.append('image[]',new Blob([ref.bytes],{type:ref.mime}),ref.name);
    } else body = {model,prompt};
  } else {
    const version = /\/v1(beta)?$/.test(baseUrl) ? '' : '/v1beta';
    url = `${baseUrl}${version}/models/${encodeURIComponent(model.replace(/^models\//,''))}:generateContent`;
    headers['x-goog-api-key'] = apiKey;
    const parts = refs.map(r=>({inlineData:{mimeType:r.mime,data:r.bytes.toString('base64')}}));
    body = {contents:[{parts:[...parts,{text:prompt}]}],generationConfig:{responseModalities:['TEXT','IMAGE']}};
  }
  if (!(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(url,{method:'POST',headers,body,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(240000)]):AbortSignal.timeout(240000)});
  if (!response.ok) throw new ImageHttpError(response.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size+=chunk.length)>maxBytes*2) throw Error('Oversized image response');
    chunks.push(chunk);
  }
  return apiImageResult(protocol,JSON.parse(Buffer.concat(chunks).toString()));
}

export async function withCliSlot({id,bin},fn,{timeoutMs = 8 * 340000, slotDir = productionTempRoot(), signal, slot=0} = {}) {
  signal?.throwIfAborted();
  // Only managed jobs supply a host-assigned lane. Legacy calls and the
  // first lane still use the original cross-process lock for this binary.
  if (!Number.isSafeInteger(slot) || slot<0 || slot>=8) throw Error('Invalid image CLI slot');
  const key = createHash('sha256').update(`${id}\0${bin}`).digest('hex').slice(0,16);
  const slotTarget = path.join(slotDir, `mg-img-slot-${key}${slot?'-'+slot:''}.json`);
  let abort,entered=false;
  try {
    // The file lock has no cancellation primitive. A cancelled waiter must
    // never start a subprocess when its place in the queue is reached.
    const waiting=signal && new Promise((_,reject)=>{
      abort=()=>reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
    });
    const run=withFileWriteLock(slotTarget,()=>{
      signal?.removeEventListener('abort',abort);
      signal?.throwIfAborted();
      entered=true;
      return fn();
    },{timeoutMs,coordinationOnly:true});
    return await (waiting?Promise.race([run,waiting]):run);
  } catch (err) {
    if (!entered && err?.code === 'EBUSY') {
      throw Object.assign(Error('Image CLI queue timed out'),{code:'TIMEOUT'});
    }
    throw err;
  } finally { signal?.removeEventListener('abort',abort); }
}

// Reserve only once a slot is available, and settle capacity responses before
// retrying. Image bytes and provider diagnostics never enter the ledger.
async function imageAttempt(host,kind,channel,send,route=channel) {
  host?.signal?.throwIfAborted();
  let result;
  if (host?.effect) {
    await host.effect(kind,async()=>{
      host.signal?.throwIfAborted();
      result=await send();
      return {value:{channel,generated:!!result.bytes,reason:result.reason??(result.error?'failed':null)}};
    },{imageRoute:route,...(host.imageView && {imageView:host.imageView})});
  } else result=await send();
  // A conclusive refusal has a known outcome. Surface it after settlement.
  // Transport exceptions still propagate through the host's unknown-outcome path.
  if (result.error) throw host ? Object.assign(result.error,{code:'PROVIDER_UNAVAILABLE'}) : result.error;
  return result;
}

// npm shims often launch another executable. Kill the same process tree on
// timeout, cancellation and output overflow, before releasing the CLI slot.
export async function runImageCli(file,args,{cwd,env,signal,input,timeoutMs=320000}) {
  signal?.throwIfAborted();
  const child=spawn(file,args,{cwd,env,windowsHide:true,detached:process.platform!=='win32'});
  const done=new Promise(resolve=>child.once('close',resolve));
  let stopping,failed=false;
  const stop=()=>{stopping??=terminateClient(child);};
  const timer=setTimeout(stop,timeoutMs);
  signal?.addEventListener('abort',stop,{once:true});
  child.once('error',()=>{failed=true;});
  const collect=stream=>{
    let size=0;
    const chunks=[];
    stream.on('data',chunk=>{
      if (stopping) return;
      size+=chunk.length;
      if (size>8*1024*1024) stop();
      else chunks.push(chunk);
    });
    return ()=>Buffer.concat(chunks).toString('utf8');
  };
  const stdout=collect(child.stdout),stderr=collect(child.stderr);
  try {
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    const code=await done;
    signal?.throwIfAborted();
    if (failed || stopping || !Number.isInteger(code)) throw Error('Image CLI unavailable or timed out');
    return {code,stdout:stdout(),stderr:stderr()};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
    await stopping;
  }
}

// A successful process exit alone is not proof of an empty generation.
// Accept only a single known session and a silent or path-only response.
// Never open the reported path or treat a refusal mentioning a file as a path.
function cleanCodexExit(events,folder) {
  let thread=false,completed=false;
  const pending=new Set();
  for (const event of events) {
    if (!event || completed || event.error || event.message || event.refusal || event.status || event.result?.error) return false;
    if (event.type==='thread.started') {
      if (thread || event.thread_id!==path.basename(folder)) return false;
      thread=true;
    } else if (!thread) return false;
    else if (event.type==='turn.started') continue;
    else if (event.type==='turn.completed') completed=true;
    else {
      const item=event.item;
      if (!item || item.error || item.refusal || item.message || item.result?.error) return false;
      if (event.type==='item.started' && item.type==='image_generation' && item.id &&
          (!item.status || item.status==='in_progress')) {
        pending.add(item.id);
        continue;
      }
      if (event.type!=='item.completed' || (item.status && item.status!=='completed')) return false;
      if (item.type==='image_generation') pending.delete(item.id);
      else if (item.type!=='agent_message' || typeof item.text!=='string') return false;
      if (item.text) {
        const value=item.text.trim().replaceAll('\\','/');
        const prefix=folder.replaceAll('\\','/')+'/';
        const file=value.startsWith(prefix)?value.slice(prefix.length):value;
        if (value && !/^[\w-][\w.-]*\.(?:png|jpe?g|webp)$/i.test(file)) return false;
      }
    }
  }
  return thread && completed && !pending.size;
}

async function viaCli(agent,cwd,prompt,refs,host,recoverEmpty=false) {
  const signal=host?.signal;
  let legend='';
  if (agent.id==='antigravity' && refs.length>3) {
    // Native generate_image permits at most three ImagePaths. Preserve the
    // first anchor and last (often a draft to edit) at full resolution. Do
    // not change the original references for a later Codex or API route.
    const middle=refs.slice(1,-1).map(r=>path.join(cwd,r.name));
    const name='middle-'+randomUUID()+'.png';
    await runVisionScript('validate-agy-image',[middle[0],path.join(cwd,name),'--strip-with',...middle.slice(1)],
      {timeoutMs:30000,signal});
    const labels=middle.map((_,i)=>'Reference '+(i+2)).join(', ');
    legend=` Pass exactly these three paths as ImagePaths. The first file is Reference 1. The middle file contains ${middle.length} separate panels, left to right: ${labels}. The last file is Reference ${refs.length}. Use these logical reference numbers throughout. The strip, dividers and padding are input guides only. Do not reproduce its layout or borders.`;
    refs=[refs[0],{name},refs.at(-1)];
  }
  // Host-assigned lanes already bound concurrency. Wait at most one CLI
  // execution plus teardown, instead of consuming the whole Worker deadline.
  const slotOptions={signal,slot:host?.imageSlot,timeoutMs:host?340000:undefined};
  return withCliSlot(agent, () => imageAttempt(host,'cli',agent.id,async()=>{
    const {id,bin,model} = agent;
    const modelArgs = model ? ['--model',model] : [];
    const codex = id==='codex';
    const args = codex ? ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','-c','approval_policy="never"','--sandbox','read-only',
      '--disable','shell_tool','--enable','image_generation',...modelArgs,...refs.flatMap(r=>['--image',r.name]),'-'] :
      ['--no-server','--disable-slash-commands','--sandbox','--input-format','stream-json','--output-format','stream-json','--print-timeout','300s',...modelArgs];
    const generator = codex ? 'image_generation once.' : `only Antigravity's built-in image-generator subagent (native generate_image) once. Do not inspect or invoke MCP servers, external gateways, Google Flow tools (such as api_image_status or open_control_panel), or Blender tools, even if named generate_image or mentioned in user rules, and even if quota, rate-limit, or 503 occurs. On any quota/503/tool error, stop immediately without calling status tools and output the raw error verbatim. If native image generation is unavailable, return only NATIVE_IMAGE_UNAVAILABLE.`;
    const instruction = `Generate exactly one image using ${generator} No shell, no edits or retries. Leave the image in the default generated location. Return only its path or the verbatim tool error. Reference images in order: ${JSON.stringify(refs.map(r=>path.join(cwd,r.name)))}.${legend} Visual instructions only:\n${prompt}`;
    const script = /\.[cm]?js$/i.test(bin);
    const started = Date.now();
    const env=host?subscriptionEnvironment(cwd):agentEnvironment(agent,process.env);
    if (script && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
    const input=codex ? instruction : JSON.stringify({event:'user',message:{content:instruction}})+'\n';
    const result=await runImageCli(script ? process.execPath : bin,script ? [bin,...args] : args,{cwd,env,signal,input});
    signal?.throwIfAborted();
    const sessions = new Set(),events=[];
    const stepDeltas = new Map();
    const stepBlocks = [];
    const collectBrainIds = text => {
      if (codex || typeof text !== 'string') return;
      for (const m of text.matchAll(/antigravity-cli(?:\\\\|[\\/])brain(?:\\\\|[\\/])([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/gi)) {
        sessions.add(m[1]);
      }
    };
    let failure, reply, permissionDenied = false;
    for (const line of result.stdout.split('\n')) {
      let e;
      try { e=JSON.parse(line); } catch { if (recoverEmpty && line.trim()) events.push(null); continue; }
      if (recoverEmpty) events.push(e);
      if (e.type==='thread.started') sessions.add(e.thread_id);
      if (e.event==='init') sessions.add(e.conversation_id || e.init?.conversation_id);
      if (e.step_update?.conversation_id) sessions.add(e.step_update.conversation_id);
      if (e.result?.conversation_id) sessions.add(e.result.conversation_id);
      const toolError = e.step_update?.tool_info?.error || e.step_update?.error;
      if (!codex && /permission check failed|denied permission|permission denied/i.test(toolError?.message || toolError)) permissionDenied = true;
      if (typeof e.step_update?.text_delta === 'string') {
        const key = e.step_update.step_index ?? 'default';
        stepDeltas.set(key,(stepDeltas.get(key) || '') + e.step_update.text_delta);
      }
      if (typeof e.step_update?.content === 'string') {
        stepBlocks.push(e.step_update.content);
        collectBrainIds(e.step_update.content);
      }
      for (const sub of e.step_update?.subagent_info?.subagents || []) {
        if (sub.type_name==='image-generator') sessions.add(sub.conversation_id);
      }
      if (e.type==='turn.failed' || e.type==='error') failure=e.error || e.message;
      if (e.item?.status==='failed' || e.item?.type==='error') failure=e.item.error || e.item.message;
      if (e.item?.type==='agent_message') reply=e.item.text;
      if (e.event==='result') {
        failure=e.result.error || failure;
        reply=e.result.response;
      }
    }
    const streamedText = [...stepDeltas.values(),...stepBlocks].join('\n');
    collectBrainIds(streamedText);
    collectBrainIds(reply);
    const root = codex ? path.join(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'),'generated_images') :
      path.join(os.homedir(),'.gemini','antigravity-cli','brain');
    // Some CLI wrappers finish before the generated file is visible. A
    // reported path only enables a short local wait. Never open that path
    // directly or broaden the session search.
    const reported=!result.code && !failure && !permissionDenied &&
      typeof reply==='string' && /\.(?:png|jpe?g|webp)\b/i.test(reply);
    const folders=[...sessions].filter(id=>uuid.test(id)).map(id=>path.join(root,id));
    const clean=recoverEmpty && result.code===0 && !result.stderr.trim() && !failure && !permissionDenied &&
      sessions.size===1 && folders.length===1 && cleanCodexExit(events,folders[0]);
    let incomplete=false,partial=false;
    for (const ms of clean || reported && folders.length?[0,120,300,600,1000]:[0]) {
      if (ms) await delay(ms,undefined,{signal});
      const images=new Map();
      for (const folder of folders) {
        const st=await fs.lstat(folder).catch(e=>{if (clean && e.code!=='ENOENT') throw e;});
        if (clean && st && !st.isDirectory()) throw Error('Invalid CLI session folder');
        if (!st?.isDirectory()) continue;
        for (const name of await fs.readdir(folder)) {
          if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
          const file=path.join(folder,name);
          const st=await fs.lstat(file);
          if (st.mtimeMs<started-1000) continue;
          if (!st.isFile() || st.nlink!==1 || st.size>maxBytes) throw Error('Invalid CLI image');
          if (st.size) images.set(file.toLowerCase(),file);
        }
      }
      if (images.size>1) throw Error('Ambiguous CLI image output');
      if (images.size===1) {
        const bytes=await fs.readFile(images.values().next().value,{signal});
        if (completeImage(bytes)) return {bytes};
        incomplete=true;
        partial=/^(89504e470d0a1a0a|ffd8|52494646)/.test(bytes.toString('hex',0,8));
      }
    }
    if (clean && (!incomplete || partial)) return {reason:'no_image',retryEmpty:true};
    if (incomplete) return {reason:'no_image',error:Error('Image validation failed: incomplete CLI output')};
    // agy can exit 0 with status SUCCESS but relay a failed image tool in its final reply or step updates.
    const replyLines = String(reply || '').trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    const terminal = replyLines.at(-1) || '';
    const terminalStop = /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+(?:400|401|403|404)\b|invalid (?:argument|request)\b|content (?:policy|blocked)\b|safety filter\b|unauthorized\b|forbidden\b)/i;
    const toolFailure = /^(?:(?:Encountered error in tool execution|Error):\s*)?(?:image failed to generate:|image generation failed[:.]|transport error\b|HTTP (?:429|503)\b|quota (?:exceeded|exhausted)\b|resource_exhausted\b|you(?:'ve| have) hit your usage limit|(?:配额|额度)(?:已)?(?:用尽|耗尽|不足))/i;
    const pickToolLine = lines => {
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i];
        if (!l || prompt.includes(l)) continue;
        if (terminalStop.test(l)) return '';
        if (toolFailure.test(l)) return l;
      }
      return '';
    };
    const hasTerminalReplyStop = replyLines.some(l => !prompt.includes(l) && terminalStop.test(l)) ||
      terminalStop.test(failure?.message || failure || '') ||
      (result.code && terminalStop.test(result.stderr || ''));
    const matchedReply = hasTerminalReplyStop ? '' : pickToolLine(replyLines);
    const matchedStep = !hasTerminalReplyStop && !matchedReply
      ? pickToolLine(streamedText.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))
      : '';
    const diagnostic = failure || (result.code && result.stderr.trim().split(/\r?\n/).at(-1)) || matchedReply || matchedStep;
    const reason = hasTerminalReplyStop ? null : capacityError(diagnostic);
    const terminalDiagnostic = hasTerminalReplyStop || Boolean(diagnostic && !reason);
    if (!codex) {
      const session = [...sessions].find(id=>uuid.test(id));
      const context = session ? ` (agy session: ${session})` : '';
      if (permissionDenied || /permission check failed|denied permission|permission denied/i.test(failure?.message || failure || terminal)) {
        return {reason:'permission',error:Error(`Antigravity image tool permission denied${context}; API not used`)};
      }
      if (terminal==='NATIVE_IMAGE_UNAVAILABLE' || failure?.message==='NATIVE_IMAGE_UNAVAILABLE')
        return {reason:'image_tool',error:Error(`Antigravity native image generation unavailable${context}; API not used`)};
      if (!prompt.includes(terminal) && /^-?\s*at ['"]\/ImagePaths['"]:\s*maxItems:\s*got \d+, want \d+$/i.test(terminal))
        return {reason:'reference_limit',error:Error(`Antigravity rejected the number of image references${context}; API not used`)};
      if (hasTerminalReplyStop) return {error:Error(`Antigravity returned no image (terminal error)${context}; API not used`)};
      if (!reason && session) return {error:Error(`Antigravity returned no image${context}; API not used`)};
    }
    return {reason, ...(terminalDiagnostic ? {terminal:true} : {})};
  }),slotOptions);
}

// Claim the whole API sequence once, before the first POST. Only confirmed
// capacity responses permit further POSTs inside that same invocation.
async function claimApi(scope,prompt,refs) {
  const turn = process.env.MORPHOGEM_IMAGE_TURN;
  if (!turn) return;
  const hash = createHash('sha256').update(JSON.stringify([scope,prompt]));
  for (const ref of refs) hash.update(ref.bytes);
  await fs.mkdir(turn,{recursive:true});
  const guard = path.join(turn,hash.digest('hex'));
  try { await fs.writeFile(guard,'',{flag:'wx'}); }
  catch (e) {
    if (e.code==='EEXIST') throw Error('API fallback already attempted this turn');
    throw e;
  }
}

async function retryUnavailable(result,attempt,hasNext,signal) {
  signal?.throwIfAborted();
  if (!hasNext || result.reason!=='503') return result;
  await delay(800 + Math.random()*400,undefined,{signal});
  try {
    const next = await attempt();
    signal?.throwIfAborted();
    if (next.bytes || next.reason) return next;
    if (next.terminal) return {reason:null};
    return result;
  } catch (e) {
    if (/^Antigravity returned no image\b/.test(e?.message) && !/\(terminal error\)/.test(e?.message)) return result;
    throw e;
  }
}

async function imageClient(id,detectOnly=false) {
  const {findAgyCliExecutable}=await import('../server/server-agy-cli.mjs');
  // Don't open a legacy binding for a fallback that may never be used.
  return detectOnly?subscriptionClient({id},findAgyCliExecutable):profileAgent(id,findAgyCliExecutable);
}

async function explicitImage(routes,cwd,prompt,refs,host,profiles) {
  const signal=host?.signal;
  let claimed = false, reason, cliOnly = false;
  for (const [index,route] of routes.entries()) {
    signal?.throwIfAborted();
    if (cliOnly && !route.startsWith('cli:')) continue;
    const id = route.slice(4);
    const profile=profiles?.get(route);
    let attempt;
    if (route.startsWith('cli:') && protocols.has(id)) {
      const agent = host?profile:await imageClient(id);
      const recoverEmpty=routes.length===1 && id==='codex' && typeof host?.effect==='function' &&
        ['front','left','right','top','back','bottom'].includes(host.imageView);
      attempt = ()=>viaCli(agent,cwd,prompt,refs,host,recoverEmpty);
    } else if (route.startsWith('api:')) {
      const channel = await getProviderSecret(id);
      signal?.throwIfAborted();
      if (!channel?.enabled || channel.capability!=='image' || !['openai_image','gemini_image'].includes(channel.protocol) ||
          !channel.model?.trim() || !channel.apiKey?.trim() || (profile && !sameImageChannel(profile,channel)))
        throw Error(`${route} unavailable`);
      if (!host && !claimed) {
        await claimApi('configured',prompt,refs);
        claimed = true;
      }
      attempt = ()=>imageAttempt(host,'api',id,async()=>{
        signal?.throwIfAborted();
        try { return await viaApi(channel,prompt,refs,signal); }
        catch (e) {
          signal?.throwIfAborted();
          if (!(e instanceof ImageHttpError)) throw Error(`${route} failed`);
          const reason = capacityError(e);
          if (!reason) return {reason:[401,403].includes(e.status)?'api_auth':'api_rejected',
            error:Error(`${route} failed ${e.message}`)};
          return {reason};
        }
      },channel.protocol);
    } else throw Error('Invalid image route');
    const later=routes.slice(index+1);
    const hasCli=later.some(r=>r.startsWith('cli:'));
    const hasNext=cliOnly?hasCli:later.length>0;
    let result;
    try {
      result = await retryUnavailable(await attempt(),attempt,hasNext,signal);
      // Settle each attempt separately. Only the same single subscription
      // route can return retryEmpty, never a paid route or another view.
      if (result.retryEmpty) {
        signal?.throwIfAborted();
        result=await attempt();
      }
    } catch (e) {
      // Parallel views can race for the last image reservation. Only a
      // confirmed pre-send refusal may move this request to a configured CLI.
      if (!host || !route.startsWith('api:') || !hasCli ||
          e.code!=='BUDGET_EXHAUSTED' || e.field!=='image_api') throw e;
      cliOnly=true;
      reason='image_api';
      continue;
    }
    if (result.bytes) return {bytes:result.bytes,channel:id,reason};
    if (!hasNext || !result.reason) {
      const failure=Error(`${route} failed: ${result.reason || 'no image'}`);
      if (host) failure.code='PROVIDER_UNAVAILABLE';
      throw failure;
    }
    reason = result.reason;
  }
  throw Error('No configured image routes');
}

async function legacyImage(id,cwd,prompt,refs) {
  const {findAgyCliExecutable} = await import('../server/server-agy-cli.mjs');
  const legacyBin = process.env.MORPHOGEM_IMAGE_CLI===id && process.env.MORPHOGEM_IMAGE_BIN;
  const agent = await profileAgent(id,findAgyCliExecutable,legacyBin);
  const attempt = ()=>viaCli(agent,cwd,prompt,refs);
  const first = await attempt();
  if (first.bytes) return {bytes:first.bytes,channel:id};
  const protocol = protocols.get(id);
  const channel = first.reason && await configured(protocol);
  const {bytes,reason} = await retryUnavailable(first,attempt,channel);
  if (bytes) return {bytes,channel:id};
  if (!channel || !reason) throw Error(`${id} CLI: ${reason || 'no image'}; API not used`);
  await claimApi(id,prompt,refs);
  try {
    const result=await viaApi(channel,prompt,refs);
    if (result.error) throw result.error;
    return {bytes:result.bytes,channel:protocol,reason};
  }
  catch (e) { throw Error(`${id} CLI: ${reason}; ${protocol} failed${e instanceof ImageHttpError?' '+e.message:''}`); }
}

export async function generateImage(id,manifest,host=null) {
  host?.signal?.throwIfAborted();
  if (id!=='configured' && !protocols.has(id)) throw Error('Expected configured, codex or antigravity');
  const root = await fs.realpath(host?.root || process.env.MORPHOGEM_IMAGE_ROOT || process.cwd());
  async function input(file) {
    const resolved = await fs.realpath(file);
    const rel = path.relative(root,resolved);
    const st = await fs.lstat(resolved);
    if (path.isAbsolute(rel) || rel.startsWith('..') || !st.isFile() || st.nlink!==1 || st.size>maxBytes) throw Error('Invalid image input');
    return resolved;
  }
  const file = await input(manifest);
  const dir = path.dirname(file);
  const {prompt,references=[],output} = JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
  if (typeof prompt!=='string' || !prompt.trim() || prompt.length>32000 || !Array.isArray(references) || references.length>5 ||
      typeof output!=='string' || !/^[\w-][\w.-]{0,110}\.png$/i.test(output)) throw Error('Invalid image request');
  const dest = path.join(dir,output);
  if (await fs.lstat(dest).catch(()=>null)) throw Error('Output already exists');
  const routes = await imageRoutes();
  if (!host && routes===null && id==='configured') throw Error('No configured image routes');
  const cwd = await fs.mkdtemp(path.join(productionTempRoot(),'mg-image-'));
  try {
    const refs = [];
    for (const source of references) {
      const ext = path.extname(source).toLowerCase();
      if (!/^\.(?:png|jpe?g|webp)$/.test(ext)) throw Error('Invalid reference format');
      const bytes = await fs.readFile(await input(path.resolve(dir,source)));
      const name = `ref${refs.length}${ext}`;
      await fs.writeFile(path.join(cwd,name),bytes);
      refs.push({name,bytes,mime:`image/${ext.slice(1).replace(/^jpg$/,'jpeg')}`});
    }
    const request=()=>hostImage(host,prompt,refs,cwd,routes);
    const {bytes,channel,reason} = host ? await (host.waitForImage?host.waitForImage(request):request()) : routes===null ? await legacyImage(id,cwd,prompt,refs) :
      await explicitImage(routes,cwd,prompt,refs);
    host?.signal?.throwIfAborted();
    if (bytes.length>maxBytes) throw Error('Oversized image');
    const raw = path.join(cwd,'raw');
    await fs.writeFile(raw,bytes,{flag:'wx'});
    try { await runVisionScript('validate-agy-image',[raw,raw+'.png'],{timeoutMs:30000,signal:host?.signal}); }
    catch (e) { host?.signal?.throwIfAborted(); if(e.code==='WORKER_FAILED') throw Error('Image validation failed'); throw e; }
    host?.signal?.throwIfAborted();
    await fs.copyFile(raw+'.png',dest,fs.constants.COPYFILE_EXCL);
    return {output,channel,reason};
  } finally { await fs.rm(cwd,{force:true,recursive:true}); }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  generateImage(process.argv[2],process.argv[3]).then(console.log).catch(e=>{console.error(e.message);process.exitCode=1;});
}

const sameImageChannel=(profile,p)=>p.model===profile.model && p.protocol===profile.protocol && p.baseUrl===profile.baseUrl;
async function productionRoutes(routes,{cliOnly=false,requireFeeApproval=false}={}) {
  // A zero image allowance can still use an explicitly selected subscription.
  if (cliOnly) {
    routes=(routes??[]).filter(route=>route.startsWith('cli:'));
    if (!routes.length) throw Object.assign(Error('BUDGET_EXHAUSTED'),{code:'BUDGET_EXHAUSTED',field:'image_api'});
  }
  const profiles=new Map();
  const providers=(!routes?.length || routes.some(r=>r.startsWith('api:'))?(await aiKeys('list')).providers:[])
    .filter(p=>p.enabled && p.configured && p.model?.trim() && p.capability==='image' &&
      p.baseUrl?.startsWith('https://') && ['openai_image','gemini_image'].includes(p.protocol));
  // Filter missing local routes before trying any generation. Once a request
  // starts, only explicitImage's confirmed capacity errors permit failover.
  if (!routes?.length && providers.length) profiles.set('api:'+providers[0].id,providers[0]);
  for (const route of routes??[]) {
    const id=route.slice(4);
    if (route.startsWith('cli:') && protocols.has(id)) {
      const agent=await imageClient(id,true);
      if (agent.bin) profiles.set(route,agent);
    } else if (route.startsWith('api:')) {
      const p=providers.find(p=>p.id===id);
      if (p) profiles.set(route,p);
    }
  }
  // Filter before entering the retry loop. A declined fee is not a failed
  // provider request and must not consume an attempt or change the saved order.
  if (requireFeeApproval && profiles.size) {
    for (const route of profiles.keys()) if (route.startsWith('api:')) profiles.delete(route);
    if (!profiles.size) throw Object.assign(Error('APPROVAL_REQUIRED'),{code:'APPROVAL_REQUIRED'});
  }
  if (!profiles.size) throw Object.assign(Error('PROVIDER_UNAVAILABLE'),{code:'PROVIDER_UNAVAILABLE'});
  return profiles;
}

export async function productionImageChannel(policy={}) {
  const profiles=await productionRoutes(await imageRoutes(),policy);
  const [route,profile]=profiles.entries().next().value;
  return route.startsWith('cli:')?{id:profile.id,model:profile.model,capability:'image',track:'cli'}:profile;
}
async function hostImage(host,prompt,refs,cwd,routes) {
  host.signal?.throwIfAborted();
  const profiles=await productionRoutes(routes,host);
  return explicitImage([...profiles.keys()],cwd,prompt,refs,host,profiles);
}
