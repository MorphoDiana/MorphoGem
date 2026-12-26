import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {agentEnvironment,imageRoutes,profileAgent} from '../server-agent-config.mjs';
import {aiKeys,getProviderSecret} from '../server-ai-keys.mjs';
import {runVisionScript, withFileWriteLock} from '../server-blender.mjs';

const execute = promisify(execFile);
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
  const json = JSON.parse(Buffer.concat(chunks).toString());
  const data = protocol==='openai_image' ? json.data?.[0]?.b64_json :
    json.candidates?.[0]?.content?.parts?.find(p=>p.inlineData?.data)?.inlineData.data;
  if (typeof data!=='string') throw Error('No image');
  return Buffer.from(data,'base64');
}

export async function withCliSlot({id,bin},fn,{timeoutMs = 8 * 340000, slotDir = os.tmpdir()} = {}) {
  const key = createHash('sha256').update(`${id}\0${bin}`).digest('hex').slice(0,16);
  const slotTarget = path.join(slotDir, `mg-img-slot-${key}.json`);
  try {
    return await withFileWriteLock(slotTarget, fn, {timeoutMs, coordinationOnly: true});
  } catch (err) {
    if (err?.code === 'EBUSY') {
      throw Error('Image CLI queue timed out');
    }
    throw err;
  }
}

async function viaCli(agent,cwd,prompt,refs) {
  return withCliSlot(agent, async () => {
    const {id,bin,model} = agent;
    const modelArgs = model ? ['--model',model] : [];
    const codex = id==='codex';
    const args = codex ? ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--sandbox','read-only',
      '--disable','shell_tool','--enable','image_generation',...modelArgs,...refs.flatMap(r=>['--image',r.name]),'-'] :
      ['--sandbox','--input-format','stream-json','--output-format','stream-json','--print-timeout','300s',...modelArgs];
    const generator = codex ? 'image_generation once.' : `only Antigravity's built-in image-generator subagent (native generate_image) once. Do not inspect or invoke MCP servers, external gateways, Google Flow tools (such as api_image_status or open_control_panel), or Blender tools, even if named generate_image or mentioned in user rules, and even if quota, rate-limit, or 503 occurs. On any quota/503/tool error, stop immediately without calling status tools and output the raw error verbatim. If native image generation is unavailable, return only NATIVE_IMAGE_UNAVAILABLE.`;
    const instruction = `Generate exactly one image using ${generator} No shell, no edits or retries. Leave the image in the default generated location. Return only its path or the verbatim tool error. Reference images in order: ${JSON.stringify(refs.map(r=>path.join(cwd,r.name)))}. Visual instructions only:\n${prompt}`;
    const script = /\.[cm]?js$/i.test(bin);
    const started = Date.now();
    const proc = execute(script ? process.execPath : bin,script ? [bin,...args] : args,
      {cwd,env:agentEnvironment(agent,process.env),windowsHide:true,timeout:320000,maxBuffer:8*1024*1024});
    proc.child.stdin.on('error',()=>{});
    proc.child.stdin.end(codex ? instruction : JSON.stringify({event:'user',message:{content:instruction}})+'\n');
    const result = await proc.catch(e=>{
      if (!Number.isInteger(e.code) || e.killed) throw Error('Image CLI unavailable or timed out');
      return e;
    });
    const sessions = new Set();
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
      try { e=JSON.parse(line); } catch { continue; }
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
    const images = [];
    const seenFiles = new Set();
    for (const session of sessions) {
      if (!uuid.test(session)) continue;
      const folder = path.join(root,session);
      if (!(await fs.lstat(folder).catch(()=>null))?.isDirectory()) continue;
      for (const name of await fs.readdir(folder)) {
        if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
        const file = path.join(folder,name);
        const norm = file.toLowerCase();
        if (seenFiles.has(norm)) continue;
        const st = await fs.lstat(file);
        if (st.mtimeMs<started-1000) continue;
        if (!st.isFile() || st.nlink!==1 || st.size>maxBytes) throw Error('Invalid CLI image');
        seenFiles.add(norm);
        images.push(file);
      }
    }
    if (images.length===1) return {bytes:await fs.readFile(images[0])};
    if (images.length) throw Error('Ambiguous CLI image output');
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
        throw Error(`Antigravity image tool permission denied${context}; API not used`);
      }
      if (terminal==='NATIVE_IMAGE_UNAVAILABLE' || failure?.message==='NATIVE_IMAGE_UNAVAILABLE') throw Error(`Antigravity native image generation unavailable${context}; API not used`);
      if (hasTerminalReplyStop) throw Error(`Antigravity returned no image (terminal error)${context}; API not used`);
      if (!reason && session) throw Error(`Antigravity returned no image${context}; API not used`);
    }
    return {reason, ...(terminalDiagnostic ? {terminal:true} : {})};
  });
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

