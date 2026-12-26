import {spawn} from 'node:child_process';
import {createCipheriv, createDecipheriv, randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {digest,guard,parseFrame} from '../scripts/master-schema.mjs';
import {resolveSettingsFilePath} from './server-blender.mjs';

const protocols = {
  dialogue: ['openai', 'anthropic', 'gemini', 'ollama'],
  multimodal: ['openai', 'anthropic', 'gemini', 'ollama'],
  image: ['openai_image', 'gemini_image', 'mcp_image'],
  model3d: ['tripo', 'meshy', 'openai'],
};
const presets = {tripo: ['v3.1-20260211', 'v3.0-20250812'], meshy: ['meshy-5', 'meshy-4', 'meshy-3-turbo']};
const openai = 'https://api.openai.com/v1';
const google = 'https://generativelanguage.googleapis.com';
function keyInfo(protocol) {
  const requiresKey = !['ollama', 'mcp_image'].includes(protocol);
  return {requiresKey, placeholder: requiresKey ? 'API Key' : '可选密钥'};
}
function template(templateId, label, baseUrl, model, protocol = 'openai', capability = 'dialogue') {
  return {templateId, label, capability, protocol, baseUrl, model, ...keyInfo(protocol)};
}
const templates = [
  template('deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat'),
  template('siliconflow', 'SiliconFlow', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen2.5-72B-Instruct'),
  template('dashscope', '通义千问', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'),
  template('zhipu', '智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-4-plus'),
  template('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'anthropic/claude-3.7-sonnet'),
  template('openai_official', 'OpenAI', openai, 'gpt-4o-mini'),
  template('anthropic_official', 'Anthropic', 'https://api.anthropic.com', 'claude-3-7-sonnet-latest', 'anthropic'),
  template('gemini_official', 'Google AI Studio', google, 'gemini-2.5-flash', 'gemini'),
  template('local_ollama', 'Ollama / LM Studio', 'http://127.0.0.1:11434/v1', 'qwen2.5:14b', 'ollama'),
  template('vision_compat', 'OpenAI 视觉兼容', openai, 'gpt-4o', 'openai', 'multimodal'),
  template('openai_image_official', 'OpenAI Image', openai, 'gpt-image-1', 'openai_image', 'image'),
  template('gemini_image_official', 'Gemini Image', google, 'gemini-2.5-flash-image', 'gemini_image', 'image'),
  template('mcp_image_custom', 'MCP 生图 (HTTP)', 'http://127.0.0.1:8188/mcp', 'generate_image', 'mcp_image', 'image'),
];
function builtin(id, name, source, overrides = {}) {
  const {protocol, capability, baseUrl, model} = typeof source === 'string' ? templates.find(t => t.templateId === source) : source;
  return {id, name, protocol, capability, baseUrl, model, enabled: false, ...overrides};
}
const defaults = [
  builtin('openai_compatible', '兼容对话接口', 'deepseek'),
  builtin('local_engine', '本地对话引擎', 'local_ollama'),
  builtin('tripo_api', 'Tripo3D', {protocol: 'tripo', capability: 'model3d', baseUrl: 'https://openapi.tripo3d.ai/v3', model: presets.tripo[0]}),
  builtin('meshy_api', 'Meshy', {protocol: 'meshy', capability: 'model3d', baseUrl: 'https://api.meshy.ai/openapi/v2', model: 'meshy-4'}),
  builtin('vision_reviewer', '视觉审阅', 'openrouter', {capability: 'multimodal', model: 'google/gemini-2.5-flash'}),
  builtin('openai_image', 'OpenAI 生图', 'openai_image_official'),
  builtin('gemini_image', 'Gemini 生图', 'gemini_image_official'),
  builtin('mcp_image', 'MCP 生图', 'mcp_image_custom', {baseUrl: ''}),
];

class ConfigError extends Error {}
function check(condition, message = '渠道参数无效') {
  if (!condition) throw new ConfigError(message);
}
function text(value, limit = 256) {
  check(typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value));
  return value.trim();
}
function endpoint(raw) {
  const value = text(raw, 2048);
  const error = '请填写 HTTPS 接口地址（本机可用 HTTP），不含凭据、参数或片段';
  check(URL.canParse(value) && /^https?:\/\//i.test(value) && !/[\\?#@\s]/.test(value), error);
  const url = new URL(value);
  check(url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), error);
  return url.href.replace(/\/+$/, '');
}
function storePath() {
  return path.join(path.dirname(resolveSettingsFilePath()), 'ai-keys.json');
}

// PowerShell receives only a fixed program on argv. Input and output are base64 over pipes.
function dpapi(data, decrypt) {
  const program = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
    $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());
    $out=[Security.Cryptography.ProtectedData]::${decrypt ? 'Unprotect' : 'Protect'}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);
    [Console]::Out.Write([Convert]::ToBase64String($out))`;
  return new Promise((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', program], {
      windowsHide: true, timeout: 10000, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', code => code === 0 && output ? resolve(Buffer.from(output, 'base64')) : reject(new Error()));
    child.stdin.end(data.toString('base64'));
  });
}

// POSIX: a separate owner-only wrapping key. Never regenerate on decrypt or accept plaintext.
async function wrappingKey(file, create) {
  const keyFile = `${file}.key`;
  if (create) {
    try { await fs.writeFile(keyFile, randomBytes(32), {flag: 'wx', mode: 0o600}); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const stat = await fs.lstat(keyFile);
  check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size === 32, '密钥文件权限或格式无效');
  return fs.readFile(keyFile);
}
function binding({id, protocol, baseUrl}) {
  return JSON.stringify([id, protocol, baseUrl]);
}
async function seal(file, provider, key) {
  const data = Buffer.from(JSON.stringify([binding(provider), key]));
  if (process.platform === 'win32') return (await dpapi(data, false)).toString('base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await wrappingKey(file, true), iv);
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
async function unseal(file, provider) {
  if (!provider.sealed) return '';
  const bytes = Buffer.from(provider.sealed, 'base64');
  let data;
  if (process.platform === 'win32') data = await dpapi(bytes, true);
  else {
    const cipher = createDecipheriv('aes-256-gcm', await wrappingKey(file, false), bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(-16));
    data = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  }
  const [bound, key] = JSON.parse(data);
  check(bound === binding(provider), '渠道地址或协议已变化，请重新输入密钥');
  return key;
}

async function load(file) {
  try {
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    check(state.version === 1 && Array.isArray(state.entries), '渠道文件格式无效');
    return state;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return {version: 1, entries: [], activeLlm: null};
  }
}
// Serialize the whole read-modify-rename, including across server processes. Readers see snapshots.
async function update(file, change) {
  await fs.mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const lock = `${file}.lock`;
  const deadline = Date.now() + 30000;
  for (;;) {
    try { await fs.mkdir(lock); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      check(Date.now() < deadline, '渠道配置正忙，请稍后重试');
      await delay(25);
    }
  }
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const state = await load(file);
    await change(state);
    const result = listing(state);
    state.activeLlm = result.activeLlm;
    await fs.writeFile(tmp, JSON.stringify(state), {flag: 'wx', mode: 0o600});
    await fs.rename(tmp, file);
    return result;
  } finally {
    await fs.rm(tmp, {force: true}).catch(() => {});
    await fs.rmdir(lock);
  }
}
function lookup(state, id) {
  return state.entries.find(p => p.id === id) ?? defaults.find(p => p.id === id);
}
function listing(state) {
  const all = new Map(defaults.map(p => [p.id, p]));
  for (const p of state.entries) all.set(p.id, p);
  const providers = Array.from(all.values(), p => {
    const {id, name, capability, protocol, baseUrl, model, enabled} = p;
    const spec = defaults.find(d => d.id === id);
    const info = keyInfo(protocol);
    return {
      id, name, capability, protocol, baseUrl, model, enabled, ...info,
      shortName: name.slice(0, 24), kind: ({dialogue: 'llm', model3d: '3d'})[capability] ?? capability,
      builtin: !!spec, defaultBaseUrl: spec?.baseUrl ?? baseUrl, defaultModel: spec?.model ?? model,
      ...(p.pendingKey && {pendingKey:true}),
      configured: !p.pendingKey && !!baseUrl && (info.requiresKey ? !!p.sealed : state.entries.includes(p)),
      maskedKey: p.sealed ? '••••••••' : null, cachedModels: p.cachedModels ?? [], hint: '',
    };
  });
  const ready = providers.filter(p => ['dialogue','multimodal'].includes(p.capability) && p.enabled && p.configured);
  const activeLlm = ready.find(p => p.id === state.activeLlm)?.id ?? ready[0]?.id ?? null;
  for (const p of providers) p.isActive = p.id === activeLlm;
  return {providers, templates: structuredClone(templates), activeLlm};
}
function draft(state, body) {
  const id = body.id || `custom_${randomUUID()}`;
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id));
  const old = lookup(state, id);
  const template = templates.find(t => t.templateId === body.templateId);
  check(!body.templateId || template, '未知渠道模板');
  const source = template ?? old;
  const protocol = body.protocol ?? source?.protocol ?? 'openai';
  const capability = body.capability ?? source?.capability ?? Object.keys(protocols).find(c => protocols[c].includes(protocol));
  check(typeof capability === 'string' && Object.hasOwn(protocols, capability) && protocols[capability].includes(protocol), '渠道类型和协议不匹配');
  const baseUrl = endpoint(body.baseUrl ?? source?.baseUrl ?? '');
  const name = text(body.name ?? template?.label ?? old?.name ?? protocol, 96);
  const model = text(body.model ?? source?.model ?? '');
  const enabled = body.enabled ?? state.entries.find(p => p.id === id)?.enabled ?? true;
  check(name && typeof enabled === 'boolean' && typeof (body.makeActive ?? false) === 'boolean');
  const key = text(body.apiKey ?? '', 4096);
  check(!key || /^[!-~]{4,4096}$/.test(key), '密钥格式无效');
  const provider = {id, name, capability, protocol, baseUrl, model, enabled, revision:randomUUID()};
  if (!key && old?.sealed) {
    check(binding(old) === binding(provider), '更换地址或协议时须重新填写密钥，或先删除原配置');
    provider.sealed = old.sealed;
  }
  if (!key && old && binding(old) === binding(provider)) provider.cachedModels = old.cachedModels;
  return {provider, key};
}

async function request(url, headers, rpc) {
  const response = await fetch(url, {
    headers, redirect: 'error', signal: AbortSignal.timeout(15000),
    ...(rpc ? {method: 'POST', body: JSON.stringify(rpc)} : {}),
  });
  check(response.ok && !response.redirected, '接口请求失败，请检查地址及密钥');
  const payload = await response.json();
  check(payload && !payload.error, '接口未返回有效结果');
  return payload;
}
async function probe({protocol, baseUrl}, key, action) {
  if (presets[protocol] && action === 'models') return [...presets[protocol]];
  check(key || !keyInfo(protocol).requiresKey, '请先填写 API Key');
  let url = baseUrl;
  let headers = key ? {Authorization: `Bearer ${key}`} : {};
  let rpc;
  switch (protocol) {
    case 'tripo': url += '/account/balance'; break;
    case 'meshy': url += '/text-to-3d?page_size=1'; break;
    case 'anthropic':
      headers = {'x-api-key': key, 'anthropic-version': '2023-06-01'};
      url += url.endsWith('/v1') ? '/models' : '/v1/models';
      break;
    case 'gemini': case 'gemini_image':
      headers = {'x-goog-api-key': key};
      url += /\/v1(beta)?$/.test(url) ? '/models' : '/v1beta/models';
      break;
    case 'ollama': url += url.endsWith('/v1') ? '/models' : '/v1/models'; break;
    case 'mcp_image':
      headers['Content-Type'] = 'application/json';
      headers.Accept = 'application/json, text/event-stream';
      rpc = {jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}};
      break;
    default: if (!url.endsWith('/models')) url += '/models';
  }
  let payload;
  try { payload = await request(url, headers, rpc); }
  catch (e) { if (protocol !== 'ollama') throw e; }
  if (protocol === 'ollama' && !payload?.data?.length && !payload?.models?.length) {
    payload = await request(`${baseUrl.replace(/\/v1$/, '')}/api/tags`, headers);
  }
  if (presets[protocol]) return [];
  const rows = payload.data ?? payload.models ?? payload.result?.tools;
  check(Array.isArray(rows), '接口未返回模型列表');
  const models = new Set();
  for (const row of rows) {
    const value = typeof row === 'string' ? row : row?.id ?? row?.name ?? row?.model;
    if (typeof value !== 'string' || value.length > 256 || /[\x00-\x1f]/.test(value) || (key && value.includes(key))) continue;
    const name = value.trim().replace(/^models\//, '');
    if (name) models.add(name);
    if (models.size === 200) break;
  }
  return [...models];
}

export async function aiKeys(action, body = {}) {
  try {
    const file = storePath();
    if (action === 'list') return listing(await load(file));
    check(body && typeof body === 'object' && !Array.isArray(body));
    if (action === 'delete' || action === 'save') {
      return await update(file, async state => {
        if (action === 'delete') {
          check(lookup(state, body.id), '未找到渠道');
          state.entries = state.entries.filter(p => p.id !== body.id);
          return;
        }
        const {provider, key} = draft(state, body);
        const credential = key || await unseal(file, provider);
        if (credential) {
          const {id, name, baseUrl, model} = provider;
          check(![id, name, baseUrl, model].some(field => field.includes(credential)), '请勿在公开字段中填写密钥');
        }
        if (key) provider.sealed = await seal(file, provider, key);
        const index = state.entries.findIndex(p => p.id === provider.id);
        if (index < 0) state.entries.push(provider);
        else state.entries[index] = provider;
        if (body.makeActive && ['dialogue','multimodal'].includes(provider.capability)) state.activeLlm = provider.id;
      });
    }
    check(action === 'models' || action === 'test', '未知渠道操作');
    const {provider, key} = draft(await load(file), body);
    const models = await probe(provider, key || await unseal(file, provider), action);
    if (action === 'test') return {ok: true, message: '接口连接成功'};
    // Cache only for the same saved credential and endpoint, never a temporary draft.
    if (!key && body.id) {
      await update(file, state => {
        const current = state.entries.find(p => p.id === provider.id);
        if (current && binding(current) === binding(provider) && current.sealed === provider.sealed) current.cachedModels = models;
      });
    }
    return {models};
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new Error('渠道操作失败，请检查连接或本地密钥存储');
  }
}

// Internal CLI integration only. Never serialize this result into an HTTP response.
export async function getProviderSecret(id) {
  try {
    const file = storePath();
    const p = (await load(file)).entries.find(entry => entry.id === id);
    if (!p || p.pendingKey || (!p.sealed && keyInfo(p.protocol).requiresKey)) return null;
    const {protocol, baseUrl, model, enabled, capability} = p;
    return {protocol, baseUrl, model, enabled, capability, revision:p.revision??digest(p.sealed??id), apiKey: await unseal(file, p)};
  } catch {
    throw new Error('无法读取渠道密钥');
  }
}

// Group files only carry public endpoint metadata. Never retarget a credential.
// A duplicate is a new disabled profile, even if the original is a built-in.
export async function importChannels(rows) {
  const ids=new Map();
  await update(storePath(),state=>{
    for (const row of rows) {
      const {name,capability,protocol,baseUrl,model}=row;
      const {provider}=draft(state,{name,capability,protocol,baseUrl,model,enabled:false});
      state.entries.push({...provider,pendingKey:true});
      ids.set(row.id??row.name,provider.id);
    }
  });
  return ids;
}

const requireProvider=ok=>guard(ok,'PROVIDER_UNAVAILABLE');
export function modelEndpoint({protocol,baseUrl,model}) {
  const base=endpoint(baseUrl);
  const url=new URL(base);
  requireProvider(url.protocol==='https:' || protocol==='ollama' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname));
  const versioned=/\/v\d+[\w.-]*$/i.test(url.pathname);
  if(protocol==='gemini') {
    requireProvider(/^[a-z0-9][\w.-]*$/i.test(model));
    return base+(versioned?'':'/v1beta')+'/models/'+model+':generateContent';
  }
  const suffix=protocol==='anthropic'?'/messages':'/chat/completions';
  if(base.endsWith(suffix)) return base;
  return base+(versioned?'':'/v1')+suffix;
}

// Host accounting rates (micros). Bound text by the UTF-8 request size
// without base64 payloads. Images have a separate token and fee allowance.
const outputLimit=8192;
const price=(input,output,images)=>10*input+40*output+50000*images;
function requestBound(payload,images,free) {
  const bytes=Buffer.byteLength(payload);
  const input=bytes-images.reduce((n,b)=>n+b.data.length,0)+1024+2048*images.length;
  return {bytes,images:images.length,tokens:input+outputLimit,
    costMicros:free?0:price(input,outputLimit,images.length)};
}

function protocolBody({protocol,model},prompt,messages,tools) {
  const claude=protocol==='anthropic',google=protocol==='gemini';
  const content=b=>{
    if(b.type==='text') return google?{text:b.text}:{type:'text',text:b.text};
    requireProvider(b.type==='image' && ['image/png','image/jpeg','image/webp'].includes(b.mimeType) &&
      typeof b.data==='string' && /^[A-Za-z0-9+/]+=*$/.test(b.data));
    if(claude) return {type:'image',source:{type:'base64',media_type:b.mimeType,data:b.data}};
    if(google) return {inlineData:{mimeType:b.mimeType,data:b.data}};
    return {type:'image_url',image_url:{url:'data:'+b.mimeType+';base64,'+b.data}};
  };
  const defs=tools.map(({name,inputSchema})=>({name,parameters:inputSchema}));
  if(google) return {generationConfig:{maxOutputTokens:outputLimit},
    ...(prompt && {systemInstruction:{parts:[{text:prompt}]}}),
    contents:messages.map(m=>({role:m.role==='assistant'?'model':'user',parts:m.role==='toolResult'?
      [{functionResponse:{name:m.toolName,response:JSON.parse(m.content[0].text)}},...m.content.slice(1).map(content)]:
      m.content.map(b=>b.type==='toolCall'?{functionCall:{name:b.name,args:b.arguments},...(b.signature&&{thoughtSignature:b.signature})}:content(b))})),
    ...(tools.length && {tools:[{functionDeclarations:defs}]})};
  if(claude) return {model,max_tokens:outputLimit,...(prompt && {system:prompt}),
    messages:messages.map(m=>m.role==='toolResult'?{role:'user',content:[{type:'tool_result',tool_use_id:m.toolCallId,
      content:m.content.map(content)}]}:{role:m.role,content:m.content.map(b=>b.type==='toolCall'?
      {type:'tool_use',id:b.id,name:b.name,input:b.arguments}:content(b))}),
    ...(tools.length && {tools:defs.map(d=>({name:d.name,input_schema:d.parameters}))})};
  // Ollama exposes the OpenAI-compatible streaming API on its configured /v1 route.
  const mapped=prompt?[{role:'system',content:prompt}]:[];
  for(const m of messages) {
    if(m.role==='toolResult') {
      mapped.push({role:'tool',tool_call_id:m.toolCallId,content:m.content[0].text});
      if(m.content.length>1) mapped.push({role:'user',content:m.content.slice(1).map(content)});
    } else if(m.role==='assistant') {
      const calls=m.content.filter(b=>b.type==='toolCall').map(b=>({type:'function',id:b.id,
        function:{name:b.name,arguments:JSON.stringify(b.arguments)}}));
      mapped.push({role:'assistant',content:m.content.filter(b=>b.type==='text').map(b=>b.text).join(''),
        ...(calls.length && {tool_calls:calls})});
    } else mapped.push({role:'user',content:m.content.map(content)});
  }
  return {model,max_tokens:outputLimit,stream:true,stream_options:{include_usage:true},messages:mapped,
    ...(tools.length && {tools:defs.map(d=>({type:'function',function:d}))})};
}

async function readModelResponse(response,{model,protocol},tools,key) {
  const type=response.headers.get('content-type')??'';
  requireProvider(response.body && /^(application\/json|text\/event-stream)\b/i.test(type));
  let wire='',size=0;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  for await(const chunk of response.body) {
    requireProvider((size+=chunk.length)<=2*1024*1024);
    wire+=decoder.decode(chunk,{stream:true});
  }
  wire+=decoder.decode();
  let inputTokens=0,outputTokens=0,costMicros=0,answer='',finish=false;
  const calls=new Map();
  const usage=u=>{
    if(!u) return;
    inputTokens=u.prompt_tokens??u.input_tokens??u.promptTokenCount??inputTokens;
    outputTokens=u.completion_tokens??u.output_tokens??u.candidatesTokenCount??outputTokens;
    costMicros=u.costMicros??u.cost_micros??(u.cost!=null?Math.ceil(u.cost*1e6):costMicros);
    requireProvider([inputTokens,outputTokens,costMicros].every(n=>Number.isSafeInteger(n)&&n>=0));
  };
  const add=(index,id,name,args,signature)=>{
    requireProvider(Number.isInteger(index) && index>=0 && index<32);
    const call=calls.get(index)??{id:'',name:'',raw:''};
    if(id) {
      requireProvider(typeof id==='string' && (!call.id || call.id===id));
      call.id=id;
    }
    requireProvider(typeof name==='string' && typeof args==='string');
    call.name+=name;
    call.raw+=args;
    if(signature) call.signature=signature;
    calls.set(index,call);
  };
  const parse=raw=>{
    const r=parseFrame(raw);
    requireProvider(!r.error && (!r.model || r.model===model) && (!r.modelVersion || r.modelVersion===model));
    usage(r.usage??r.usageMetadata);
    if(protocol==='gemini') {
      const c=r.candidates[0];
      requireProvider(c.finishReason==='STOP');
      for(const b of c.content.parts) {
        if(b.thought) continue;
        if(b.functionCall) add(calls.size,b.functionCall.id||randomUUID(),b.functionCall.name,JSON.stringify(b.functionCall.args??{}),b.thoughtSignature);
        else answer+=b.text??'';
      }
      finish=true;
    } else if(protocol==='anthropic') {
      requireProvider(['end_turn','tool_use','stop_sequence'].includes(r.stop_reason));
      for(const b of r.content) {
        if(b.type==='text') answer+=b.text;
        if(b.type==='tool_use') add(calls.size,b.id,b.name,JSON.stringify(b.input));
      }
      finish=true;
    } else {
      if(!r.choices?.length && r.usage) return;
      requireProvider(!finish && r.choices.length===1);
      const choice=r.choices[0],m=choice.delta??choice.message;
      requireProvider(m && !m.function_call && !m.refusal && (!choice.index || choice.index===0));
      if(m.content!=null) {requireProvider(typeof m.content==='string');answer+=m.content;}
      for(const [i,t] of (m.tool_calls??[]).entries()) {
        requireProvider(!t.type || t.type==='function');
        add(t.index??i,t.id,t.function?.name??'',t.function?.arguments??'');
      }
      if(choice.finish_reason) {
        requireProvider(['stop','tool_calls'].includes(choice.finish_reason) && (choice.finish_reason!=='tool_calls'||calls.size));
        finish=true;
      }
    }
  };
  if(/^text\/event-stream/i.test(type)) {
    let done=false;
    for(const line of wire.split(/\r?\n/)) {
      if(!line.trim() || line.startsWith(':')) continue;
      requireProvider(!done && line.startsWith('data:'));
      const part=line.slice(5).trim();
      if(part==='[DONE]') done=true;
      else parse(part);
    }
    requireProvider(done);
  } else parse(wire);
  requireProvider(finish && (calls.size || answer.trim()) && !/^\s*<(!doctype|html)/i.test(answer));
  const content=answer?[{type:'text',text:answer}]:[];
  for(const {id,name,raw,signature} of calls.values()) {
    const args=parseFrame(raw);
    requireProvider(id && tools.some(t=>t.name===name) && args && typeof args==='object' && !Array.isArray(args));
    content.push({type:'toolCall',id,name,arguments:args,...(signature&&{signature})});
  }
  requireProvider(new Set([...calls.values()].map(c=>c.id)).size===calls.size);
  // Check after aggregation and JSON decoding (including split or escaped echoes).
  function clean(v) {
    if(typeof v==='string') return !v.includes(key);
    if(!v || typeof v!=='object') return true;
    return Object.entries(v).every(([k,item])=>!k.includes(key) && clean(item));
  }
  requireProvider(!key || clean(content));
  return {content,usage:{inputTokens,outputTokens,costMicros}};
}

// Only the host binds the endpoint, role and credentials. No caller-supplied
// URLs, headers, fetch options or schemas are accepted across the process port.
export async function bindProvider({providerId,model},lookup=getProviderSecret) {
  let p;
  try { p=await lookup(providerId); } catch {}
  requireProvider(p?.enabled===true && ['dialogue','multimodal'].includes(p.capability) &&
    protocols.dialogue.includes(p.protocol) && (p.protocol==='ollama'||p.apiKey));
  model=text(model||p.model);
  requireProvider(model && (!p.apiKey || !model.includes(p.apiKey)));
  const {protocol,baseUrl,capability,revision}=p;
  const url=modelEndpoint({protocol,baseUrl,model});
  const fingerprint=digest([providerId,protocol,baseUrl,model,p.model,capability,revision??null]);
  const profile={providerId,model,protocol,capability,fingerprint};
  async function request(frame,{tools=[],signal,reserve,allowImages=false,fetchImpl=fetch}={}) {
    guard(frame?.model===model && Object.keys(frame).every(k=>['model','systemPrompt','messages'].includes(k)),'SCOPE_DENIED');
    const images=frame.messages.flatMap(m=>m.content.filter(b=>b.type==='image'));
    guard(!images.length || (capability==='multimodal' && allowImages),'VISION_REQUIRED');
    const payload=JSON.stringify(protocolBody(profile,frame.systemPrompt,frame.messages,tools));
    guard(Buffer.byteLength(payload)<=36*1024*1024 && images.length<=8,'BUDGET_EXHAUSTED');
    const fresh=await bindProvider({providerId,model},lookup);
    requireProvider(fresh.fingerprint===fingerprint);
    const key=p.apiKey;
    const headers={'content-type':'application/json'};
    if(protocol==='anthropic') Object.assign(headers,{'x-api-key':key,'anthropic-version':'2023-06-01'});
    else if(protocol==='gemini') headers['x-goog-api-key']=key;
    else if(key) headers.Authorization='Bearer '+key;
    signal?.throwIfAborted();
    const free=protocol==='ollama' && ['127.0.0.1','[::1]','localhost'].includes(new URL(url).hostname);
    const bound=requestBound(payload,images,free);
    const permit=await reserve?.({requestId:randomUUID(),model,providerId,...bound});
    guard(permit && typeof permit.settle==='function','BUDGET_EXHAUSTED');
    if (permit.maxCostMicros!=null && (!Number.isSafeInteger(permit.maxCostMicros) || permit.maxCostMicros<bound.costMicros)) {
      await permit.settle({notSent:true});
      guard(false,'BUDGET_EXHAUSTED');
    }
    let outcome={unknown:true};
    try {
      const timeout=AbortSignal.timeout(60000);
      const res=await fetchImpl(url,{method:'POST',body:payload,headers,redirect:'error',
        signal:signal?AbortSignal.any([timeout,signal]):timeout});
      if(!res.ok||res.redirected) {
        if(res.status<500) outcome={failed:true};
        await res.body?.cancel();
        guard(false,res.status===429?'RATE_LIMITED':'PROVIDER_UNAVAILABLE');
      }
      const reply=await readModelResponse(res,profile,tools,key);
      const u=reply.usage;
      if (!free && !u.costMicros) {
        u.costMicros=u.inputTokens || u.outputTokens ? price(u.inputTokens,u.outputTokens,images.length) : bound.costMicros;
        requireProvider(Number.isSafeInteger(u.costMicros) && u.costMicros>0);
      }
      outcome={usage:u};
      guard(permit.maxCostMicros==null || reply.usage.costMicros<=permit.maxCostMicros,'BUDGET_EXHAUSTED');
      return reply;
    } catch(e) {
      guard(false,signal?.aborted?'CANCELLED':['RATE_LIMITED','BUDGET_EXHAUSTED'].includes(e.code)?e.code:'PROVIDER_UNAVAILABLE');
    } finally { await permit.settle(outcome); }
  }
  return {...profile,request};
}
