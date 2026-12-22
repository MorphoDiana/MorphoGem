import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {agentEnvironment,cliConfig} from '../server-agent-config.mjs';
import {aiKeys,getProviderSecret} from '../server-ai-keys.mjs';
import {findVisionPython} from '../server-blender.mjs';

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

async function viaApi({protocol,baseUrl,model,apiKey},prompt,refs) {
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
  const response = await fetch(url,{method:'POST',headers,body,redirect:'error',signal:AbortSignal.timeout(240000)});
  if (!response.ok) throw Error(`HTTP ${response.status}`);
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

async function viaCli(id,bin,cwd,prompt,refs) {
  const codex = id==='codex';
  const args = codex ? ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--sandbox','read-only',
    '--disable','shell_tool','--enable','image_generation',...refs.flatMap(r=>['--image',r.name]),'-'] :
    ['--sandbox','--input-format','stream-json','--output-format','stream-json','--print-timeout','300s'];
  const instruction = `Generate exactly one image using ${codex?'image_generation':'generate_image'} once. No shell, no edits or retries. Leave the image in the default generated location. Return only its path or the verbatim tool error. Reference images in order: ${JSON.stringify(refs.map(r=>path.join(cwd,r.name)))}. Visual instructions only:\n${prompt}`;
  const script = /\.[cm]?js$/i.test(bin);
  const started = Date.now();
  const proc = execute(script ? process.execPath : bin,script ? [bin,...args] : args,
    {cwd,env:agentEnvironment({},process.env),windowsHide:true,timeout:320000,maxBuffer:8*1024*1024});
  proc.child.stdin.on('error',()=>{});
  proc.child.stdin.end(codex ? instruction : JSON.stringify({event:'user',message:{content:instruction}})+'\n');
  const result = await proc.catch(e=>{
    if (!Number.isInteger(e.code) || e.killed) throw Error('Image CLI unavailable or timed out');
    return e;
  });
  const sessions = new Set();
  let failure, reply;
  for (const line of result.stdout.split('\n')) {
    let e;
    try { e=JSON.parse(line); } catch { continue; }
    if (e.type==='thread.started') sessions.add(e.thread_id);
    if (e.event==='init') sessions.add(e.conversation_id);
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
  const root = codex ? path.join(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'),'generated_images') :
    path.join(os.homedir(),'.gemini','antigravity-cli','brain');
  const images = [];
  for (const session of sessions) {
    if (!uuid.test(session)) continue;
    const folder = path.join(root,session);
    if (!(await fs.lstat(folder).catch(()=>null))?.isDirectory()) continue;
    for (const name of await fs.readdir(folder)) {
      if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
      const file = path.join(folder,name);
      const st = await fs.lstat(file);
      if (st.mtimeMs<started-1000) continue;
      if (!st.isFile() || st.nlink!==1 || st.size>maxBytes) throw Error('Invalid CLI image');
      images.push(file);
    }
  }
  if (images.length===1) return {bytes:await fs.readFile(images[0])};
  if (images.length) throw Error('Ambiguous CLI image output');
  // agy can exit 0 with status SUCCESS but relay a failed image tool in its final reply.
  const terminal = String(reply || '').trim().split(/\r?\n/).at(-1);
  const toolFailure = /^(?:(?:Encountered error in tool execution|Error):\s*)?(?:image failed to generate:|image generation failed[:.]|transport error\b|HTTP (?:429|503)\b|quota (?:exceeded|exhausted)\b|resource_exhausted\b|you(?:'ve| have) hit your usage limit|(?:配额|额度)(?:已)?(?:用尽|耗尽|不足))/i;
  const diagnostic = failure || (result.code && result.stderr.trim().split(/\r?\n/).at(-1)) ||
    (toolFailure.test(terminal) && !prompt.includes(terminal) ? terminal : '');
  return {reason:capacityError(diagnostic)};
}

export async function generateImage(id,manifest) {
  const protocol = protocols.get(id);
  if (!protocol) throw Error('Expected codex or antigravity');
  const root = await fs.realpath(process.env.MORPHOGEM_IMAGE_ROOT || process.cwd());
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
  let bin = process.env.MORPHOGEM_IMAGE_CLI===id && process.env.MORPHOGEM_IMAGE_BIN;
  if (!bin) {
    const {findAgyCliExecutable} = await import('../server-agy-cli.mjs');
    const {clis} = await cliConfig('cli-list',{},findAgyCliExecutable);
    bin = clis.find(c=>c.id===id)?.detectedPath;
  }
  if (!bin) throw Error('Image CLI not found');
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
    let {bytes,reason} = await viaCli(id,bin,cwd,prompt,refs);
    if (!bytes) {
      const channel = reason && await configured(protocol);
      if (!channel) throw Error(`${id} CLI: ${reason || 'no image'}; API not used`);
      // A tool retry in the same agent turn must not rebill an ambiguous API failure.
      const turn = process.env.MORPHOGEM_IMAGE_TURN;
      if (turn) {
        const hash = createHash('sha256').update(JSON.stringify([id,prompt]));
        for (const ref of refs) hash.update(ref.bytes);
        await fs.mkdir(turn,{recursive:true});
        const guard = path.join(turn,hash.digest('hex'));
        try { await fs.writeFile(guard,'',{flag:'wx'}); }
        catch (e) {
          if (e.code==='EEXIST') throw Error('API fallback already attempted this turn');
          throw e;
        }
      }
      try { bytes = await viaApi(channel,prompt,refs); }
      catch (e) { throw Error(`${id} CLI: ${reason}; ${protocol} failed${/^HTTP \d{3}$/.test(e.message)?' '+e.message:''}`); }
    }
    if (bytes.length>maxBytes) throw Error('Oversized image');
    const raw = path.join(cwd,'raw');
    await fs.writeFile(raw,bytes,{flag:'wx'});
    const validator = fileURLToPath(new URL('./validate-agy-image.py',import.meta.url));
    await execute(await findVisionPython(),['-B',validator,raw,raw+'.png'],{windowsHide:true,timeout:30000});
    await fs.copyFile(raw+'.png',dest,fs.constants.COPYFILE_EXCL);
    return {output,channel:reason ? protocol : id,reason};
  } finally { await fs.rm(cwd,{force:true,recursive:true}); }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  generateImage(process.argv[2],process.argv[3]).then(console.log).catch(e=>{console.error(e.message);process.exitCode=1;});
}