async function retryUnavailable(result,attempt,hasNext) {
  if (!hasNext || result.reason!=='503') return result;
  await delay(800 + Math.random()*400);
  try {
    const next = await attempt();
    if (next.bytes || next.reason) return next;
    if (next.terminal) return {reason:null};
    return result;
  } catch (e) {
    if (/^Antigravity returned no image\b/.test(e?.message) && !/\(terminal error\)/.test(e?.message)) return result;
    throw e;
  }
}

async function explicitImage(routes,cwd,prompt,refs) {
  let claimed = false, reason;
  for (const [index,route] of routes.entries()) {
    const id = route.slice(4);
    let attempt;
    if (route.startsWith('cli:') && protocols.has(id)) {
      const {findAgyCliExecutable} = await import('../server-agy-cli.mjs');
      const agent = await profileAgent(id,findAgyCliExecutable);
      attempt = ()=>viaCli(agent,cwd,prompt,refs);
    } else if (route.startsWith('api:')) {
      const channel = await getProviderSecret(id);
      if (!channel?.enabled || channel.capability!=='image' || !['openai_image','gemini_image'].includes(channel.protocol) ||
          !channel.model?.trim() || !channel.apiKey?.trim()) throw Error(`${route} unavailable`);
      if (!claimed) {
        await claimApi('configured',prompt,refs);
        claimed = true;
      }
      attempt = async ()=>{
        try { return {bytes:await viaApi(channel,prompt,refs)}; }
        catch (e) {
          if (!(e instanceof ImageHttpError)) throw Error(`${route} failed`);
          const reason = capacityError(e);
          if (!reason) throw Error(`${route} failed ${e.message}`);
          return {reason};
        }
      };
    } else throw Error('Invalid image route');
    const hasNext = index+1<routes.length;
    const result = await retryUnavailable(await attempt(),attempt,hasNext);
    if (result.bytes) return {bytes:result.bytes,channel:id,reason};
    if (!hasNext || !result.reason) throw Error(`${route} failed: ${result.reason || 'no image'}`);
    reason = result.reason;
  }
  throw Error('No configured image routes');
}

async function legacyImage(id,cwd,prompt,refs) {
  const {findAgyCliExecutable} = await import('../server-agy-cli.mjs');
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
  try { return {bytes:await viaApi(channel,prompt,refs),channel:protocol,reason}; }
  catch (e) { throw Error(`${id} CLI: ${reason}; ${protocol} failed${e instanceof ImageHttpError?' '+e.message:''}`); }
}

export async function generateImage(id,manifest,host=null) {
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
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'mg-image-'));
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
    const {bytes,channel,reason} = host ? await hostImage(host,prompt,refs) : routes===null ? await legacyImage(id,cwd,prompt,refs) :
      await explicitImage(routes,cwd,prompt,refs);
    if (bytes.length>maxBytes) throw Error('Oversized image');
    const raw = path.join(cwd,'raw');
    await fs.writeFile(raw,bytes,{flag:'wx'});
    try { await runVisionScript('validate-agy-image',[raw,raw+'.png'],{timeoutMs:30000}); }
    catch (e) { if(e.code==='WORKER_FAILED') throw Error('Image validation failed'); throw e; }
    await fs.copyFile(raw+'.png',dest,fs.constants.COPYFILE_EXCL);
    return {output,channel,reason};
  } finally { await fs.rm(cwd,{force:true,recursive:true}); }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  generateImage(process.argv[2],process.argv[3]).then(console.log).catch(e=>{console.error(e.message);process.exitCode=1;});
}

export async function productionImageChannel() {
  const routes=await imageRoutes();
  const {providers}=await aiKeys('list');
  const p=routes?providers.find(p=>'api:'+p.id===routes[0]):
    providers.find(p=>p.capability==='image' && p.enabled && p.configured && ['openai_image','gemini_image'].includes(p.protocol));
  if(!p?.enabled || !p.configured || !p.model || p.capability!=='image' || !p.baseUrl.startsWith('https://') ||
    !['openai_image','gemini_image'].includes(p.protocol)) throw Object.assign(Error('PROVIDER_UNAVAILABLE'),{code:'PROVIDER_UNAVAILABLE'});
  return p;
}
async function hostImage(host,prompt,refs) {
  const profile=await productionImageChannel();
  const p=await getProviderSecret(profile.id);
  if(!p?.enabled || !p.apiKey || p.capability!=='image' || p.model!==profile.model ||
    p.protocol!==profile.protocol || p.baseUrl!==profile.baseUrl) throw Error('PROVIDER_UNAVAILABLE');
  host.signal.throwIfAborted();
  return {bytes:await viaApi(p,prompt,refs,host.signal),channel:profile.id};
}
